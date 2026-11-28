import mongoose from "mongoose";

const stockTxnSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
    type: { 
      type: String, 
      enum: ["SOLD", "ADDED", "ADJUST", "ORDER", "RESTORE", "REVERSAL", "RETURN", "DEDUCTION"], 
      required: true 
    },
    quantity: { type: Number, required: true },
    before: { type: Number, default: 0 },
    after: { type: Number, default: 0 },
    refType: { 
      type: String, 
      enum: ["BILL", "MANUAL", "ORDER", "CANCEL", "RETURN", "SYSTEM"], 
      default: "MANUAL" 
    },
    refId: { type: String, default: "" },
    order: { type: mongoose.Schema.Types.ObjectId, ref: "Order" },
    variantSku: { type: String, default: "" }, // Phase 6 requirement
    note: { type: String, default: "" }
  },
  { timestamps: true }
);

export default mongoose.models.StockTxn || mongoose.model("StockTxn", stockTxnSchema);

