import Order from "../models/Order.js";
import Product from "../models/Product.js";
import Store from "../models/Store.js";
import Customer from "../models/Customer.js";
import AuditLog from "../models/AuditLog.js";
import { notifyAdmin } from "../lib/socket.js";
import { sendCustomerOrderStatusUpdateEmail } from "../lib/mailer.js";
import { pushOrderStatusUpdated } from "./fcm.service.js";
import { getSystemRoutingConfig } from "./gatewayConfig.service.js";
import { resolveOrderTrackingInfo } from "../lib/shipping.js";
import * as delhivery from "./delhivery.service.js";
import * as shadowfax from "./shadowfax.service.js";
import { generateDelhiveryPdfLabel } from "../lib/delhiveryPdfGenerator.js";
import { generateShadowfaxPdfLabel } from "../lib/shadowfaxPdfGenerator.js";

/**
 * Resolves pickup and customer delivery address + items/weight for an order
 */
const buildOrderShipmentContext = async (order, codAdvancePercentDefault = 10) => {
  const productIds = (order.items || []).map((it) => it.product);
  const products = await Product.find({ _id: { $in: productIds } });
  const storeId = order.store || products[0]?.store;

  let storeObj = null;
  let pickupPincode = process.env.DELHIVERY_PICKUP_PINCODE || "751001";
  let pickupName = process.env.DELHIVERY_PICKUP_NAME || "Warehouse";
  let pickupAddress = process.env.DELHIVERY_PICKUP_ADDRESS || "Address";
  let pickupCity = process.env.DELHIVERY_PICKUP_CITY || "Bhubaneswar";
  let pickupState = process.env.DELHIVERY_PICKUP_STATE || "Odisha";
  let pickupPhone = process.env.DELHIVERY_PICKUP_PHONE || "9876543210";

  if (storeId) {
    storeObj = await Store.findById(storeId);
    if (storeObj) {
      if (storeObj.pickupAddress?.pincode) pickupPincode = storeObj.pickupAddress.pincode;
      if (storeObj.pickupName || storeObj.name) pickupName = storeObj.pickupName || storeObj.name;
      const line1 = storeObj.pickupAddress?.line1 || storeObj.pickupAddress?.addressLine1 || storeObj.address?.line1;
      const line2 = storeObj.pickupAddress?.line2 || storeObj.address?.line2 || "";
      if (line1) pickupAddress = `${line1} ${line2}`.trim();
      if (storeObj.pickupAddress?.city || storeObj.address?.city) {
        pickupCity = storeObj.pickupAddress?.city || storeObj.address?.city;
      }
      if (storeObj.pickupAddress?.state || storeObj.address?.state) {
        pickupState = storeObj.pickupAddress?.state || storeObj.address?.state;
      }
      if (storeObj.pickupPhone || storeObj.phone) pickupPhone = storeObj.pickupPhone || storeObj.phone;
    }
  }

  let addr = order.shippingAddress || {};
  if (!addr.pincode || !addr.line1) {
    const cust = await Customer.findOne({ phone: order.customer?.phone });
    if (cust?.kyc) {
      addr = {
        line1: cust.kyc.addressLine1 || cust.address || "",
        line2: cust.kyc.addressLine2 || "",
        city: cust.kyc.city || "",
        state: cust.kyc.state || "",
        pincode: cust.kyc.pincode || ""
      };
    }
  }

  let totalWeightGrams = 0;
  const orderItems = (order.items || []).map((it) => {
    const p = products.find((prod) => prod._id.toString() === it.product.toString());
    let productWeight = p?.weight || 500;
    if (it.variantId && p?.variants) {
      const variant = p.variants.find((v) => v._id.toString() === it.variantId.toString());
      if (variant?.weight) productWeight = variant.weight;
    }
    totalWeightGrams += productWeight * (it.quantity || 1);
    return {
      name: it.name,
      sku: it.variantSku || p?.sku || it.product.toString(),
      quantity: it.quantity || 1,
      units: it.quantity || 1,
      price: it.price,
      selling_price: it.price,
      hsn: p?.hsnCode || "9999"
    };
  });

  const weightKg = Math.max(totalWeightGrams / 1000, 0.5);
  const cleanPhone = String(order.customer?.phone || "").replace(/\D/g, "").slice(-10);
  const isCod = order.paymentMethod === "COD";
  const codDue = Number(order.codDueAmount || 0);
  const totalEst = Number(order.totalEstimate || 0);
  const advPct = Number(order.codAdvancePercent ?? codAdvancePercentDefault ?? 10);
  const dueFraction = Math.max(0, 1 - advPct / 100);
  const codAmount = isCod
    ? Math.max(1, codDue > 0 ? codDue : totalEst > 0 ? Math.round(totalEst * dueFraction) : 1)
    : 0;
  const finalTotalAmount = Math.max(1, totalEst > 0 ? totalEst : codAmount || 1);

  return {
    storeObj,
    pickup: {
      name: pickupName,
      address: pickupAddress,
      city: pickupCity,
      state: pickupState,
      pincode: pickupPincode,
      phone: pickupPhone
    },
    addr,
    cleanPhone,
    weightKg,
    isCod,
    codAmount,
    finalTotalAmount,
    orderItems
  };
};

