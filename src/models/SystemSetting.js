import mongoose from "mongoose";

const systemSettingSchema = new mongoose.Schema(
  {
    freeDeliveryAbove: { type: Number, default: 999 },
    supportWebhookUrl: { type: String, default: "" },
    supportPhone: { type: String, default: "917978257002" },
    supportEmail: { type: String, default: "support@smartodisha.in" },

    // Payment Gateway Management (cannot disable both Cashfree and Razorpay simultaneously)
    cashfreeEnabled: { type: Boolean, default: true },
    razorpayEnabled: { type: Boolean, default: true },
    primaryPaymentGateway: {
      type: String,
      enum: ["CASHFREE", "RAZORPAY"],
      default: () => (String(process.env.ACTIVE_PAYMENT_GATEWAY || "").toUpperCase() === "CASHFREE" ? "CASHFREE" : "RAZORPAY")
    },
    autoFallbackPayment: { type: Boolean, default: true },

    // Easy Split / Route Payout Settings
    easySplitEnabled: { type: Boolean, default: true },
    splitSettlementMode: {
      type: String,
      enum: ["INSTANT", "ON_DELIVERY"],
      default: "ON_DELIVERY"
    },

    // Delivery Channel Management (cannot disable both Delhivery and Shadowfax simultaneously)
    delhiveryEnabled: { type: Boolean, default: true },
    shadowfaxEnabled: { type: Boolean, default: true },
    primaryDeliveryChannel: {
      type: String,
      enum: ["DELHIVERY", "SHADOWFAX"],
      default: () => (String(process.env.ACTIVE_DELIVERY_PARTNER || "").toUpperCase() === "DELHIVERY" ? "DELHIVERY" : "SHADOWFAX")
    },
    autoFallbackDelivery: { type: Boolean, default: true },

    // Cash on Delivery (COD) Fee & Advance Collection Settings (Admin-managed)
    codAdvancePercent: { type: Number, default: 10, min: 0, max: 100 },
    shadowfaxCodFee: { type: Number, default: 9, min: 0 },
    delhiveryCodFeePercent: { type: Number, default: 5, min: 0, max: 100 },
    delhiveryCodFeeMin: { type: Number, default: 40, min: 0 },
    delhiveryCodFeeMax: { type: Number, default: 100, min: 0 },

    // Marketplace handling fee (flat, applied to every order) — Admin-managed
    marketplaceFee: { type: Number, default: 0, min: 0 }
  },
  { timestamps: true }
);

systemSettingSchema.pre("validate", function (next) {
  if (!this.cashfreeEnabled && !this.razorpayEnabled) {
    return next(new Error("At least one payment gateway (Cashfree or Razorpay) must remain enabled."));
  }
  if (!this.delhiveryEnabled && !this.shadowfaxEnabled) {
    return next(new Error("At least one delivery channel (Delhivery or Shadowfax) must remain enabled."));
  }
  next();
});

export default mongoose.models.SystemSetting || mongoose.model("SystemSetting", systemSettingSchema);
