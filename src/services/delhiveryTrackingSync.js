import Order from "../models/Order.js";
import AuditLog from "../models/AuditLog.js";
import * as delhivery from "./delhivery.service.js";
import * as shadowfax from "./shadowfax.service.js";
import { releaseRazorpayTransferHold } from "./razorpay.service.js";
import { notifyAdmin } from "../lib/socket.js";
import { createBillFromData } from "../lib/billing.js";
import { creditSellerWalletForOrder } from "../routes/orderRoutes.js";
import { restoreOrderStock } from "../lib/inventory.js";
import { sendCustomerOrderStatusUpdateEmail } from "../lib/mailer.js";
import { pushOrderStatusUpdated } from "./fcm.service.js";

/**
 * Maps raw Delhivery / Shadowfax status text / code to internal Order status enum:
 * ["PENDING", "PENDING_PAYMENT", "CONFIRMED", "PROCESSING", "PACKED", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED", "RETURNED"]
 */
export const mapDelhiveryStatusToOrderStatus = (rawStatus = "") => {
  if (!rawStatus) return null;
  const s = String(rawStatus).trim().toLowerCase().replace(/_/g, " ");

  // 1. Returned / RTO / DTO (check before delivered so "rto delivered" maps to RETURNED)
  if (
    s.includes("rto") ||
    s.includes("dto") ||
    s.includes("return to origin") ||
    s.includes("returned to seller") ||
    s.includes("returned to shipper") ||
    s === "rt" ||
    s === "returned"
  ) {
    return "RETURNED";
  }

  // 2. Delivered / Consignee Receipt
  if (
    (s.includes("deliver") && !s.includes("undeliver") && !s.includes("out for deliver") && !s.includes("attempt")) ||
    s === "dl" ||
    s === "del" ||
    s.includes("delivered to consignee")
  ) {
    return "DELIVERED";
  }

  // 3. Out for delivery
  if (
    s.includes("out for delivery") ||
    s.includes("out for deliver") ||
    s.includes("dispatched for delivery") ||
    s === "ofd"
  ) {
    return "OUT_FOR_DELIVERY";
  }

  // 4. Cancelled
  if (
    s.includes("cancel") ||
    s.includes("canceled") ||
    s.includes("cancelled by client") ||
    s === "cn"
  ) {
    return "CANCELLED";
  }

  // 5. In transit / Shipped / Manifested / Picked
  if (
    s.includes("manifest") ||
    s.includes("in transit") ||
    s.includes("in-transit") ||
    s.includes("dispatched") ||
    s.includes("picked") ||
    s.includes("pickup") ||
    s.includes("arrived") ||
    s.includes("reached") ||
    s.includes("hub") ||
    s.includes("center") ||
    s.includes("transit") ||
    s.includes("shipped") ||
    s.includes("assigned")
  ) {
    return "SHIPPED";
  }

  // 6. Packed
  if (s.includes("packed") || s.includes("bagged")) {
    return "PACKED";
  }

  return null;
};

export const mapCourierStatusToOrderStatus = mapDelhiveryStatusToOrderStatus;

const STATUS_HIERARCHY = {
  PENDING: 1,
  PENDING_PAYMENT: 1,
  CONFIRMED: 2,
  PROCESSING: 2,
  PACKED: 3,
  SHIPPED: 4,
  OUT_FOR_DELIVERY: 5,
  DELIVERED: 6,
  RETURNED: 7,
  CANCELLED: 8
};

/**
 * Updates a single order with courier tracking status (Delhivery or Shadowfax)
 */