/**
 * Creates a shipment for an order using Admin-enabled delivery channels in priority order.
 * If forcedProvider is given, verifies it is enabled in Admin settings before using it.
 */
export const createShipmentForOrder = async (orderOrId, { forcedProvider = null, actorRole = "system", actorId = null } = {}) => {
  const order = typeof orderOrId === "string" || !orderOrId?.save
    ? await Order.findById(orderOrId?._id || orderOrId)
    : orderOrId;

  if (!order) throw new Error("order_not_found");

  // Idempotency: return existing shipment if waybill already present
  const existingInfo = resolveOrderTrackingInfo(order);
  if (existingInfo.waybill) {
    return {
      alreadyExists: true,
      provider: existingInfo.provider,
      waybill: existingInfo.waybill,
      trackingUrl: existingInfo.trackingUrl,
      order
    };
  }

  const cfg = await getSystemRoutingConfig();
  let providersToTry = [...cfg.deliverySequence];

  if (forcedProvider) {
    const fp = String(forcedProvider).toUpperCase();
    if (!cfg.adminEnabledDeliveryChannels.includes(fp)) {
      throw new Error(`${fp} is currently disabled by Admin settings`);
    }
    providersToTry = [fp];
  }

  if (providersToTry.length === 0) {
    throw new Error("no_delivery_channel_enabled");
  }

  const ctx = await buildOrderShipmentContext(order, cfg.codAdvancePercent);
  if (!ctx.addr?.pincode || !ctx.addr?.line1) {
    throw new Error("missing_shipping_address");
  }

  let lastErr = null;

  for (const provider of providersToTry) {
    try {
      let waybill = "";
      let trackingUrl = "";
      let shadowfaxOrderId = "";

      if (provider === "SHADOWFAX") {
        const res = await shadowfax.createShipment({
          order_id: order.orderNumber || order._id.toString(),
          name: order.customer?.name || "Customer",
          phone: ctx.cleanPhone,
          address: ctx.addr.line1,
          address2: ctx.addr.line2 || "",
          city: ctx.addr.city,
          state: ctx.addr.state,
          pin: ctx.addr.pincode,
          payment_mode: ctx.isCod ? "COD" : "Pre-paid",
          cod_amount: ctx.codAmount,
          total_amount: ctx.finalTotalAmount,
          weight: ctx.weightKg,
          product_desc: ctx.orderItems.map((i) => i.name).join(", "),
          items: ctx.orderItems,
          pickup_location: ctx.storeObj?.shadowfaxPickupCode || "",
          seller_name: ctx.pickup.name,
          seller_add: ctx.pickup.address,
          seller_city: ctx.pickup.city,
          seller_state: ctx.pickup.state,
          seller_pin: ctx.pickup.pincode,
          seller_phone: ctx.pickup.phone,
          return_name: ctx.pickup.name,
          return_add: ctx.pickup.address,
          return_city: ctx.pickup.city,
          return_state: ctx.pickup.state,
          return_pin: ctx.pickup.pincode,
          return_phone: ctx.pickup.phone
        });

        waybill = res.waybill;
        shadowfaxOrderId = res.shadowfaxOrderId || waybill;
        trackingUrl = res.trackingUrl || `https://tracker.shadowfax.in/#/track/${waybill}/Fwd`;
      } else if (provider === "DELHIVERY") {
        const cleanLocationName = `${ctx.pickup.name}_${String(ctx.pickup.pincode).trim()}`
          .toUpperCase()
          .replace(/[^A-Z0-9_]/g, "_");

        try {
          await delhivery.createWarehouse({
            name: cleanLocationName,
            pin: ctx.pickup.pincode,
            phone: ctx.pickup.phone,
            add: ctx.pickup.address,
            city: ctx.pickup.city,
            state: ctx.pickup.state
          });
        } catch {}

        const shipmentData = {
          pickup_location: cleanLocationName,
          name: order.customer?.name || "Customer",
          phone: ctx.cleanPhone,
          pin: ctx.addr.pincode,
          address: `${ctx.addr.line1} ${ctx.addr.line2 || ""}`.trim(),
          city: ctx.addr.city,
          state: ctx.addr.state,
          order_id: order._id.toString(),
          payment_mode: ctx.isCod ? "COD" : "Pre-paid",
          total_amount: ctx.finalTotalAmount,
          product_desc: ctx.orderItems.map((i) => i.name).join(", "),
          weight: ctx.weightKg,
          seller_name: ctx.pickup.name,
          seller_add: ctx.pickup.address,
          seller_pin: ctx.pickup.pincode,
          seller_city: ctx.pickup.city,
          seller_state: ctx.pickup.state,
          seller_phone: ctx.pickup.phone,
          return_name: ctx.pickup.name,
          return_add: ctx.pickup.address,
          return_pin: ctx.pickup.pincode,
          return_city: ctx.pickup.city,
          return_state: ctx.pickup.state,
          return_phone: ctx.pickup.phone,
          ...(ctx.isCod ? { cod_amount: ctx.codAmount } : {})
        };

        try {
          const result = await delhivery.createShipment(shipmentData);
          waybill =
            result?.waybill ||
            result?.packages?.[0]?.waybill ||
            result?.packages?.[0]?.wbn ||
            result?.shipments?.[0]?.waybill ||
            result?.upload_wbn ||
            "";
        } catch (createErr) {
          const errStr = String(createErr.message || "");
          const wbnMatch = errStr.match(/\b\d{12,14}\b/);
          if (wbnMatch) {
            waybill = wbnMatch[0];
          } else if (/already\s*exist|duplicate/i.test(errStr)) {
            const existing =
              (await delhivery.getShipmentByOrderId(order._id.toString())) ||
              (order.orderNumber ? await delhivery.getShipmentByOrderId(order.orderNumber) : null);
            if (existing?.waybill) waybill = existing.waybill;
          }
          if (!waybill) throw createErr;
        }

        if (!waybill) {
          const existing =
            (await delhivery.getShipmentByOrderId(order._id.toString())) ||
            (order.orderNumber ? await delhivery.getShipmentByOrderId(order.orderNumber) : null);
          if (existing?.waybill) waybill = existing.waybill;
        }

        if (!waybill) throw new Error("Delhivery did not return a waybill number");
        trackingUrl = `https://www.delhivery.com/track/package/${waybill}`;
      }

      if (waybill) {
        order.shipping = {
          provider,
          waybill,
          status: "Manifested",
          trackingUrl
        };
        if (provider === "SHADOWFAX") {
          order.shadowfaxAwb = waybill;
          order.shadowfaxOrderId = shadowfaxOrderId;
        } else {
          order.delhiveryWaybill = waybill;
        }
        order.shipment_status = "Manifested";
        order.shippingAddress = ctx.addr;
        order.status = "SHIPPED";
        await order.save();

        sendCustomerOrderStatusUpdateEmail(order, "SHIPPED").catch(() => {});
        pushOrderStatusUpdated(order, "SHIPPED", { waybill, provider }).catch(() => {});

        try {
          await AuditLog.create({
            actorId: actorId || null,
            actorRole: actorRole || provider.toLowerCase(),
            type: "ORDER_STATUS",
            entityType: "ORDER",
            entityId: order._id.toString(),
            note: `${provider} shipment created. Waybill: ${waybill}. Order marked as SHIPPED.`
          });
        } catch {}

        notifyAdmin("order_status_updated", {
          orderId: order._id,
          orderNumber: order.orderNumber,
          status: "SHIPPED",
          provider,
          delhiveryStatus: "Manifested",
          waybill
        });

        return {
          success: true,
          provider,
          waybill,
          trackingUrl,
          status: "Manifested",
          order
        };
      }
    } catch (err) {
      lastErr = err;
      console.warn(`[Shipping Orchestrator] ${provider} shipment failed for order ${order._id}:`, err.message);
    }
  }

  throw lastErr || new Error("all_delivery_channels_failed");
};

