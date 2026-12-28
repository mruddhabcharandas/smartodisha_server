import express from "express";
import mongoose from "mongoose";
import { auth, requireRole } from "../middleware/auth.js";
import DeviceToken from "../models/DeviceToken.js";
import AppNotification from "../models/AppNotification.js";
import { getFcmStatus, sendPushToRecipient, broadcastPush } from "../services/fcm.service.js";

const router = express.Router();

const resolveOwnerFromReq = (req) => {
  const role = String(req.user?.role || "");
  const id = req.user?.id || req.user?._id;
  if (!id || !mongoose.isValidObjectId(id)) return null;

  if (role === "customer") return { ownerType: "customer", ownerId: id };
  if (role === "store") return { ownerType: "store", ownerId: id };
  if (role === "partner") return { ownerType: "partner", ownerId: id };
  if (role === "admin" || role === "staff") return { ownerType: "admin", ownerId: id };
  return null;
};

// Public / health status of FCM gateway (no secret leak)
router.get("/status", (req, res) => {
  res.json(getFcmStatus());
});

// Register or refresh an FCM device token for logged-in Customer, Seller, Partner, or Admin
router.post("/register", auth, async (req, res) => {
  try {
    const owner = resolveOwnerFromReq(req);
    if (!owner) return res.status(403).json({ error: "unsupported_role" });

    const { token, platform = "android", appVariant = "user", deviceModel = "", appVersion = "" } = req.body || {};
    const cleanToken = String(token || "").trim();
    if (!cleanToken || cleanToken.length < 16) {
      return res.status(400).json({ error: "invalid_fcm_token" });
    }

    const validPlatform = ["android", "ios", "web"].includes(platform) ? platform : "android";
    const validVariant = ["user", "seller", "admin", "partner"].includes(appVariant)
      ? appVariant
      : (owner.ownerType === "store" ? "seller" : "user");

    const doc = await DeviceToken.findOneAndUpdate(
      { token: cleanToken },
      {
        $set: {
          ownerType: owner.ownerType,
          ownerId: owner.ownerId,
          platform: validPlatform,
          appVariant: validVariant,
          deviceModel: String(deviceModel || "").slice(0, 120),
          appVersion: String(appVersion || "").slice(0, 40),
          lastActiveAt: new Date(),
          isActive: true
        }
      },
      { upsert: true, new: true }
    );

    res.json({ success: true, id: doc._id, ownerType: doc.ownerType });
  } catch (err) {
    console.error("FCM register error:", err);
    res.status(500).json({ error: "Failed to register push token" });
  }
});

// Deactivate device token on logout
router.post("/unregister", auth, async (req, res) => {
  try {
    const cleanToken = String(req.body?.token || "").trim();
    if (cleanToken) {
      await DeviceToken.updateOne({ token: cleanToken }, { $set: { isActive: false } });
    } else {
      const owner = resolveOwnerFromReq(req);
      if (owner) {
        await DeviceToken.updateMany(
          { ownerType: owner.ownerType, ownerId: owner.ownerId },
          { $set: { isActive: false } }
        );
      }
    }
    res.json({ success: true });
  } catch (err) {
    console.error("FCM unregister error:", err);
    res.status(500).json({ error: "Failed to unregister push token" });
  }
});

// Get notification inbox for the authenticated Customer / Seller / Admin
router.get("/notifications", auth, async (req, res) => {
  try {
    const owner = resolveOwnerFromReq(req);
    if (!owner) return res.status(403).json({ error: "unsupported_role" });

    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 30));
    const filter =
      owner.ownerType === "admin"
        ? { recipientType: "admin" }
        : { recipientType: owner.ownerType, recipientId: owner.ownerId };

    const [items, unreadCount] = await Promise.all([
      AppNotification.find(filter).sort({ createdAt: -1 }).limit(limit).lean(),
      AppNotification.countDocuments({ ...filter, isRead: false })
    ]);

    res.json({ items, unreadCount });
  } catch (err) {
    console.error("Fetch notifications error:", err);
    res.status(500).json({ error: "Failed to load notifications" });
  }
});

// Mark one or all notifications as read
router.patch("/notifications/read", auth, async (req, res) => {
  try {
    const owner = resolveOwnerFromReq(req);
    if (!owner) return res.status(403).json({ error: "unsupported_role" });

    const { notificationId } = req.body || {};
    const baseFilter =
      owner.ownerType === "admin"
        ? { recipientType: "admin" }
        : { recipientType: owner.ownerType, recipientId: owner.ownerId };

    if (notificationId && mongoose.isValidObjectId(notificationId)) {
      await AppNotification.updateOne(
        { _id: notificationId, ...baseFilter },
        { $set: { isRead: true, readAt: new Date() } }
      );
    } else {
      await AppNotification.updateMany(
        { ...baseFilter, isRead: false },
        { $set: { isRead: true, readAt: new Date() } }
      );
    }
    res.json({ success: true });
  } catch (err) {
    console.error("Mark notifications read error:", err);
    res.status(500).json({ error: "Failed to mark notifications read" });
  }
});

// Self-test push endpoint for verifying Firebase FCM connectivity
router.post("/test", auth, async (req, res) => {
  try {
    const owner = resolveOwnerFromReq(req);
    if (!owner) return res.status(403).json({ error: "unsupported_role" });

    const result = await sendPushToRecipient({
      recipientType: owner.ownerType,
      recipientId: owner.ownerId,
      title: String(req.body?.title || "SmartOdisha Push Notification Test"),
      body: String(req.body?.body || "Push notifications are connected and active on your device."),
      eventType: "PUSH_TEST",
      route: owner.ownerType === "store" ? "/business/dashboard" : "/",
      channelId: "general_channel"
    });
    res.json({ ...result, fcm: getFcmStatus() });
  } catch (err) {
    res.status(500).json({ error: "Push test failed", message: err.message });
  }
});

// Admin broadcast push to all customer or seller devices
router.post("/broadcast", auth, requireRole("admin"), async (req, res) => {
  try {
    const { recipientType = "customer", title, body, route = "/" } = req.body || {};
    if (!title || !body) return res.status(400).json({ error: "title_and_body_required" });
    if (!["customer", "store"].includes(recipientType)) {
      return res.status(400).json({ error: "invalid_recipient_type" });
    }
    const result = await broadcastPush({ recipientType, title, body, route });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ error: "Broadcast failed", message: err.message });
  }
});

export default router;