export const updateOrderWithDelhiveryStatus = async (orderOrId, rawCourierStatus, meta = {}) => {
  try {
    let order = orderOrId;
    if (typeof orderOrId === "string" || orderOrId instanceof String) {
      order = await Order.findById(orderOrId);
    }
    if (!order) return { success: false, error: "Order not found" };

    const cleanRawStatus = String(rawCourierStatus || "").trim();
    if (!cleanRawStatus) return { success: false, error: "Empty status" };

    const provider =
      meta.provider ||
      order.shipping?.provider ||
      (order.shadowfaxAwb ? "SHADOWFAX" : "DELHIVERY");

    let hasChanged = false;
    const previousOrderStatus = order.status;

    if (!order.shipping) {
      order.shipping = { provider };
    }
    if (order.shipping.status !== cleanRawStatus) {
      order.shipping.status = cleanRawStatus;
      order.shipment_status = cleanRawStatus;
      hasChanged = true;
    }

    if (meta.waybill && !order.shipping.waybill) {
      order.shipping.waybill = meta.waybill;
      if (provider === "SHADOWFAX") {
        order.shadowfaxAwb = meta.waybill;
        order.shipping.trackingUrl = `https://tracker.shadowfax.in/#/track/${meta.waybill}/Fwd`;
      } else {
        order.delhiveryWaybill = meta.waybill;
        order.shipping.trackingUrl = `https://www.delhivery.com/track/package/${meta.waybill}`;
      }
      hasChanged = true;
    }

    const targetStatus = mapDelhiveryStatusToOrderStatus(cleanRawStatus);

    if (targetStatus && targetStatus !== order.status) {
      const currentLevel = STATUS_HIERARCHY[order.status] || 0;
      const targetLevel = STATUS_HIERARCHY[targetStatus] || 0;

      const isAllowedTransition =
        order.status !== "DELIVERED" || targetStatus === "RETURNED" || targetStatus === "CANCELLED";

      if (isAllowedTransition && (targetLevel >= currentLevel || targetStatus === "CANCELLED" || targetStatus === "RETURNED")) {
        console.log(`[Tracking Sync - ${provider}] Order ${order.orderNumber || order._id}: ${order.status} -> ${targetStatus} ("${cleanRawStatus}")`);
        order.status = targetStatus;
        hasChanged = true;

        if ((targetStatus === "CANCELLED" || targetStatus === "RETURNED") && order.stockDeducted) {
          try {
            await restoreOrderStock(order, {
              reason: `Tracking sync status (${provider}): ${targetStatus}`,
              cancelledBy: `${provider.toLowerCase()}_sync`
            });
          } catch (restoreErr) {
            console.error(`[Tracking Sync] Stock restoration error for order ${order._id}:`, restoreErr.message);
          }
        }

        if (targetStatus === "SHIPPED") {
          sendCustomerOrderStatusUpdateEmail(order, "SHIPPED").catch(() => {});
          pushOrderStatusUpdated(order, "SHIPPED", { waybill: order.shipping?.waybill, provider }).catch(() => {});
        } else if (targetStatus === "OUT_FOR_DELIVERY") {
          sendCustomerOrderStatusUpdateEmail(order, "OUT_FOR_DELIVERY").catch(() => {});
          pushOrderStatusUpdated(order, "OUT_FOR_DELIVERY", { waybill: order.shipping?.waybill, provider }).catch(() => {});
        } else if (targetStatus === "DELIVERED") {
          order.paymentStatus = "PAID";

          // Release held Razorpay Route transfer if order used ON_DELIVERY Easy Split
          if (order.splitDetails?.enabled && order.splitDetails?.gateway === "RAZORPAY" && order.splitDetails?.status === "ON_HOLD" && order.splitDetails?.transferId) {
            try {
              await releaseRazorpayTransferHold(order.splitDetails.transferId);
              order.splitDetails.status = "SETTLED";
              order.splitDetails.settledAt = new Date();
            } catch (relErr) {
              console.warn(`[Tracking Sync] Failed to release Razorpay transfer hold for order ${order._id}:`, relErr.message);
            }
          }

          // Credit seller wallet (or record split settlement)
          try {
            await creditSellerWalletForOrder(order._id);
          } catch (walletErr) {
            console.error(`[Tracking Sync] Seller wallet credit error for order ${order._id}:`, walletErr.message);
          }

          try {
            await createBillFromData({
              customerData: { phone: order.customer.phone, name: order.customer.name, email: order.customer.email },
              items: order.items.map(it => ({ product: it.product, variantSku: it.variantSku || undefined, quantity: it.quantity })),
              paymentType: order.paymentMethod,
              existingOrderId: order._id
            });
          } catch {}

          sendCustomerOrderStatusUpdateEmail(order, "DELIVERED").catch(() => {});
          pushOrderStatusUpdated(order, "DELIVERED").catch(() => {});
        } else if (targetStatus === "RETURNED" || targetStatus === "CANCELLED") {
          pushOrderStatusUpdated(order, targetStatus).catch(() => {});
        }
      }
    }

    if (hasChanged) {
      await order.save();

      try {
        await AuditLog.create({
          actorId: null,
          actorRole: provider.toLowerCase(),
          type: "ORDER_STATUS",
          entityType: "ORDER",
          entityId: order._id.toString(),
          note: `${provider} status synced: "${cleanRawStatus}". Order status: ${previousOrderStatus} -> ${order.status}`
        });
      } catch {}

      notifyAdmin("order_status_updated", {
        orderId: order._id,
        orderNumber: order.orderNumber,
        status: order.status,
        provider,
        delhiveryStatus: cleanRawStatus,
        waybill: order.shipping?.waybill
      });
    }

    return {
      success: true,
      hasChanged,
      provider,
      orderId: order._id,
      orderNumber: order.orderNumber,
      orderStatus: order.status,
      delhiveryStatus: cleanRawStatus,
      courierStatus: cleanRawStatus,
      waybill: order.shipping?.waybill
    };
  } catch (err) {
    console.error("[Tracking Sync] Update error:", err);
    return { success: false, error: err.message };
  }
};