/**
 * Always tracks an order on the exact platform it was shipped with (order.shipping.provider).
 */
export const trackOrderShipment = async (order) => {
  const { provider, waybill, trackingUrl } = resolveOrderTrackingInfo(order);

  if (!waybill) return null;

  if (provider === "SHADOWFAX") {
    const res = await shadowfax.trackShipment(waybill);
    return {
      provider: "SHADOWFAX",
      trackingUrl,
      ...res
    };
  }
  const res = await delhivery.trackShipment(waybill);
  return {
    provider: "DELHIVERY",
    trackingUrl,
    ...res
  };
};

/**
 * Generates shipping label PDF buffer for the exact courier used by the order.
 */
export const generateOrderLabelBuffer = async (order, waybillOverride = "") => {
  const provider =
    order.shipping?.provider ||
    (order.shadowfaxAwb ? "SHADOWFAX" : "DELHIVERY");
  const waybill =
    waybillOverride ||
    order.shipping?.waybill ||
    (provider === "SHADOWFAX" ? order.shadowfaxAwb : order.delhiveryWaybill);

  const storeObj = order.store ? await Store.findById(order.store).lean() : {};

  if (provider === "SHADOWFAX") {
    const labelRes = await shadowfax.generateLabel(waybill);
    if (labelRes?.pdfBuffer) return labelRes.pdfBuffer;
    return await generateShadowfaxPdfLabel({ order, waybill, store: storeObj || {} });
  }

  const labelData = await delhivery.generateLabel(waybill);
  if (labelData?.pdfBuffer) return labelData.pdfBuffer;
  return await generateDelhiveryPdfLabel({
    order,
    waybill,
    store: storeObj || {}
  });
};

export default {
  createShipmentForOrder,
  trackOrderShipment,
  generateOrderLabelBuffer
};
