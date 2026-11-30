import cashfree from "../lib/cashfree.js";
import { getSystemRoutingConfig } from "./gatewayConfig.service.js";
import { buildCashfreeOrderSplits } from "./cashfreeSplit.service.js";
import {
  buildRazorpayTransfers,
  createRazorpayOrder,
  createRazorpayRefund,
  fetchRazorpayOrder,
  fetchRazorpayOrderPayments,
  verifyRazorpaySignature
} from "./razorpay.service.js";

/**
 * Initiates a payment order using the admin-enabled gateways in priority order.
 * Disabled gateways are NEVER called. Falls back automatically if primary fails and autoFallbackPayment=true.
 */
export const initiatePaymentOrder = async ({
  amount,
  orderReceipt,
  customer,
  store,
  storeRevenue = 0,
  adminRevenue = 0,
  paymentMethod = "CASHFREE" // "CASHFREE" | "RAZORPAY" | "COD"
}) => {
  const cfg = await getSystemRoutingConfig();
  if (cfg.paymentSequence.length === 0) {
    throw new Error("no_payment_gateway_enabled_or_configured");
  }

  // Easy Split applies to 100% online prepaid orders (COD only collects 15% advance online)
  const isFullPrepaid = paymentMethod !== "COD";
  const splitAllowed = Boolean(cfg.easySplitEnabled && isFullPrepaid && store && storeRevenue > 0);
  const onHold = cfg.splitSettlementMode === "ON_DELIVERY";

  let lastError = null;

  for (const gateway of cfg.paymentSequence) {
    try {
      if (gateway === "CASHFREE") {
        const orderId = `${paymentMethod === "COD" ? "cod_prepay" : "prepay"}_${Date.now()}`;
        const splits = splitAllowed ? buildCashfreeOrderSplits({ store, sellerAmount: storeRevenue }) : null;

        const payload = {
          order_id: orderId,
          order_amount: Number(amount),
          order_currency: "INR",
          customer_details: {
            customer_id: customer.customerId,
            customer_name: customer.name,
            customer_email: customer.email,
            customer_phone: customer.phone
          },
          order_meta: {
            payment_methods: "upi,cc,dc,nb,app"
          },
          ...(splits ? { order_splits: splits } : {})
        };

        const { data } = await cashfree.post("/pg/orders", payload);
        const appId = process.env.CASHFREE_APP_ID || "";
        const cashfreeMode = appId.toUpperCase().startsWith("TEST") ? "sandbox" : "production";

        return {
          gateway: "CASHFREE",
          gatewayOrderId: data.order_id,
          cashfreeOrderId: data.order_id,
          paymentSessionId: data.payment_session_id,
          cashfreeMode,
          splitDetails: splits
            ? {
                enabled: true,
                gateway: "CASHFREE",
                vendorId: store.cashfreeVendorId,
                sellerAmount: Number(storeRevenue.toFixed(2)),
                adminAmount: Number(adminRevenue.toFixed(2)),
                settlementMode: cfg.splitSettlementMode,
                status: "PENDING"
              }
            : {
                enabled: false,
                gateway: "CASHFREE",
                sellerAmount: 0,
                adminAmount: 0,
                status: "NONE",
                error: splitAllowed ? "Seller Cashfree Easy Split vendor not onboarded yet" : ""
              }
        };
      }

      if (gateway === "RAZORPAY") {
        const transfers = splitAllowed
          ? buildRazorpayTransfers({
              store,
              sellerAmount: storeRevenue,
              onHold,
              orderRef: orderReceipt
            })
          : null;

        const rzpOrder = await createRazorpayOrder({
          amountInRupees: amount,
          receipt: orderReceipt,
          notes: {
            payment_method: paymentMethod,
            customer_phone: customer.phone,
            store_id: store?._id?.toString() || ""
          },
          transfers
        });

        return {
          gateway: "RAZORPAY",
          gatewayOrderId: rzpOrder.id,
          razorpayOrderId: rzpOrder.id,
          razorpayKeyId: process.env.RAZORPAY_KEY_ID,
          amountInPaise: rzpOrder.amount,
          currency: rzpOrder.currency || "INR",
          splitDetails: transfers
            ? {
                enabled: true,
                gateway: "RAZORPAY",
                vendorId: store.razorpayAccountId,
                sellerAmount: Number(storeRevenue.toFixed(2)),
                adminAmount: Number(adminRevenue.toFixed(2)),
                settlementMode: cfg.splitSettlementMode,
                status: onHold ? "ON_HOLD" : "PENDING"
              }
            : {
                enabled: false,
                gateway: "RAZORPAY",
                sellerAmount: 0,
                adminAmount: 0,
                status: "NONE",
                error: splitAllowed ? "Seller Razorpay Route linked account not onboarded yet" : ""
              }
        };
      }
    } catch (err) {
      lastError = err;
      console.warn(`[Payment Orchestrator] ${gateway} initiation failed:`, err?.response?.data || err.message);
    }
  }

  throw lastError || new Error("all_payment_gateways_failed");
};

