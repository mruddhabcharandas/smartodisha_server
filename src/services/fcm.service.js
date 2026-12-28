import crypto from "crypto";
import fs from "fs";
import axios from "axios";
import DeviceToken from "../models/DeviceToken.js";
import AppNotification from "../models/AppNotification.js";
import Customer from "../models/Customer.js";
import Admin from "../models/Admin.js";

let cachedCreds = null;
let credsLoaded = false;
let cachedOAuthToken = null;
let oauthTokenExpiresAt = 0;

/**
 * Loads Firebase service account credentials from:
 * 1) FIREBASE_SERVICE_ACCOUNT_JSON (raw JSON string or base64 JSON)
 * 2) FIREBASE_SERVICE_ACCOUNT_PATH (path to service-account.json file)
 * 3) FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY
 */
function loadFirebaseCredentials() {
  if (credsLoaded) return cachedCreds;
  credsLoaded = true;

  try {
    const rawJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
    if (rawJson) {
      let decoded = rawJson;
      if (!rawJson.startsWith("{")) {
        decoded = Buffer.from(rawJson, "base64").toString("utf8");
      }
      const parsed = JSON.parse(decoded);
      if (parsed?.project_id && parsed?.client_email && parsed?.private_key) {
        cachedCreds = {
          projectId: parsed.project_id,
          clientEmail: parsed.client_email,
          privateKey: String(parsed.private_key).replace(/\\n/g, "\n")
        };
        return cachedCreds;
      }
    }

    const jsonPath = (process.env.FIREBASE_SERVICE_ACCOUNT_PATH || process.env.GOOGLE_APPLICATION_CREDENTIALS || "").trim();
    if (jsonPath && fs.existsSync(jsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
      if (parsed?.project_id && parsed?.client_email && parsed?.private_key) {
        cachedCreds = {
          projectId: parsed.project_id,
          clientEmail: parsed.client_email,
          privateKey: String(parsed.private_key).replace(/\\n/g, "\n")
        };
        return cachedCreds;
      }
    }

    const projectId = (process.env.FIREBASE_PROJECT_ID || "").trim();
    const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || "").trim();
    const privateKey = (process.env.FIREBASE_PRIVATE_KEY || "").replace(/\\n/g, "\n").trim();
    if (projectId && clientEmail && privateKey) {
      cachedCreds = { projectId, clientEmail, privateKey };
      return cachedCreds;
    }
  } catch (err) {
    console.warn("[FCM] Credential parse warning:", err?.message || err);
  }

  cachedCreds = null;
  return null;
}

export function resetFcmCredentialsCache() {
  credsLoaded = false;
  cachedCreds = null;
  cachedOAuthToken = null;
  oauthTokenExpiresAt = 0;
}

