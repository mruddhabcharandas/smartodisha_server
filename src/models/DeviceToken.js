import mongoose from "mongoose";

const deviceTokenSchema = new mongoose.Schema(
  {
    ownerType: {
      type: String,
      enum: ["customer", "store", "admin", "partner"],
      required: true,
      index: true
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      index: true
    },
    token: {
      type: String,
      required: true,
      unique: true,
      trim: true
    },
    platform: {
      type: String,
      enum: ["android", "ios", "web"],
      default: "android"
    },
    appVariant: {
      type: String,
      enum: ["user", "seller", "admin", "partner"],
      default: "user"
    },
    deviceModel: { type: String, default: "" },
    appVersion: { type: String, default: "" },
    lastActiveAt: { type: Date, default: Date.now },
    isActive: { type: Boolean, default: true, index: true }
  },
  { timestamps: true }
);

deviceTokenSchema.index({ ownerType: 1, ownerId: 1, isActive: 1 });

export default mongoose.models.DeviceToken || mongoose.model("DeviceToken", deviceTokenSchema);