/**
 * Verifies payment status for an order across either Cashfree or Razorpay.
 */
export const verifyPaymentForOrder = async ({
  gateway,
  cashfreeOrderId,
  razorpayOrderId,
  razorpayPaymentId,
  razorpaySignature
}) => {
  const resolvedGateway = gateway || (razorpayOrderId ? "RAZORPAY" : "CASHFREE");

  if (resolvedGateway === "RAZORPAY") {
    if (!razorpayOrderId) return { paid: false, error: "missing_razorpay_order_id" };

    // 1. Cryptographic signature verification if client passed paymentId & signature
    if (razorpayPaymentId && razorpaySignature) {
      const sigOk = verifyRazorpaySignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature });
      if (sigOk) {
        return {
          paid: true,
          gateway: "RAZORPAY",
          paymentId: razorpayPaymentId,
          signature: razorpaySignature
        };
      }
    }

    // 2. Authoritative server-to-server check via Razorpay API
    try {
      const rzpOrder = await fetchRazorpayOrder(razorpayOrderId);
      if (rzpOrder?.status === "paid") {
        const paymentsRes = await fetchRazorpayOrderPayments(razorpayOrderId);
        const captured = (paymentsRes?.items || []).find((p) => p.status === "captured" || p.status === "authorized");
        return {
          paid: true,
          gateway: "RAZORPAY",
          paymentId: captured?.id || razorpayPaymentId || "",
          signature: razorpaySignature || ""
        };
      }
    } catch (err) {
      console.warn("[Payment Verify] Razorpay API check failed:", err?.message || err);
    }
    return { paid: false, gateway: "RAZORPAY" };
  }

  // Cashfree verification
  if (!cashfreeOrderId) return { paid: false, error: "missing_cashfree_order_id" };
  try {
    const { data: cfOrder } = await cashfree.get(`/pg/orders/${cashfreeOrderId}`);
    if (cfOrder && (cfOrder.order_status === "PAID" || cfOrder.order_status === "SUCCESS")) {
      return { paid: true, gateway: "CASHFREE" };
    }
  } catch (err) {
    console.warn("[Payment Verify] Cashfree API check failed:", err?.response?.data || err.message);
  }
  return { paid: false, gateway: "CASHFREE" };
};

/**
 * Initiates refund on whichever gateway processed the order.
 */
export const refundOrderPayment = async ({ order, refundAmount, reason }) => {
  const gw = order.paymentGateway || (order.razorpayOrderId ? "RAZORPAY" : "CASHFREE");

  if (gw === "RAZORPAY") {
    let paymentId = order.razorpayPaymentId;
    if (!paymentId && order.razorpayOrderId) {
      const paymentsRes = await fetchRazorpayOrderPayments(order.razorpayOrderId);
      const captured = (paymentsRes?.items || []).find((p) => p.status === "captured");
      paymentId = captured?.id || "";
    }
    if (!paymentId) {
      throw new Error("missing_razorpay_payment_id");
    }

    const reverseAll = Boolean(order.splitDetails?.enabled && order.splitDetails?.gateway === "RAZORPAY");
    const refund = await createRazorpayRefund({
      paymentId,
      amountInRupees: refundAmount,
      notes: { reason: reason || "Order cancelled", order_id: order._id.toString() },
      reverseAll
    });

    return {
      refundId: refund.id,
      status: refund.status === "processed" ? "SUCCESS" : "PENDING",
      gateway: "RAZORPAY"
    };
  }

  // Cashfree refund
  if (!order.cashfreeOrderId) {
    throw new Error("missing_cashfree_order_id");
  }
  const refundPayload = {
    refund_id: `refund_${order._id.toString()}_${Date.now()}`,
    refund_amount: refundAmount,
    refund_note: reason || "Order cancelled",
    refund_speed: "STANDARD"
  };
  const { data } = await cashfree.post(`/pg/orders/${order.cashfreeOrderId}/refunds`, refundPayload);
  return {
    refundId: data.refund_id,
    status: "PENDING",
    gateway: "CASHFREE"
  };
};

export default {
  initiatePaymentOrder,
  verifyPaymentForOrder,
  refundOrderPayment
};