export function getFcmStatus() {
  const creds = loadFirebaseCredentials();
  return {
    configured: Boolean(creds),
    projectId: creds?.projectId || null
  };
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function getFirebaseAccessToken() {
  const creds = loadFirebaseCredentials();
  if (!creds) return null;

  const now = Math.floor(Date.now() / 1000);
  if (cachedOAuthToken && oauthTokenExpiresAt > now + 120) {
    return { token: cachedOAuthToken, projectId: creds.projectId };
  }

  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: creds.clientEmail,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600
    })
  );

  const signInput = `${header}.${claim}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signInput);
  signer.end();
  const signature = signer
    .sign(creds.privateKey, "base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");

  const assertion = `${signInput}.${signature}`;
  const { data } = await axios.post(
    "https://oauth2.googleapis.com/token",
    new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    }).toString(),
    {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      timeout: 10000
    }
  );

  cachedOAuthToken = data?.access_token || null;
  oauthTokenExpiresAt = now + Number(data?.expires_in || 3600);
  return cachedOAuthToken ? { token: cachedOAuthToken, projectId: creds.projectId } : null;
}

function stringifyFcmData(obj = {}) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    out[String(k)] = typeof v === "string" ? v : JSON.stringify(v);
  }
  return out;
}

async function sendToFcmToken({ fcmToken, title, body, channelId, dataPayload, accessToken, projectId }) {
  const url = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;
  const payload = {
    message: {
      token: fcmToken,
      notification: { title, body },
      data: dataPayload,
      android: {
        priority: "HIGH",
        notification: {
          channel_id: channelId || "general_channel",
          sound: "default",
          default_sound: true,
          click_action: "FCM_PLUGIN_ACTIVITY"
        }
      },
      apns: {
        payload: {
          aps: {
            sound: "default",
            badge: 1
          }
        }
      }
    }
  };

  try {
    const res = await axios.post(url, payload, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      timeout: 10000
    });
    return { ok: true, messageId: res.data?.name || "" };
  } catch (err) {
    const errBody = err?.response?.data?.error;
    const fcmCode =
      errBody?.details?.find?.((d) => d?.errorCode)?.errorCode ||
      errBody?.status ||
      "";
    const invalidToken =
      fcmCode === "UNREGISTERED" ||
      fcmCode === "INVALID_ARGUMENT" ||
      err?.response?.status === 404;

    if (invalidToken) {
      await DeviceToken.updateOne({ token: fcmToken }, { $set: { isActive: false } }).catch(() => {});
    }
    return { ok: false, error: errBody?.message || err.message, invalidToken };
  }
}

/**
 * Persists an AppNotification record and dispatches FCM push to all active devices
 * registered for the recipient. Safe to call in fire-and-forget event handlers.
 */
export async function sendPushToRecipient({
  recipientType,
  recipientId,
  title,
  body,
  eventType = "GENERAL",
  route = "/",
  channelId = "general_channel",
  data = {},
  saveNotification = true
}) {
  try {
    if (!recipientType || !title || !body) return { sent: 0, stored: false };

    let notifDoc = null;
    if (saveNotification) {
      notifDoc = await AppNotification.create({
        recipientType,
        recipientId: recipientId || null,
        title: String(title).trim(),
        body: String(body).trim(),
        eventType,
        route,
        channelId,
        data
      }).catch(() => null);
    }

    if (!recipientId) return { sent: 0, stored: Boolean(notifDoc) };

    const devices = await DeviceToken.find({
      ownerType: recipientType,
      ownerId: recipientId,
      isActive: true
    })
      .select("token")
      .lean();

    if (!devices.length) {
      return { sent: 0, stored: Boolean(notifDoc), notificationId: notifDoc?._id };
    }

    const authInfo = await getFirebaseAccessToken();
    if (!authInfo) {
      return { sent: 0, stored: Boolean(notifDoc), disabled: true, notificationId: notifDoc?._id };
    }

    const dataPayload = stringifyFcmData({
      ...data,
      eventType,
      route,
      notificationId: notifDoc?._id ? notifDoc._id.toString() : ""
    });

    let sent = 0;
    let firstMessageId = "";
    const results = await Promise.all(
      devices.map((d) =>
        sendToFcmToken({
          fcmToken: d.token,
          title: String(title),
          body: String(body),
          channelId,
          dataPayload,
          accessToken: authInfo.token,
          projectId: authInfo.projectId
        })
      )
    );

    for (const r of results) {
      if (r.ok) {
        sent++;
        if (!firstMessageId && r.messageId) firstMessageId = r.messageId;
      }
    }

    if (notifDoc && sent > 0) {
      await AppNotification.updateOne(
        { _id: notifDoc._id },
        { $set: { fcmSentCount: sent, fcmMessageId: firstMessageId } }
      ).catch(() => {});
    }

    return { sent, stored: Boolean(notifDoc), notificationId: notifDoc?._id };
  } catch (err) {
    console.warn(`[FCM] sendPushToRecipient (${eventType}) failed:`, err?.message || err);
    return { sent: 0, error: err?.message };
  }
}

export async function sendPushToAdmins({ title, body, eventType = "ADMIN_ALERT", route = "/admin", data = {} }) {
  try {
    await AppNotification.create({
      recipientType: "admin",
      recipientId: null,
      title: String(title).trim(),
      body: String(body).trim(),
      eventType,
      route,
      channelId: "orders_channel",
      data
    }).catch(() => null);

    const admins = await Admin.find({}).select("_id").lean();
    const adminIds = admins.map((a) => a._id);
    if (!adminIds.length) return { sent: 0 };

    const devices = await DeviceToken.find({
      ownerType: "admin",
      ownerId: { $in: adminIds },
      isActive: true
    })
      .select("token")
      .lean();
    if (!devices.length) return { sent: 0 };

    const authInfo = await getFirebaseAccessToken();
    if (!authInfo) return { sent: 0, disabled: true };

    const dataPayload = stringifyFcmData({ ...data, eventType, route });
    const results = await Promise.all(
      devices.map((d) =>
        sendToFcmToken({
          fcmToken: d.token,
          title: String(title),
          body: String(body),
          channelId: "orders_channel",
          dataPayload,
          accessToken: authInfo.token,
          projectId: authInfo.projectId
        })
      )
    );
    return { sent: results.filter((r) => r.ok).length };
  } catch (err) {
    console.warn("[FCM] sendPushToAdmins failed:", err?.message || err);
    return { sent: 0 };
  }
}

export async function broadcastPush({ recipientType = "customer", title, body, eventType = "ANNOUNCEMENT", route = "/", data = {} }) {
  const devices = await DeviceToken.find({
    ownerType: recipientType,
    isActive: true
  })
    .select("token ownerId")
    .lean();

  // Store unique recipient notifications (capped reasonably)
  const uniqueOwnerIds = [...new Set(devices.map((d) => String(d.ownerId)))];
  if (uniqueOwnerIds.length > 0) {
    await AppNotification.insertMany(
      uniqueOwnerIds.map((id) => ({
        recipientType,
        recipientId: id,
        title,
        body,
        eventType,
        route,
        channelId: "general_channel",
        data
      })),
      { ordered: false }
    ).catch(() => {});
  }

  const authInfo = await getFirebaseAccessToken();
  if (!authInfo) return { sent: 0, recipients: uniqueOwnerIds.length, disabled: true };

  const dataPayload = stringifyFcmData({ ...data, eventType, route });
  const results = await Promise.all(
    devices.map((d) =>
      sendToFcmToken({
        fcmToken: d.token,
        title,
        body,
        channelId: "general_channel",
        dataPayload,
        accessToken: authInfo.token,
        projectId: authInfo.projectId
      })
    )
  );
  return { sent: results.filter((r) => r.ok).length, totalDevices: devices.length };
}

/**
 * Resolves Customer Mongo ObjectId from an Order document.
 */
async function resolveCustomerIdForOrder(order) {
  if (!order) return null;
  if (order.customerId) return order.customerId;
  const email = String(order.customer?.email || "").trim().toLowerCase();
  const phone = String(order.customer?.phone || "").replace(/\D/g, "").slice(-10);

  if (email) {
    const byEmail = await Customer.findOne({ email }).select("_id").lean();
    if (byEmail?._id) return byEmail._id;
  }
  if (phone && phone.length === 10) {
    const byPhone = await Customer.findOne({ phone: new RegExp(`${phone}$`) }).select("_id").lean();
    if (byPhone?._id) return byPhone._id;
  }
  return null;
}

// ==================== HIGH-LEVEL MARKETPLACE EVENT TRIGGERS ====================

export async function pushOrderPlaced(order) {
  if (!order) return;
  const orderNum = order.orderNumber || String(order._id).slice(-8).toUpperCase();
  const total = Number(order.totalEstimate || 0).toLocaleString("en-IN");

  const customerId = await resolveCustomerIdForOrder(order);
  if (customerId) {
    await sendPushToRecipient({
      recipientType: "customer",
      recipientId: customerId,
      title: `Order Confirmed (#${orderNum})`,
      body: `Your order of ₹${total} has been confirmed and is being prepared.`,
      eventType: "ORDER_CONFIRMED",
      route: "/orders",
      channelId: "orders_channel",
      data: { orderId: String(order._id), orderNumber: orderNum }
    });
  }

  if (order.store) {
    const qty = (order.items || []).reduce((s, it) => s + (it.quantity || 1), 0);
    const earnings = Number(order.storeRevenue || 0).toLocaleString("en-IN");
    await sendPushToRecipient({
      recipientType: "store",
      recipientId: order.store,
      title: `New Order Received (#${orderNum})`,
      body: `${qty} item(s) ordered. Estimated earnings: ₹${earnings}. Tap to fulfill.`,
      eventType: "SELLER_NEW_ORDER",
      route: "/business/orders",
      channelId: "orders_channel",
      data: { orderId: String(order._id), orderNumber: orderNum }
    });
  }

  await sendPushToAdmins({
    title: `New Order #${orderNum}`,
    body: `Order of ₹${total} placed by ${order.customer?.name || "Customer"}.`,
    eventType: "ADMIN_NEW_ORDER",
    route: "/admin/orders",
    data: { orderId: String(order._id), orderNumber: orderNum }
  });
}

