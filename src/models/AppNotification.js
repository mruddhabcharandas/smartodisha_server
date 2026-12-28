import mongoose from "mongoose";

const appNotificationSchema = new mongoose.Schema(
  {
    recipientType: {
      type: String,
      enum: ["customer", "store", "admin", "partner"],
      required: true,
      index: true
    },
    recipientId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true
    },
    title: { type: String, required: true, trim: true },
    body: { type: String, required: true, trim: true },
    eventType: { type: String, default: "GENERAL", index: true },
    route: { type: String, default: "/" },
    channelId: { type: String, default: "general_channel" },
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
    isRead: { type: Boolean, default: false, index: true },
    readAt: { type: Date, default: null },
    fcmSentCount: { type: Number, default: 0 },
    fcmMessageId: { type: String, default: "" }
  },
  { timestamps: true }
);

appNotificationSchema.index({ recipientType: 1, recipientId: 1, createdAt: -1 });
appNotificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 }); // 90-day retention

export default mongoose.models.AppNotification || mongoose.model("AppNotification", appNotificationSchema);
