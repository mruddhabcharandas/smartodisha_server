import Order from "../models/Order.js";
import AuditLog from "../models/AuditLog.js";
import { verifyPaymentForOrder } from "./paymentGateway.service.js";
import { confirmAndFinalizeOrder } from "../routes/orderRoutes.js";

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

let lastRunSummary = null;
let schedulerActive = false;

/**
 * Computes next 12:00 AM or 12:00 PM IST run timestamp and remaining hours/minutes.
 */
export const getNextReconciliationInfo = (now = new Date()) => {
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  const y = istNow.getUTCFullYear();
  const m = istNow.getUTCMonth();
  const d = istNow.getUTCDate();
  const h = istNow.getUTCHours();

  // Next slot in IST: either today 12:00 PM IST (if < 12:00 IST) or tomorrow 12:00 AM IST
  const nextIstMs =
    h < 12
      ? Date.UTC(y, m, d, 12, 0, 0, 0)
      : Date.UTC(y, m, d + 1, 0, 0, 0, 0);

  const nextRunUtc = new Date(nextIstMs - IST_OFFSET_MS);
  const msRemaining = Math.max(0, nextRunUtc.getTime() - now.getTime());
  const totalMinutes = Math.max(1, Math.ceil(msRemaining / 60000));
  const hoursRemaining = Math.max(1, Math.ceil(msRemaining / (60 * 60 * 1000)));
  const hrsPart = Math.floor(totalMinutes / 60);
  const minsPart = totalMinutes % 60;
  const label = h < 12 ? "12:00 PM IST" : "12:00 AM IST";

  return {
    nextRunAt: nextRunUtc.toISOString(),
    nextRunLabel: label,
    msRemaining,
    hoursRemaining,
    formattedRemaining: hrsPart > 0 ? `${hrsPart}h ${minsPart}m` : `${minsPart}m`
  };
};

/**
 * Checks pending payments over the last `days` (default 7) against Cashfree & Razorpay
 * and runs full `confirmAndFinalizeOrder` for any confirmed paid orders.
 */
export const reconcilePendingPayments = async ({
  days = 7,
  limit = 200,
  triggeredBy = "cron"
} = {}) => {
  const since = new Date(Date.now() - Math.max(1, Number(days || 7)) * 24 * 60 * 60 * 1000);

  const candidates = await Order.find({
    createdAt: { $gte: since },
    status: { $nin: ["CANCELLED", "RETURNED", "DELIVERED", "FULFILLED"] },
    stockDeducted: { $ne: true },
    $and: [
      {
        $or: [
          { status: { $in: ["PENDING", "PENDING_PAYMENT"] } },
          { paymentStatus: "PENDING", paymentMethod: { $in: ["CASHFREE", "RAZORPAY", "COD"] } }
        ]
      },
      {
        $or: [
          { cashfreeOrderId: { $exists: true, $ne: "" } },
          { razorpayOrderId: { $exists: true, $ne: "" } }
        ]
      }
    ]
  })
    .sort({ createdAt: -1 })
    .limit(Math.min(500, Math.max(1, Number(limit || 200))));

  let reconciled = 0;
  let stillPending = 0;
  let errors = 0;
  const reconciledOrderNumbers = [];

  for (const order of candidates) {
    try {
      const primaryGw = order.paymentGateway || (order.razorpayOrderId ? "RAZORPAY" : "CASHFREE");
      let verifyRes = await verifyPaymentForOrder({
        gateway: primaryGw,
        cashfreeOrderId: order.cashfreeOrderId,
        razorpayOrderId: order.razorpayOrderId
      });

      // Fallback check if order somehow holds the secondary gateway ID too
      if (!verifyRes.paid && primaryGw === "RAZORPAY" && order.cashfreeOrderId) {
        verifyRes = await verifyPaymentForOrder({
          gateway: "CASHFREE",
          cashfreeOrderId: order.cashfreeOrderId
        });
      } else if (!verifyRes.paid && primaryGw === "CASHFREE" && order.razorpayOrderId) {
        verifyRes = await verifyPaymentForOrder({
          gateway: "RAZORPAY",
          razorpayOrderId: order.razorpayOrderId
        });
      }

      if (verifyRes.paid) {
        const finalized = await confirmAndFinalizeOrder(order, {
          gateway: verifyRes.gateway,
          paymentId: verifyRes.paymentId || "",
          signature: verifyRes.signature || ""
        });
        reconciled++;
        reconciledOrderNumbers.push(finalized?.orderNumber || order.orderNumber || order._id.toString());

        await AuditLog.create({
          actorId: triggeredBy,
          actorRole: "system",
          type: "PAYMENT_RECONCILED",
          entityType: "ORDER",
          entityId: order._id.toString(),
          note: `Auto-reconciled pending payment via ${verifyRes.gateway} (${triggeredBy})`
        }).catch(() => {});
      } else {
        stillPending++;
      }
    } catch (err) {
      errors++;
      console.warn(`[Payment Reconcile] Error checking order ${order._id}:`, err?.message || err);
    }
  }

  const nextInfo = getNextReconciliationInfo();
  lastRunSummary = {
    runAt: new Date().toISOString(),
    triggeredBy,
    days,
    checked: candidates.length,
    reconciled,
    stillPending,
    errors,
    reconciledOrderNumbers,
    ...nextInfo
  };

  console.log(
    `[Payment Reconcile] (${triggeredBy}) Checked=${candidates.length}, Reconciled=${reconciled}, StillPending=${stillPending}, Errors=${errors}`
  );

  return lastRunSummary;
};