export async function pushOrderStatusUpdated(order, status, extra = {}) {
  if (!order || !status) return;
  const orderNum = order.orderNumber || String(order._id).slice(-8).toUpperCase();
  const customerId = await resolveCustomerIdForOrder(order);

  const statusCopy = {
    CONFIRMED: {
      title: `Order #${orderNum} Confirmed`,
      body: "The seller has confirmed your order and is preparing it for dispatch."
    },
    PROCESSING: {
      title: `Preparing Order #${orderNum}`,
      body: "Your items are being picked and inspected for packaging."
    },
    PACKED: {
      title: `Order #${orderNum} Packed`,
      body: "Your parcel is packed and awaiting courier pickup."
    },
    SHIPPED: {
      title: `Order #${orderNum} Dispatched`,
      body: extra.waybill
        ? `Shipped via ${extra.provider || "Courier"}. Waybill: ${extra.waybill}.`
        : "Your parcel has been handed over to our delivery partner."
    },
    OUT_FOR_DELIVERY: {
      title: `Out for Delivery (#${orderNum})`,
      body: "Your parcel arrives today. Please keep someone available to receive it."
    },
    DELIVERED: {
      title: `Order #${orderNum} Delivered`,
      body: "Your order has been delivered. Thank you for shopping with SmartOdisha."
    },
    RETURNED: {
      title: `Return Processed (#${orderNum})`,
      body: "Your returned parcel has been received at our facility."
    },
    CANCELLED: {
      title: `Order #${orderNum} Cancelled`,
      body: extra.refundAmount > 0
        ? `Cancelled. Refund of ₹${Number(extra.refundAmount).toLocaleString("en-IN")} initiated.`
        : "Your order has been cancelled."
    }
  }[status];

  if (customerId && statusCopy) {
    await sendPushToRecipient({
      recipientType: "customer",
      recipientId: customerId,
      title: statusCopy.title,
      body: statusCopy.body,
      eventType: `ORDER_${status}`,
      route: "/orders",
      channelId: "orders_channel",
      data: { orderId: String(order._id), orderNumber: orderNum, status }
    });
  }

  if (status === "DELIVERED" && order.store) {
    const rawEarnings = Number(order.storeRevenue || 0);
    const earnings = rawEarnings.toLocaleString("en-IN");
    await sendPushToRecipient({
      recipientType: "store",
      recipientId: order.store,
      title: `Order #${orderNum} Delivered`,
      body: rawEarnings > 0
        ? `Order delivered. ₹${earnings} credited to your earnings balance.`
        : "Order has been delivered successfully.",
      eventType: "SELLER_ORDER_DELIVERED",
      route: "/business/wallet",
      channelId: "payments_channel",
      data: { orderId: String(order._id), orderNumber: orderNum }
    });
  }

  if (status === "CANCELLED" && order.store) {
    await sendPushToRecipient({
      recipientType: "store",
      recipientId: order.store,
      title: `Order #${orderNum} Cancelled`,
      body: "Do not dispatch this parcel. Inventory has been restored automatically.",
      eventType: "SELLER_ORDER_CANCELLED",
      route: "/business/orders",
      channelId: "orders_channel",
      data: { orderId: String(order._id), orderNumber: orderNum }
    });
  }
}

