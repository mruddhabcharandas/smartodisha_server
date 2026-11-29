import mongoose from "mongoose";

const orderItemSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
    name: { type: String, required: true },
    price: { type: Number, required: true },
    originalStorePrice: { type: Number },
    gst: { type: Number, required: true },
    quantity: { type: Number, required: true },
    lineTotal: { type: Number, required: true },
    variantSku: { type: String, default: "" },
    attributes: { type: Map, of: String },
    image: { type: String, default: "" }
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    orderNumber: { type: String, unique: true },
    customer: {
      name: { type: String, required: true },
      phone: { type: String, required: true },
      alternatePhone: { type: String, default: "" },
      email: { type: String, default: "" }
    },
    store: { type: mongoose.Schema.Types.ObjectId, ref: "Store", required: true }, // Added store reference
    items: { type: [orderItemSchema], required: true },
    totalEstimate: { type: Number, required: true },
    productTotal: { type: Number, default: 0 }, // Total after coupon, before shipping
    shippingCost: { type: Number, default: 0 },
    codCharge: { type: Number, default: 0 },
    marketplaceFee: { type: Number, default: 0 },
    storeRevenue: { type: Number, default: 0 }, // Store's revenue after admin cut
    adminRevenue: { type: Number, default: 0 }, // Admin's cut
    couponCode: { type: String, default: "" },
    couponDiscount: { type: Number, default: 0 },
    paymentMethod: { type: String, enum: ["CASHFREE", "RAZORPAY", "MANUAL", "COD"], default: "CASHFREE" },
    paymentGateway: { type: String, enum: ["CASHFREE", "RAZORPAY", "MANUAL"], default: "CASHFREE" },
    paymentStatus: { 
      type: String, 
      enum: ["PENDING", "PAID", "PARTIAL_PAID", "PARTIALLY_PAID", "FAILED", "REFUNDED", "PARTIALLY_REFUNDED"], 
      default: "PENDING" 
    },
    cashfreeOrderId: { type: String },
    cashfreePaymentId: { type: String },
    cashfreeSignature: { type: String },
    razorpayOrderId: { type: String },
    razorpayPaymentId: { type: String },
    razorpaySignature: { type: String },
    splitDetails: {
      enabled: { type: Boolean, default: false },
      gateway: { type: String, default: "" },
      vendorId: { type: String, default: "" },
      sellerAmount: { type: Number, default: 0 },
      adminAmount: { type: Number, default: 0 },
      transferId: { type: String, default: "" },
      settlementMode: { type: String, default: "ON_DELIVERY" },
      status: { type: String, enum: ["NONE", "PENDING", "ON_HOLD", "SETTLED", "REVERSED", "FAILED"], default: "NONE" },
      settledAt: { type: Date },
      error: { type: String, default: "" }
    },
    codDueAmount: { type: Number, default: 0 },
    codAdvancePercent: { type: Number, default: 10 },
    status: { 
      type: String, 
      enum: [
        "PENDING", 
        "PENDING_PAYMENT", 
        "PENDING_CASH_APPROVAL",
        "NEW",
        "CONFIRMED", 
        "PROCESSING", 
        "PACKED", 
        "SHIPPED", 
        "OUT_FOR_DELIVERY", 
        "DELIVERED", 
        "FULFILLED", 
        "CANCELLED", 
        "RETURNED"
      ], 
      default: "PENDING" 
    },
    notes: { type: String, default: "" },
    feedbackRating: { type: Number, min: 1, max: 5 },
    feedbackComment: { type: String, default: "" },
    feedbackTags: [{ type: String }],
    feedbackAt: { type: Date },
    shipping: {
      provider: { type: String, default: "DELHIVERY" },
      waybill: { type: String },
      status: { type: String },
      trackingUrl: { type: String }
    },
    delhiveryWaybill: { type: String, default: "" },
    shadowfaxAwb: { type: String, default: "" },
    shadowfaxOrderId: { type: String, default: "" },
    shipment_status: { type: String, default: "" },
    shippingAddress: {
      line1: { type: String, required: true },
      line2: { type: String, default: "" },
      city: { type: String, required: true },
      state: { type: String, required: true },
      pincode: { type: String, required: true }
    },
    shiprocketOrderId: { type: String, default: "" },
    shiprocketShipmentId: { type: String, default: "" },
    shiprocketAwbNumber: { type: String, default: "" },
    refundAmount: { type: Number, default: 0 },
    refundReason: { type: String, default: "" },
    refundId: { type: String, default: "" },
    refundStatus: { type: String, enum: ["NONE", "PENDING", "SUCCESS", "FAILED"], default: "NONE" },
    cancelRequest: {
      status: { type: String, enum: ["NONE", "PENDING", "APPROVED", "REJECTED"], default: "NONE" },
      reason: { type: String, default: "" },
      requestedBy: { type: String, enum: ["", "customer", "store", "admin"], default: "" },
      requestedById: { type: String, default: "" },
      requestedAt: { type: Date },
      reviewedBy: { type: String, default: "" },
      reviewedAt: { type: Date },
      adminNote: { type: String, default: "" },
      estimatedRefundAmount: { type: Number, default: 0 }
    },
    stockDeducted: { type: Boolean, default: false }
  },
  { timestamps: true }
);

// Pre-save hook to generate order number
orderSchema.pre('save', async function (next) {
  if (!this.orderNumber) {
    try {
      // Get the current year and month
      const now = new Date();
      const year = now.getFullYear().toString().slice(-2);
      const month = (now.getMonth() + 1).toString().padStart(2, '0');
      
      // Find the last order with the same year and month prefix
      const lastOrder = await this.constructor.findOne(
        { orderNumber: { $regex: `^OD${year}${month}` } },
        { orderNumber: 1 },
        { sort: { orderNumber: -1 } }
      );
      
      let sequence = 1;
      if (lastOrder) {
        const lastSequence = parseInt(lastOrder.orderNumber.slice(-6), 10);
        sequence = lastSequence + 1;
      }
      
      this.orderNumber = `OD${year}${month}${sequence.toString().padStart(6, '0')}`;
    } catch (error) {
      console.error('Error generating order number:', error);
      // Fallback to timestamp-based order number
      this.orderNumber = `OD${Date.now().toString().slice(-8)}`;
    }
  }
  next();
});

orderSchema.index({ status: 1 });
orderSchema.index({ "cancelRequest.status": 1, createdAt: -1 });
orderSchema.index({ createdAt: -1 });
orderSchema.index({ orderNumber: 1 });

export default mongoose.models.Order || mongoose.model("Order", orderSchema);