export const updateOrderWithCourierStatus = updateOrderWithDelhiveryStatus;

/**
 * Queries the exact shipping provider of an order (Delhivery or Shadowfax) and updates DB
 */
export const syncOrderDelhiveryStatus = async (orderOrId) => {
  try {
    let order = orderOrId;
    if (typeof orderOrId === "string" || orderOrId instanceof String) {
      order = await Order.findById(orderOrId);
    }
    if (!order) return { success: false, error: "Order not found" };

    const provider =
      order.shipping?.provider ||
      (order.shadowfaxAwb ? "SHADOWFAX" : "DELHIVERY");
    const waybill =
      order.shipping?.waybill ||
      (provider === "SHADOWFAX" ? order.shadowfaxAwb : order.delhiveryWaybill);

    if (!waybill) {
      return { success: false, error: "Order does not have a tracking/waybill number" };
    }

    const trackingResult =
      provider === "SHADOWFAX"
        ? await shadowfax.trackShipment(waybill)
        : await delhivery.trackShipment(waybill);

    const rawStatus = trackingResult?.status || "";

    if (!rawStatus || rawStatus === "Not Found" || rawStatus === "Unknown") {
      return {
        success: true,
        updated: false,
        provider,
        message: `No new tracking scan available from ${provider}`,
        raw: trackingResult
      };
    }

    const updateRes = await updateOrderWithDelhiveryStatus(order, rawStatus, {
      provider,
      waybill,
      location: trackingResult.location,
      timestamp: trackingResult.timestamp,
      statusCode: trackingResult.statusCode
    });

    return {
      ...updateRes,
      tracking: trackingResult
    };
  } catch (err) {
    console.error("[Tracking Sync] Failed to sync order:", err.message);
    return { success: false, error: err.message };
  }
};

export const syncOrderCourierStatus = syncOrderDelhiveryStatus;

/**
 * Syncs all active shipments across BOTH Delhivery and Shadowfax (strictly using each order's provider)
 */
export const syncAllActiveDelhiveryOrders = async () => {
  try {
    const activeOrders = await Order.find({
      $or: [
        { "shipping.waybill": { $exists: true, $ne: "" } },
        { delhiveryWaybill: { $exists: true, $ne: "" } },
        { shadowfaxAwb: { $exists: true, $ne: "" } }
      ],
      status: { $in: ["CONFIRMED", "PROCESSING", "PACKED", "SHIPPED", "OUT_FOR_DELIVERY"] }
    }).limit(100);

    if (activeOrders.length === 0) {
      return { total: 0, updated: 0, message: "No active shipments to sync" };
    }

    console.log(`[Tracking Poller] Syncing ${activeOrders.length} active shipments (Delhivery & Shadowfax)...`);

    let updatedCount = 0;
    for (const order of activeOrders) {
      try {
        const res = await syncOrderDelhiveryStatus(order);
        if (res.hasChanged) {
          updatedCount++;
        }
        await new Promise((r) => setTimeout(r, 150));
      } catch (e) {
        console.warn(`[Tracking Poller] Error syncing order ${order._id}:`, e.message);
      }
    }

    console.log(`[Tracking Poller] Completed: ${updatedCount}/${activeOrders.length} orders updated.`);
    return { total: activeOrders.length, updated: updatedCount };
  } catch (err) {
    console.error("[Tracking Poller] Global sync failed:", err);
    return { error: err.message };
  }
};

export const syncAllActiveShipments = syncAllActiveDelhiveryOrders;

export default {
  mapDelhiveryStatusToOrderStatus,
  mapCourierStatusToOrderStatus,
  updateOrderWithDelhiveryStatus,
  updateOrderWithCourierStatus,
  syncOrderDelhiveryStatus,
  syncOrderCourierStatus,
  syncAllActiveDelhiveryOrders,
  syncAllActiveShipments
};