export async function pushCancelRequested({ order, requestedBy, reason }) {
  if (!order) return;
  const orderNum = order.orderNumber || String(order._id).slice(-8).toUpperCase();

  if (requestedBy === "customer" && order.store) {
    await sendPushToRecipient({
      recipientType: "store",
      recipientId: order.store,
      title: `Cancellation Requested (#${orderNum})`,
      body: `Customer requested cancellation (${reason || "Requested"}). Hold dispatch pending review.`,
      eventType: "SELLER_CANCEL_REQUESTED",
      route: "/business/orders",
      channelId: "orders_channel",
      data: { orderId: String(order._id), orderNumber: orderNum }
    });
  } else if (requestedBy === "store") {
    const customerId = await resolveCustomerIdForOrder(order);
    if (customerId) {
      await sendPushToRecipient({
        recipientType: "customer",
        recipientId: customerId,
        title: `Order #${orderNum} Update`,
        body: "A cancellation request has been submitted for your order and is under review.",
        eventType: "ORDER_CANCEL_REQUESTED",
        route: "/orders",
        channelId: "orders_channel",
        data: { orderId: String(order._id), orderNumber: orderNum }
      });
    }
  }

  await sendPushToAdmins({
    title: `Cancel Approval Needed (#${orderNum})`,
    body: `Requested by ${requestedBy}: ${reason || "No reason provided"}`,
    eventType: "ADMIN_CANCEL_REQUEST",
    route: "/admin/cancel-requests",
    data: { orderId: String(order._id), orderNumber: orderNum }
  });
}