export const getReconciliationStatus = async ({ days = 7 } = {}) => {
  const since = new Date(Date.now() - Math.max(1, Number(days || 7)) * 24 * 60 * 60 * 1000);
  const pendingCount = await Order.countDocuments({
    createdAt: { $gte: since },
    status: { $nin: ["CANCELLED", "RETURNED", "DELIVERED", "FULFILLED"] },
    stockDeducted: { $ne: true },
    $and: [
      {
        $or: [
          { status: { $in: ["PENDING", "PENDING_PAYMENT"] } },
          { paymentStatus: "PENDING", paymentMethod: { $in: ["CASHFREE", "RAZORPAY", "COD"] } }
        ]
      },
      {
        $or: [
          { cashfreeOrderId: { $exists: true, $ne: "" } },
          { razorpayOrderId: { $exists: true, $ne: "" } }
        ]
      }
    ]
  });

  return {
    pendingCount,
    schedulerActive,
    lastRun: lastRunSummary,
    ...getNextReconciliationInfo()
  };
};

/**
 * Starts twice-daily reconciliation scheduler aligned strictly to 12:00 AM and 12:00 PM IST.
 */
export const startPaymentReconciliationScheduler = () => {
  if (schedulerActive) return;
  schedulerActive = true;

  const scheduleNextRun = () => {
    const { msRemaining, nextRunLabel, nextRunAt } = getNextReconciliationInfo();
    const waitMs = Math.max(5000, msRemaining + 2000);
    console.log(`[Payment Reconcile] Next 12h run scheduled at ${nextRunLabel} (${nextRunAt})`);
    setTimeout(async () => {
      try {
        await reconcilePendingPayments({ days: 7, limit: 200, triggeredBy: `cron_${nextRunLabel.replace(/\s+/g, "_")}` });
      } catch (err) {
        console.error("[Payment Reconcile] Scheduled run error:", err?.message || err);
      } finally {
        scheduleNextRun();
      }
    }, waitMs);
  };

  // Catch-up check shortly after startup + schedule exact 12 AM / 12 PM IST cycle
  setTimeout(() => {
    reconcilePendingPayments({ days: 7, limit: 100, triggeredBy: "startup_catchup" }).catch((err) =>
      console.warn("[Payment Reconcile] Startup catch-up warning:", err?.message || err)
    );
  }, 90 * 1000);

  scheduleNextRun();
};
