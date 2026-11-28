import mongoose from "mongoose";
import bcrypt from "bcrypt";

const imageSchema = new mongoose.Schema({
  url: { type: String, required: true },
  publicId: { type: String }
});

const storeSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, unique: true, trim: true },
    email: { type: String, required: true, unique: true, trim: true, lowercase: true },
    password: { type: String, required: true },
    phone: { type: String, required: true, trim: true },
    address: {
      line1: { type: String, default: "" },
      line2: { type: String, default: "" },
      city: { type: String, default: "" },
      state: { type: String, default: "" },
      pincode: { type: String, default: "" }
    },
    gstNumber: { type: String, default: "" },
    gstPercentage: { type: Number, default: 18, min: 0, max: 100 },
    image: { type: imageSchema, default: null },
    sellerAvatar: { type: imageSchema, default: null },
    storePercentage: { type: Number, default: 0, min: 0 }, // Store's markup percentage
    adminCutPercentage: { type: Number, default: 5, min: 0 }, // Admin's percentage cut
    isActive: { type: Boolean, default: true },
    isVerified: { type: Boolean, default: true },
    isPopular: { type: Boolean, default: false },
    resetPasswordToken: { type: String },
    resetPasswordExpires: { type: Date },
    otp: { type: String },
    otpExpires: { type: Date },
    // Shiprocket & Pickup Details
    pickupAddress: {
      line1: { type: String, default: "" },
      line2: { type: String, default: "" },
      city: { type: String, default: "" },
      state: { type: String, default: "" },
      pincode: { type: String, default: "" }
    },
    pickupName: { type: String, default: "" },
    pickupPhone: { type: String, default: "" },
    delhiveryPickupLocation: { type: String, default: "" },
    shadowfaxPickupCode: { type: String, default: "" },
    pendingPickupAddress: {
      line1: { type: String, default: "" },
      line2: { type: String, default: "" },
      city: { type: String, default: "" },
      state: { type: String, default: "" },
      pincode: { type: String, default: "" },
      pickupName: { type: String, default: "" },
      pickupPhone: { type: String, default: "" }
    },
    pickupAddressStatus: {
      type: String,
      enum: ['NOT_SET', 'ACTIVE', 'PENDING_APPROVAL'],
      default: 'NOT_SET'
    },
    pickupAddressRequestedAt: { type: Date },
    shiprocketEmail: { type: String, default: "" },
    shiprocketPassword: { type: String, default: "" },
    walletPending: { type: Number, default: 0 },
    walletPaid: { type: Number, default: 0 },
    bankDetails: {
      accountName: { type: String, default: "" },
      accountNumber: { type: String, default: "" },
      ifscCode: { type: String, default: "" },
      bankName: { type: String, default: "" },
      accountType: { type: String, enum: ["SAVINGS", "CURRENT"], default: "CURRENT" }
    },
    upiId: { type: String, default: "" },

    // Seller KYC & Payout Gateway Onboarding (Cashfree Easy Split + Razorpay Route)
    panNumber: { type: String, default: "", uppercase: true, trim: true },
    businessType: {
      type: String,
      enum: ["INDIVIDUAL", "PROPRIETORSHIP", "PARTNERSHIP", "PRIVATE_LIMITED", "LLP"],
      default: "PROPRIETORSHIP"
    },
    legalBusinessName: { type: String, default: "" },
    contactName: { type: String, default: "" },
    cinNumber: { type: String, default: "", uppercase: true, trim: true },
    splitPayoutEnabled: { type: Boolean, default: true },

    cashfreeVendorId: { type: String, default: "" },
    cashfreeVendorStatus: {
      type: String,
      enum: ["NOT_CREATED", "PENDING", "ACTIVE", "FAILED"],
      default: "NOT_CREATED"
    },
    cashfreeLastError: { type: String, default: "" },

    razorpayAccountId: { type: String, default: "" },
    razorpayStakeholderId: { type: String, default: "" },
    razorpayProductId: { type: String, default: "" },
    razorpayAccountStatus: {
      type: String,
      enum: ["NOT_CREATED", "PENDING", "ACTIVATED", "NEEDS_CLARIFICATION", "FAILED"],
      default: "NOT_CREATED"
    },
    razorpayLastError: { type: String, default: "" }
  },
  { timestamps: true }
);

// Hash password before saving
storeSchema.pre("save", async function (next) {
  if (!this.isModified("password")) return next();
  try {
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
    next();
  } catch (err) {
    next(err);
  }
});

// Method to compare passwords
storeSchema.methods.comparePassword = async function (candidatePassword) {
  return await bcrypt.compare(candidatePassword, this.password);
};

storeSchema.index({ name: 1 }, { unique: true });
storeSchema.index({ email: 1 }, { unique: true });

export default mongoose.models.Store || mongoose.model("Store", storeSchema);