export async function pushCancelReviewed({ order, approved, reason, refundAmount = 0 }) {
  if (!order) return;
  const orderNum = order.orderNumber || String(order._id).slice(-8).toUpperCase();
  const customerId = await resolveCustomerIdForOrder(order);

  if (approved) {
    await pushOrderStatusUpdated(order, "CANCELLED", { refundAmount });
  } else {
    if (customerId) {
      await sendPushToRecipient({
        recipientType: "customer",
        recipientId: customerId,
        title: `Cancellation Declined (#${orderNum})`,
        body: reason || "Your cancellation request was declined. Order remains active.",
        eventType: "ORDER_CANCEL_REJECTED",
        route: "/orders",
        channelId: "orders_channel",
        data: { orderId: String(order._id), orderNumber: orderNum }
      });
    }
    if (order.store) {
      await sendPushToRecipient({
        recipientType: "store",
        recipientId: order.store,
        title: `Cancellation Declined (#${orderNum})`,
        body: "Order remains active. Please proceed with fulfillment.",
        eventType: "SELLER_CANCEL_REJECTED",
        route: "/business/orders",
        channelId: "orders_channel",
        data: { orderId: String(order._id), orderNumber: orderNum }
      });
    }
  }
}

export async function pushListingReviewed({ product, approved, reason = "" }) {
  if (!product?.store) return;
  await sendPushToRecipient({
    recipientType: "store",
    recipientId: product.store,
    title: approved ? "Product Live in Catalogue" : "Listing Needs Revision",
    body: approved
      ? `"${product.name}" has been verified and published to customers.`
      : `"${product.name}" requires updates: ${reason || "Check listing details."}`,
    eventType: approved ? "LISTING_APPROVED" : "LISTING_REJECTED",
    route: "/business/products",
    channelId: "catalog_channel",
    data: { productId: String(product._id) }
  });
}

export async function pushPickupReviewed({ storeId, approved }) {
  if (!storeId) return;
  await sendPushToRecipient({
    recipientType: "store",
    recipientId: storeId,
    title: approved ? "Pickup Location Activated" : "Pickup Update Requires Revision",
    body: approved
      ? "Your new warehouse pickup location is verified and active for shipments."
      : "Your requested pickup address update was not accepted. Your previous address stays active.",
    eventType: approved ? "PICKUP_APPROVED" : "PICKUP_REJECTED",
    route: "/business/profile",
    channelId: "general_channel",
    data: {}
  });
}

export async function pushWalletPayout({ storeId, amount, referenceId = "" }) {
  if (!storeId) return;
  const amt = Number(amount || 0).toLocaleString("en-IN");
  await sendPushToRecipient({
    recipientType: "store",
    recipientId: storeId,
    title: `Payout Disbursed: ₹${amt}`,
    body: referenceId
      ? `Settlement transfer completed. Ref: ${referenceId}.`
      : "Your settlement payout has been transferred to your registered account.",
    eventType: "SELLER_PAYOUT",
    route: "/business/wallet",
    channelId: "payments_channel",
    data: { amount, referenceId }
  });
}

export async function pushWalletDeduction({ storeId, amount, note = "" }) {
  if (!storeId) return;
  const amt = Number(amount || 0).toLocaleString("en-IN");
  await sendPushToRecipient({
    recipientType: "store",
    recipientId: storeId,
    title: `Wallet Adjustment: -₹${amt}`,
    body: note || "A settlement adjustment was recorded on your pending wallet balance.",
    eventType: "SELLER_DEDUCTION",
    route: "/business/wallet",
    channelId: "payments_channel",
    data: { amount }
  });
}

export async function pushSupportTicketUpdate({ ticket, to = "customer", title, body, eventType = "SUPPORT_UPDATE" }) {
  if (!ticket) return;
  if (to === "customer" && ticket.customer) {
    await sendPushToRecipient({
      recipientType: "customer",
      recipientId: ticket.customer._id || ticket.customer,
      title: title || `Support Reply: ${ticket.subject}`,
      body: body || "You have a new response on your support ticket.",
      eventType,
      route: "/profile",
      channelId: "general_channel",
      data: { ticketId: String(ticket._id) }
    });
  } else if (to === "admin") {
    await sendPushToAdmins({
      title: title || `Support Ticket: ${ticket.subject}`,
      body: body || "Customer sent a support update.",
      eventType,
      route: "/admin/tickets",
      data: { ticketId: String(ticket._id) }
    });
  }
}

export async function pushLowStockToSeller({ storeId, productId, productName, stock }) {
  if (!storeId || !productName) return;
  await sendPushToRecipient({
    recipientType: "store",
    recipientId: storeId,
    title: `Low Stock Alert: ${productName}`,
    body: `Only ${stock} unit(s) remaining. Restock soon to avoid missed orders.`,
    eventType: "SELLER_LOW_STOCK",
    route: "/business/inventory",
    channelId: "catalog_channel",
    data: { productId: String(productId || ""), stock }
  });
}
