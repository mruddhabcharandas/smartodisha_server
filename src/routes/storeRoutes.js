import express from "express";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import mongoose from "mongoose";
import Store from "../models/Store.js";
import StoreRequest from "../models/StoreRequest.js";
import Product from "../models/Product.js";
import Order from "../models/Order.js";
import Category from "../models/Category.js";
import SubCategory from "../models/SubCategory.js";
import Brand from "../models/Brand.js";
import AuditLog from "../models/AuditLog.js";
import StockTxn from "../models/StockTxn.js";
import { restoreOrderStock } from "../lib/inventory.js";
import { sendEmail, sendCustomerOrderStatusUpdateEmail } from "../lib/mailer.js";
import { delCache, bumpCacheVersion } from "../lib/redis.js";
import { notifyAdmin } from "../lib/socket.js";
import { pushOrderStatusUpdated, pushCancelRequested, sendPushToAdmins } from "../services/fcm.service.js";
import {
  sanitizeVariantAttrs,
  hasDuplicateVariantAttrs,
  resolveVariantSku,
  safeVariantNumber,
  safeVariantMrp
} from "../lib/variantHelpers.js";

const normalizeSpecifications = (arr) => {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((s) => ({
      key: String(s?.key ?? s?.name ?? "").trim(),
      value: String(s?.value ?? "").trim()
    }))
    .filter((s) => s.key && s.value)
    .slice(0, 40);
};

const router = express.Router();

// Generate JWT token
const generateToken = (id) => {
  return jwt.sign({ id, role: "store" }, process.env.JWT_SECRET, { expiresIn: "30d" });
};

// Store login
router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    const store = await Store.findOne({ email });

    if (!store || !(await store.comparePassword(password))) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    if (!store.isActive) {
      return res.status(403).json({ error: "Store account is inactive" });
    }

    res.json({
      _id: store._id,
      name: store.name,
      email: store.email,
      phone: store.phone,
      token: generateToken(store._id)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Login failed" });
  }
});

// Store forgot password
router.post("/forgot-password", async (req, res) => {
  try {
    const { email } = req.body;
    const store = await Store.findOne({ email });

    if (!store) {
      return res.status(404).json({ error: "Store not found" });
    }

    // Generate reset token
    const resetToken = crypto.randomBytes(32).toString("hex");
    store.resetPasswordToken = crypto
      .createHash("sha256")
      .update(resetToken)
      .digest("hex");
    store.resetPasswordExpires = Date.now() + 3600000; // 1 hour

    await store.save();

    const resetUrl = `${process.env.FRONTEND_URL || "http://localhost:5173"}/business/reset-password?token=${resetToken}`;

    // Send email
    const { sendPasswordResetEmail } = await import("../lib/mailer.js");
    try {
      await sendPasswordResetEmail(store.email, store.name, resetUrl);
    } catch (emailErr) {
      console.error("Email send failed:", emailErr);
    }

    res.json({ message: "Password reset link sent to email" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to process request" });
  }
});

// Store reset password
router.post("/reset-password", async (req, res) => {
  try {
    const { token, password } = req.body;
    const resetPasswordToken = crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");

    const store = await Store.findOne({
      resetPasswordToken,
      resetPasswordExpires: { $gt: Date.now() }
    });

    if (!store) {
      return res.status(400).json({ error: "Invalid or expired token" });
    }

    store.password = password;
    store.resetPasswordToken = undefined;
    store.resetPasswordExpires = undefined;
    await store.save();

    res.json({ message: "Password reset successful" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to reset password" });
  }
});

// Store request (for new stores to join)
router.post("/request", async (req, res) => {
  try {
    const { name, email, phone, businessName, address, message } = req.body;

    const existingRequest = await StoreRequest.findOne({
      $or: [{ email }, { phone }],
      status: "pending"
    });

    if (existingRequest) {
      return res.status(400).json({ error: "You already have a pending request" });
    }

    const storeRequest = await StoreRequest.create({
      name,
      email,
      phone,
      businessName,
      address,
      message
    });

    res.status(201).json({ message: "Request submitted successfully", storeRequest });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to submit request" });
  }
});

// Middleware to protect store routes
const protect = async (req, res, next) => {
  let token;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith("Bearer")
  ) {
    token = req.headers.authorization.split(" ")[1];
  } else if (req.query.token) { // Also accept token from query string (for PDF downloads)
    token = req.query.token;
  }

  if (!token) {
    return res.status(401).json({ error: "Not authorized" });
  }

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const store = await Store.findById(decoded.id).select("-password");

    if (!store) {
      return res.status(401).json({ error: "Store not found" });
    }

    req.store = store;
    next();
  } catch (err) {
    console.error(err);
    res.status(401).json({ error: "Invalid token" });
  }
};

// Middleware to verify seller's password before any deletion
const verifySellerDeletePassword = async (req, res, next) => {
  try {
    const password =
      req.headers["x-action-password"] ||
      req.headers["x-password"] ||
      req.body?.password ||
      req.body?.currentPassword ||
      req.query?.password;

    if (!password) {
      return res.status(400).json({ error: "Seller password is required to authorize deletion" });
    }

    const store = await Store.findById(req.store._id);
    if (!store) {
      return res.status(404).json({ error: "Store account not found" });
    }

    const isMatch = await store.comparePassword(password);
    if (!isMatch) {
      return res.status(401).json({ error: "Incorrect seller password. Deletion cancelled." });
    }

    next();
  } catch (err) {
    console.error("Seller delete password verification error:", err);
    return res.status(500).json({ error: "Password verification failed" });
  }
};

// Verify seller password endpoint
router.post("/verify-password", protect, async (req, res) => {
  try {
    const { password } = req.body || {};
    if (!password) return res.status(400).json({ error: "Password is required", valid: false });
    const store = await Store.findById(req.store._id);
    if (!store) return res.status(404).json({ error: "Store not found", valid: false });
    const isMatch = await store.comparePassword(password);
    if (!isMatch) return res.status(401).json({ error: "Incorrect password", valid: false });
    return res.json({ valid: true, message: "Password verified" });
  } catch (err) {
    console.error("Verify seller password failed:", err);
    return res.status(500).json({ error: "Failed to verify password", valid: false });
  }
});

// Get current store profile
router.get("/profile", protect, async (req, res) => {
  try {
    res.json(req.store);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch profile" });
  }
});

// Send OTP for password change
router.post("/send-otp", protect, async (req, res) => {
  try {
    const store = await Store.findById(req.store._id);
    if (!store) {
      return res.status(404).json({ error: "Store not found" });
    }

    // Generate 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    store.otp = otp;
    store.otpExpires = Date.now() + 10 * 60 * 1000; // 10 minutes
    await store.save();

    // Send OTP via email using centralized mailer
    try {
      const { sendOTP } = await import("../lib/mailer.js");
      await sendOTP(store.email, otp, "PASSWORD_RESET");
    } catch (emailErr) {
      console.error("Failed to send OTP email:", emailErr);
    }

    res.json({ message: "OTP sent successfully" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to send OTP" });
  }
});

// Change password
router.post("/change-password", protect, async (req, res) => {
  try {
    const { oldPassword, newPassword, otp } = req.body;
    if (!newPassword) {
      return res.status(400).json({ error: "New password is required" });
    }

    const store = await Store.findById(req.store._id);
    if (!store) {
      return res.status(404).json({ error: "Store not found" });
    }

    if (otp) {
      // Verify OTP
      if (store.otp !== otp || (store.otpExpires && store.otpExpires < Date.now())) {
        return res.status(401).json({ error: "Invalid or expired OTP" });
      }
      // Clear OTP
      store.otp = undefined;
      store.otpExpires = undefined;
    } else if (oldPassword) {
      // Verify old password
      const isMatch = await store.comparePassword(oldPassword);
      if (!isMatch) {
        return res.status(401).json({ error: "Old password is incorrect" });
      }
    } else {
      return res.status(400).json({ error: "Either old password or OTP is required" });
    }

    // Update password
    store.password = newPassword;
    await store.save();
    res.json({ message: "Password changed successfully" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to change password" });
  }
});

// Update store profile
router.put("/profile", protect, async (req, res) => {
  try {
    const {
      name,
      phone,
      address,
      gstNumber,
      pickupAddress,
      pickupName,
      pickupPhone,
      delhiveryPickupLocation,
      shadowfaxPickupCode,
      shiprocketEmail,
      shiprocketPassword,
      image,
      sellerAvatar,
      currentPassword,
      bankDetails,
      upiId,
      panNumber,
      businessType,
      legalBusinessName,
      contactName,
      cinNumber,
      splitPayoutEnabled
    } = req.body;
    const store = await Store.findById(req.store._id);

    const cleanStr = (val) => String(val || "").trim();

    // 1. Bank Details / UPI / KYC change check
    const isBankChanged = () => {
      if (bankDetails !== undefined) {
        if (
          cleanStr(bankDetails.accountNumber) !== cleanStr(store.bankDetails?.accountNumber) ||
          cleanStr(bankDetails.ifscCode) !== cleanStr(store.bankDetails?.ifscCode) ||
          cleanStr(bankDetails.accountName) !== cleanStr(store.bankDetails?.accountName) ||
          cleanStr(bankDetails.bankName) !== cleanStr(store.bankDetails?.bankName) ||
          (bankDetails.accountType && cleanStr(bankDetails.accountType) !== cleanStr(store.bankDetails?.accountType || "CURRENT"))
        ) {
          return true;
        }
      }
      if (upiId !== undefined && cleanStr(upiId) !== cleanStr(store.upiId)) return true;
      if (panNumber !== undefined && cleanStr(panNumber).toUpperCase() !== cleanStr(store.panNumber).toUpperCase()) return true;
      if (businessType !== undefined && cleanStr(businessType) !== cleanStr(store.businessType)) return true;
      if (legalBusinessName !== undefined && cleanStr(legalBusinessName) !== cleanStr(store.legalBusinessName)) return true;
      if (contactName !== undefined && cleanStr(contactName) !== cleanStr(store.contactName)) return true;
      if (cinNumber !== undefined && cleanStr(cinNumber).toUpperCase() !== cleanStr(store.cinNumber).toUpperCase()) return true;
      return false;
    };

    // 2. Pickup Address change check
    const isAddressDiff = () => {
      if (!pickupAddress) return false;
      const fields = ["line1", "line2", "city", "state", "pincode"];
      for (const f of fields) {
        if (cleanStr(pickupAddress[f]) !== cleanStr(store.pickupAddress?.[f])) {
          return true;
        }
      }
      return false;
    };

    const isPickupChanged =
      isAddressDiff() ||
      (pickupName !== undefined && cleanStr(pickupName) !== cleanStr(store.pickupName)) ||
      (pickupPhone !== undefined && cleanStr(pickupPhone) !== cleanStr(store.pickupPhone)) ||
      (delhiveryPickupLocation !== undefined && cleanStr(delhiveryPickupLocation) !== cleanStr(store.delhiveryPickupLocation));

    const bankRequiresPassword = isBankChanged();
    const pickupRequiresPassword = isPickupChanged;

    if (bankRequiresPassword || pickupRequiresPassword) {
      if (!currentPassword) {
        return res.status(400).json({
          error: bankRequiresPassword && pickupRequiresPassword
            ? "Current password is required to update bank details and pickup location"
            : bankRequiresPassword
            ? "Current password is required to update bank/KYC/UPI details"
            : "Current password is required to update pickup location"
        });
      }
      const isMatch = await store.comparePassword(currentPassword);
      if (!isMatch) {
        return res.status(401).json({ error: "Invalid current password" });
      }
    }

    if (store) {
      store.name = name || store.name;
      store.phone = phone || store.phone;
      store.address = address || store.address;
      store.gstNumber = gstNumber !== undefined ? gstNumber : store.gstNumber;
      store.shiprocketEmail = shiprocketEmail !== undefined ? shiprocketEmail : store.shiprocketEmail;
      store.shiprocketPassword = shiprocketPassword !== undefined ? shiprocketPassword : store.shiprocketPassword;
      store.delhiveryPickupLocation = delhiveryPickupLocation !== undefined ? delhiveryPickupLocation : store.delhiveryPickupLocation;
      if (shadowfaxPickupCode !== undefined) store.shadowfaxPickupCode = shadowfaxPickupCode;

      // Update bank & KYC details once authenticated
      if (bankDetails !== undefined) {
        store.bankDetails = {
          accountName: cleanStr(bankDetails.accountName),
          accountNumber: cleanStr(bankDetails.accountNumber),
          ifscCode: cleanStr(bankDetails.ifscCode).toUpperCase(),
          bankName: cleanStr(bankDetails.bankName),
          accountType: bankDetails.accountType === "SAVINGS" ? "SAVINGS" : "CURRENT"
        };
      }
      if (upiId !== undefined) store.upiId = cleanStr(upiId);
      if (panNumber !== undefined) store.panNumber = cleanStr(panNumber).toUpperCase();
      if (businessType !== undefined) store.businessType = businessType;
      if (legalBusinessName !== undefined) store.legalBusinessName = cleanStr(legalBusinessName);
      if (contactName !== undefined) store.contactName = cleanStr(contactName);
      if (cinNumber !== undefined) store.cinNumber = cleanStr(cinNumber).toUpperCase();
      if (splitPayoutEnabled !== undefined) store.splitPayoutEnabled = Boolean(splitPayoutEnabled);

      // Pickup Location logic: First time vs Update Approval
      let pickupPendingApproval = false;
      if (pickupAddress && isPickupChanged) {
        const isFirstTime = !store.pickupAddress?.line1 && !store.pickupAddress?.pincode;
        if (isFirstTime) {
          store.pickupAddress = pickupAddress;
          if (pickupName) store.pickupName = pickupName;
          if (pickupPhone) store.pickupPhone = pickupPhone;
          store.pickupAddressStatus = "ACTIVE";
          store.pendingPickupAddress = null;
        } else {
          store.pendingPickupAddress = {
            line1: pickupAddress.line1 || "",
            line2: pickupAddress.line2 || "",
            city: pickupAddress.city || "",
            state: pickupAddress.state || "",
            pincode: pickupAddress.pincode || "",
            pickupName: pickupName || store.pickupName,
            pickupPhone: pickupPhone || store.pickupPhone
          };
          store.pickupAddressStatus = "PENDING_APPROVAL";
          store.pickupAddressRequestedAt = new Date();
          pickupPendingApproval = true;
        }
      } else {
        if (pickupName && !store.pickupAddressStatus?.includes("PENDING")) store.pickupName = pickupName;
        if (pickupPhone && !store.pickupAddressStatus?.includes("PENDING")) store.pickupPhone = pickupPhone;
      }

      if (image) {
        if (typeof image === "string") {
          store.image = { url: image };
        } else if (image.url) {
          store.image = image;
        }
      }

      if (sellerAvatar !== undefined) {
        if (sellerAvatar) {
          if (typeof sellerAvatar === "string") {
            store.sellerAvatar = { url: sellerAvatar };
          } else if (sellerAvatar.url) {
            store.sellerAvatar = sellerAvatar;
          }
        } else {
          store.sellerAvatar = null;
        }
      }

      const updatedStore = await store.save();

      // Auto-sync Cashfree Easy Split & Razorpay Route accounts when bank/KYC details are updated
      let gatewaySync = null;
      if (bankRequiresPassword || (gstNumber !== undefined && (store.bankDetails?.accountNumber || store.upiId))) {
        try {
          const [{ syncCashfreeVendor }, { syncRazorpayLinkedAccount }] = await Promise.all([
            import("../services/cashfreeSplit.service.js"),
            import("../services/razorpay.service.js")
          ]);
          const [cfRes, rzpRes] = await Promise.all([
            syncCashfreeVendor(updatedStore),
            syncRazorpayLinkedAccount(updatedStore)
          ]);
          gatewaySync = { cashfree: cfRes, razorpay: rzpRes };
        } catch (syncErr) {
          console.warn("Auto payout gateway sync note:", syncErr.message);
        }
      }

      const fresh = await Store.findById(updatedStore._id).select("-password").lean();
      const respObj = fresh || updatedStore.toObject();
      delete respObj.password;
      respObj.pickupPendingApproval = pickupPendingApproval;
      if (pickupPendingApproval) {
        respObj.pickupMessage = "New pickup location submitted for verification review. Your current pickup location remains active.";
      }
      if (gatewaySync) respObj.gatewaySync = gatewaySync;
      res.json(respObj);
    } else {
      res.status(404).json({ error: "Store not found" });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update profile" });
  }
});

// Seller: Manually sync/verify Easy Split (Cashfree + Razorpay Route) payout account
router.post("/payout-account/sync", protect, async (req, res) => {
  try {
    const store = await Store.findById(req.store._id);
    if (!store) return res.status(404).json({ error: "Store not found" });

    const [{ syncCashfreeVendor }, { syncRazorpayLinkedAccount }] = await Promise.all([
      import("../services/cashfreeSplit.service.js"),
      import("../services/razorpay.service.js")
    ]);

    const [cashfreeRes, razorpayRes] = await Promise.all([
      syncCashfreeVendor(store),
      syncRazorpayLinkedAccount(store)
    ]);

    const updated = await Store.findById(req.store._id).select("-password").lean();
    res.json({
      success: true,
      store: updated,
      cashfree: cashfreeRes,
      razorpay: razorpayRes
    });
  } catch (err) {
    res.status(500).json({ error: err.message || "Failed to sync payout accounts" });
  }
});

// Get store products
router.get("/products", protect, async (req, res) => {
  try {
    const products = await Product.find({ store: req.store._id }).sort({ createdAt: -1 });
    res.json(products);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch products" });
  }
});

// Get single product for store
router.get("/products/:id", protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
    const product = await Product.findOne({ _id: req.params.id, store: req.store._id });
    if (!product) return res.status(404).json({ error: "Product not found" });
    res.json(product);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch product" });
  }
});

// Get store orders (sanitized to show seller base prices & seller revenue only)
router.get("/orders", protect, async (req, res) => {
  try {
    const orders = await Order.find({ 
      store: req.store._id,
      paymentStatus: { $ne: "FAILED" },
      status: { $nin: ["PENDING", "PENDING_PAYMENT"] }
    }).populate("items.product", "price originalStorePrice variants").sort({ createdAt: -1 }).lean();

    const storePercentage = req.store.storePercentage || 0;

    const sanitizedOrders = orders.map(order => {
      let sellerTotal = 0;
      const sanitizedItems = (order.items || []).map(item => {
        let sellerPrice = item.originalStorePrice;
        if (sellerPrice === undefined || sellerPrice === null) {
          const p = item.product;
          if (p) {
            if (item.variantSku && Array.isArray(p.variants)) {
              const v = p.variants.find(v => v.sku === String(item.variantSku));
              sellerPrice = v?.originalStorePrice ?? v?.price ?? p.originalStorePrice ?? p.price;
            } else {
              sellerPrice = p.originalStorePrice ?? p.price;
            }
          }
        }
        if (sellerPrice === undefined || sellerPrice === null) {
          sellerPrice = storePercentage > 0 ? Number((item.price / (1 + storePercentage / 100)).toFixed(2)) : item.price;
        }

        const lineTotal = Number((sellerPrice * item.quantity).toFixed(2));
        sellerTotal += lineTotal;

        return {
          ...item,
          price: sellerPrice,
          lineTotal: lineTotal
        };
      });

      const isCancelled = ["CANCELLED", "RETURNED"].includes(order.status);
      const calculatedRevenue = order.storeRevenue > 0 ? order.storeRevenue : Number(sellerTotal.toFixed(2));
      const finalSellerTotal = isCancelled ? 0 : calculatedRevenue;

      return {
        ...order,
        items: sanitizedItems,
        totalEstimate: finalSellerTotal,
        originalProductTotal: Number(sellerTotal.toFixed(2)),
        productTotal: isCancelled ? 0 : Number(sellerTotal.toFixed(2)),
        shippingCost: 0,
        codCharge: 0,
        couponDiscount: 0,
        storeRevenue: finalSellerTotal,
        sellerEarnings: finalSellerTotal,
        isCancelled: isCancelled,
        adminRevenue: undefined
      };
    });

    res.json(sanitizedOrders);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch orders" });
  }
});

// Sync ALL orders with active courier (Delhivery or Shadowfax) for this seller
router.post("/orders/sync-all", protect, async (req, res) => {
  try {
    const { syncOrderDelhiveryStatus } = await import("../services/delhiveryTrackingSync.js");
    const orders = await Order.find({
      store: req.store._id,
      $or: [
        { "shipping.waybill": { $exists: true, $ne: "" } },
        { delhiveryWaybill: { $exists: true, $ne: "" } },
        { shadowfaxAwb: { $exists: true, $ne: "" } }
      ],
      status: { $nin: ["CANCELLED"] }
    });

    let updatedCount = 0;
    const results = [];

    for (const order of orders) {
      try {
        const syncRes = await syncOrderDelhiveryStatus(order);
        if (syncRes?.hasChanged) {
          updatedCount++;
        }
        results.push(syncRes);
      } catch (e) {
        console.error(`Failed to sync order ${order._id}:`, e.message);
        results.push({ orderId: order._id, error: e.message });
      }
    }

    res.json({
      success: true,
      totalOrders: orders.length,
      updatedCount,
      results
    });
  } catch (err) {
    console.error("Seller bulk Delhivery sync failed:", err);
    res.status(500).json({ error: "bulk_sync_failed", message: err.message });
  }
});

// Update order status (seller)
router.patch("/orders/:id/status", protect, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findOne({ _id: req.params.id, store: req.store._id });
    if (!order) return res.status(404).json({ error: "order_not_found" });

    order.status = req.body.status;
    if (req.body.status === "CANCELLED" && order.stockDeducted) {
      await restoreOrderStock(order, {
        reason: "Store manager updated status to CANCELLED",
        cancelledBy: "store",
        actorId: req.store._id.toString(),
        actorRole: "store"
      });
    }
    if (["DELIVERED", "FULFILLED"].includes(req.body.status)) {
      order.paymentStatus = "PAID";
      try {
        const { createBillFromData } = await import("../lib/billing.js");
        await createBillFromData({
          customerData: { phone: order.customer.phone, name: order.customer.name, email: order.customer.email },
          items: order.items.map(it => ({ product: it.product, variantSku: it.variantSku || undefined, quantity: it.quantity })),
          paymentType: order.paymentMethod,
          existingOrderId: order._id
        });
      } catch (billingErr) {}
      try {
        const { creditSellerWalletForOrder } = await import("./orderRoutes.js");
        await creditSellerWalletForOrder(order._id);
      } catch (err) {}
    }
    await order.save();

    await AuditLog.create({
      actorId: req.store._id,
      actorRole: "store",
      type: "ORDER_STATUS",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Status updated by store to ${req.body.status}`
    });

    // Send customer order status update email for all status transitions
    sendCustomerOrderStatusUpdateEmail(order, req.body.status).catch(err => {
      console.warn("Failed to send status update email from store:", err?.message || err);
    });
    pushOrderStatusUpdated(order, req.body.status).catch(() => {});

    res.json(order);
  } catch (err) {
    res.status(500).json({ error: "status_update_failed" });
  }
});

// Mark order as Packed (seller)
router.patch("/orders/:id/pack", protect, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findOne({ _id: req.params.id, store: req.store._id });
    if (!order) return res.status(404).json({ error: "order_not_found" });

    order.status = "PACKED";
    await order.save();

    await AuditLog.create({
      actorId: req.store._id,
      actorRole: "store",
      type: "ORDER_STATUS",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: "Order marked Packed by store"
    });

    sendCustomerOrderStatusUpdateEmail(order, "PACKED").catch(err => {
      console.warn("Failed to send pack email from store:", err?.message || err);
    });
    pushOrderStatusUpdated(order, "PACKED").catch(() => {});

    res.json(order);
  } catch (err) {
    console.error("Seller mark packed failed:", err);
    res.status(500).json({ error: "pack_failed", message: err.message });
  }
});

// Mark order as Delivered (seller)
router.patch("/orders/:id/deliver", protect, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findOne({ _id: req.params.id, store: req.store._id });
    if (!order) return res.status(404).json({ error: "order_not_found" });

    order.status = "DELIVERED";
    order.paymentStatus = "PAID";
    await order.save();

    try {
      const { createBillFromData } = await import("../lib/billing.js");
      await createBillFromData({
        customerData: { phone: order.customer.phone, name: order.customer.name, email: order.customer.email },
        items: order.items.map(it => ({ product: it.product, variantSku: it.variantSku || undefined, quantity: it.quantity })),
        paymentType: order.paymentMethod,
        existingOrderId: order._id
      });
      try {
        const { creditSellerWalletForOrder } = await import("./orderRoutes.js");
        await creditSellerWalletForOrder(order._id);
      } catch (err) {}
    } catch (err) {}

    await AuditLog.create({
      actorId: req.store._id,
      actorRole: "store",
      type: "ORDER_STATUS",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: "Order marked Delivered by store"
    });

    sendCustomerOrderStatusUpdateEmail(order, "DELIVERED").catch(err => {
      console.warn("Failed to send delivery email from store:", err?.message || err);
    });
    pushOrderStatusUpdated(order, "DELIVERED").catch(() => {});

    res.json(order);
  } catch (err) {
    res.status(500).json({ error: "deliver_failed" });
  }
});

// Cancel Order Request (seller -> requires Admin approval before cancel & 95% refund)
router.post("/orders/:id/cancel", protect, async (req, res) => {
  const { reason } = req.body || {};
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });

  try {
    const order = await Order.findOne({ _id: req.params.id, store: req.store._id });
    if (!order) return res.status(404).json({ error: "order_not_found" });

    if (["CANCELLED", "RETURNED", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "FULFILLED"].includes(order.status)) {
      return res.status(400).json({ error: "cannot_cancel_shipped_order" });
    }

    if (
      order.shipping?.waybill ||
      order.delhiveryWaybill ||
      order.shadowfaxAwb ||
      order.delhiveryOrderId ||
      order.shiprocketOrderId
    ) {
      return res.status(400).json({ error: "cannot_cancel_shipped_order" });
    }

    if (order.cancelRequest?.status === "PENDING") {
      return res.status(400).json({
        error: "cancel_request_already_pending",
        message: "A cancellation request is already under verification review."
      });
    }

    const cleanReason = String(reason || "Cancelled by store").trim();
    const isPaid =
      ["PAID", "PARTIAL_PAID", "PARTIALLY_PAID"].includes(order.paymentStatus) &&
      ["CASHFREE", "RAZORPAY", "COD"].includes(order.paymentMethod);
    const amountPaid = isPaid
      ? (order.paymentMethod === "COD" ? Math.max(0, Number(order.totalEstimate || 0) - Number(order.codDueAmount || 0)) : Math.max(0, Number(order.totalEstimate || 0)))
      : 0;
    const estimatedRefundAmount = amountPaid > 0 ? Math.max(0, Math.round((amountPaid * 0.95) * 100) / 100) : 0;

    order.cancelRequest = {
      status: "PENDING",
      reason: cleanReason,
      requestedBy: "store",
      requestedById: String(req.store._id),
      requestedAt: new Date(),
      reviewedBy: "",
      reviewedAt: null,
      adminNote: "",
      estimatedRefundAmount
    };
    await order.save();

    await AuditLog.create({
      actorId: req.store._id,
      actorRole: "store",
      type: "ORDER_CANCEL_REQUEST",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Store manager requested cancellation (pending review). Reason: ${cleanReason}`
    });

    try {
      notifyAdmin("new_cancel_request", {
        _id: order._id,
        orderNumber: order.orderNumber,
        customer: order.customer,
        totalEstimate: order.totalEstimate,
        estimatedRefundAmount,
        requestedBy: "store",
        reason: cleanReason
      });
    } catch {}
    pushCancelRequested({ order, requestedBy: "store", reason: cleanReason }).catch(() => {});

    res.json({
      success: true,
      pendingApproval: true,
      estimatedRefundAmount,
      message: "Cancellation request submitted for review. Refund (95%) will process once approved.",
      order
    });
  } catch (err) {
    console.error("Seller cancel request failed:", err);
    res.status(500).json({ error: "cancel_failed", message: err.message });
  }
});

// Unified seller shipment creation handler
const handleSellerShipmentCreate = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findOne({ _id: req.params.id, store: req.store._id });
    if (!order) return res.status(404).json({ error: "order_not_found" });
    if (order.cancelRequest?.status === "PENDING") {
      return res.status(400).json({
        error: "cancel_request_pending",
        message: "Cannot create shipment while a cancellation request is under review."
      });
    }

    const { createShipmentForOrder } = await import("../services/shippingOrchestrator.service.js");
    const forcedProvider = req.body?.provider || null;
    const result = await createShipmentForOrder(order, {
      forcedProvider,
      actorRole: "store",
      actorId: req.store._id
    });

    return res.json({
      success: true,
      provider: result.provider,
      waybill: result.waybill,
      trackingUrl: result.trackingUrl,
      status: result.order?.status || order.status,
      message: result.alreadyExists ? "Shipment already exists for this order." : `Shipment created via ${result.provider}.`
    });
  } catch (err) {
    console.error("Seller shipment create failed:", err.message || err);
    res.status(502).json({ error: "shipment_creation_failed", message: err.message || "Failed to create shipment" });
  }
};

router.post("/orders/:id/shipment/create", protect, handleSellerShipmentCreate);
router.post("/orders/:id/delhivery/create", protect, handleSellerShipmentCreate);

// Unified live tracking sync for seller order (strictly queries order's own courier provider)
const handleSellerShipmentSync = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findOne({ _id: req.params.id, store: req.store._id });
    if (!order) return res.status(404).json({ error: "order_not_found" });

    const { syncOrderCourierStatus } = await import("../services/delhiveryTrackingSync.js");
    const syncRes = await syncOrderCourierStatus(order);
    res.json(syncRes);
  } catch (err) {
    console.error("Seller shipment sync failed:", err);
    res.status(500).json({ error: "sync_failed", message: err.message });
  }
};

router.post("/orders/:id/shipment/sync", protect, handleSellerShipmentSync);
router.post("/orders/:id/delhivery/sync", protect, handleSellerShipmentSync);

// Unified shipping label download (prints Delhivery or Shadowfax PDF label based on order provider)
const handleSellerShipmentLabel = async (req, res) => {
  const waybill = req.params.waybill;
  try {
    const order = await Order.findOne({ _id: req.params.id, store: req.store._id });
    if (!order) return res.status(404).json({ error: "order_not_found" });

    const { generateOrderLabelBuffer } = await import("../services/shippingOrchestrator.service.js");
    const pdfBuffer = await generateOrderLabelBuffer(order, waybill);
    const providerTag = String(order.shipping?.provider || "courier").toLowerCase();

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename=${providerTag}_${waybill}.pdf`);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error("Seller label generation failed:", err.message);
    res.status(500).json({ error: "label_generation_failed", message: err.message });
  }
};

router.get("/orders/:id/shipment/label/:waybill", protect, handleSellerShipmentLabel);
router.get("/orders/:id/delhivery/label/:waybill", protect, handleSellerShipmentLabel);

// Get dashboard stats
router.get("/dashboard", protect, async (req, res) => {
  try {
    const storeId = req.store._id;
    const totalProducts = await Product.countDocuments({ store: storeId });
    const activeProducts = await Product.countDocuments({ store: storeId, isActive: true });
    const outOfStock = await Product.countDocuments({ store: storeId, stock: 0 });

    // Get recent orders (sanitized for store)
    const rawRecentOrders = await Order.find({ store: storeId, status: { $nin: ["PENDING", "PENDING_PAYMENT"] } }).sort({ createdAt: -1 }).limit(10).lean();
    const recentOrders = rawRecentOrders.map(o => {
      const isCancelled = ["CANCELLED", "RETURNED"].includes(o.status);
      const rev = o.storeRevenue > 0 ? o.storeRevenue : o.totalEstimate;
      return {
        ...o,
        totalEstimate: isCancelled ? 0 : rev,
        storeRevenue: isCancelled ? 0 : rev,
        sellerEarnings: isCancelled ? 0 : rev
      };
    });

    // Calculate total revenue (EXCLUDE CANCELLED, RETURNED, FAILED)
    const totalRevenue = await Order.aggregate([
      { $match: { store: storeId, status: { $nin: ["CANCELLED", "RETURNED", "FAILED", "PENDING_PAYMENT"] } } },
      { $group: { _id: null, total: { $sum: "$storeRevenue" } } }
    ]);

    // Calculate pending and received revenue
    const revenueBreakdown = await Order.aggregate([
      { $match: { store: storeId, status: { $nin: ["CANCELLED", "RETURNED", "FAILED"] } } },
      { $group: { 
        _id: null, 
        pending: { 
          $sum: { $cond: [ { $in: [ "$status", ["NEW", "CONFIRMED", "PROCESSING", "PACKED", "SHIPPED", "OUT_FOR_DELIVERY"] ] }, "$storeRevenue", 0 ] }
        },
        received: { 
          $sum: { $cond: [ { $in: [ "$status", ["DELIVERED", "FULFILLED"] ] }, "$storeRevenue", 0 ] }
        },
        totalRevenue: { $sum: "$storeRevenue" }
      } }
    ]);

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    // Monthly revenue breakdown (EXCLUDE CANCELLED, RETURNED, FAILED)
    const monthlyRevenue = await Order.aggregate([
      { $match: { store: storeId, status: { $nin: ["CANCELLED", "RETURNED", "FAILED"] }, createdAt: { $gte: startOfMonth } } },
      { $group: { _id: null, total: { $sum: "$storeRevenue" }, count: { $sum: 1 } } }
    ]);

    // Top products for this store
    const topProducts = await Order.aggregate([
      { $match: { store: storeId, status: { $nin: ["CANCELLED", "PENDING_PAYMENT"] } } },
      { $unwind: "$items" },
      { $group: { _id: "$items.product", name: { $first: "$items.name" }, revenue: { $sum: "$items.lineTotal" }, quantity: { $sum: "$items.quantity" } } },
      { $sort: { revenue: -1 } },
      { $limit: 5 }
    ]);

    // Order status breakdown
    const orderStatusBreakdown = await Order.aggregate([
      { $match: { store: storeId } },
      { $group: { _id: "$status", count: { $sum: 1 } } }
    ]);

    // Format the status breakdown into an object
    const statusCount = {};
    orderStatusBreakdown.forEach(item => statusCount[item._id] = item.count);

    res.json({
      totalProducts,
      activeProducts,
      outOfStock,
      totalRevenue: totalRevenue[0]?.total || 0,
      pendingRevenue: revenueBreakdown[0]?.pending || 0,
      receivedRevenue: revenueBreakdown[0]?.received || 0,
      thisMonthRevenue: monthlyRevenue[0]?.total || 0,
      thisMonthOrders: monthlyRevenue[0]?.count || 0,
      recentOrders,
      topProducts,
      orderStatus: statusCount
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch dashboard data" });
  }
});

// Store products CRUD
router.post("/products", protect, async (req, res) => {
  try {
    const { name, price, categoryId, subCategoryId, images, stock, weight, length, width, height, gst, description, highlights, specifications, bulkDiscountQuantity, bulkDiscountPriceReduction, mrp, bulkTiers, variants, brandId, minOrderQty, section, hsnCode, sku, packSize, variantDisplayType } = req.body || {};
    if (!name || price == null || stock == null || !categoryId) return res.status(400).json({ error: "missing_fields" });
    
    if (brandId && !mongoose.isValidObjectId(brandId)) return res.status(400).json({ error: "invalid_brand" });
    if (!mongoose.isValidObjectId(categoryId)) return res.status(400).json({ error: "invalid_category" });
    if (subCategoryId && !mongoose.isValidObjectId(subCategoryId)) return res.status(400).json({ error: "invalid_subcategory" });

    const storePercentage = req.store.storePercentage || 0;
    
    // Validate main product price and MRP gap
    if (mrp !== undefined && mrp !== null && Number(mrp) > 0) {
      const requiredGap = Number(price) * (storePercentage / 100);
      if (Number(mrp) - Number(price) < requiredGap - 0.01) { // Small epsilon for floating point errors
        return res.status(400).json({
          error: "mrp_insufficient_gap",
          message: `MRP must be at least ${storePercentage}% higher than price. Current gap is ₹${(Number(mrp) - Number(price)).toFixed(2)}, required gap is ₹${requiredGap.toFixed(2)}`
        });
      }
    }

    // Validate variants price and MRP gaps
    if (Array.isArray(variants) && variants.length > 0) {
      for (const v of variants) {
        if (v.mrp !== undefined && v.mrp !== null && Number(v.mrp) > 0) {
          const variantPrice = Number(v?.price ?? price);
          const requiredGap = variantPrice * (storePercentage / 100);
          if (Number(v.mrp) - variantPrice < requiredGap - 0.01) {
            return res.status(400).json({
              error: "variant_mrp_insufficient_gap",
              message: `Variant MRP must be at least ${storePercentage}% higher than variant price.`
            });
          }
        }
      }
    }

    const imgArr = Array.isArray(images)
      ? images.map((i) => (typeof i === "string" ? { url: i } : i)).filter((i) => i && i.url)
      : [];

    const doc = await Product.create({
      name: String(name).trim(),
      description: description || "",
      price: Number(price),
      originalStorePrice: Number(price),
      sku: sku ? String(sku).trim() : undefined,
      hsnCode: hsnCode ? String(hsnCode).trim() : "",
      brand: brandId || null,
      category: categoryId,
      subCategory: subCategoryId || undefined,
      images: imgArr,
      stock: Number(stock),
      weight: Number(weight || 0),
      length: Number(length || 0),
      width: Number(width || 0),
      height: Number(height || 0),
      gst: gst == null ? 0 : Number(gst),
      mrp: mrp == null || mrp === "" ? undefined : Number(mrp),
      priceTrend: 0, 
      store: req.store._id,
      section: section ? String(section).trim() : "",
      minOrderQty: Number(minOrderQty || 0),
      packSize: Number(packSize || 1),
      variantDisplayType: variantDisplayType === "matrix" ? "matrix" : "selector",
      highlights: Array.isArray(highlights) ? highlights.map(h => String(h || '').trim()).filter(Boolean).slice(0, 12) : [],
      specifications: normalizeSpecifications(specifications),
      bulkDiscountQuantity: Number(bulkDiscountQuantity || 0),
      bulkDiscountPriceReduction: Number(bulkDiscountPriceReduction || 0),
      bulkTiers: Array.isArray(bulkTiers)
        ? bulkTiers
            .map(t => ({ quantity: Number(t?.quantity), priceReduction: Number(t?.priceReduction) }))
            .filter(t => Number.isFinite(t.quantity) && t.quantity > 0 && Number.isFinite(t.priceReduction) && t.priceReduction >= 0)
            .sort((a,b) => a.quantity - b.quantity)
        : [],
      attributes: Array.isArray(req.body.attributes) ? req.body.attributes.map(a => String(a || '').trim()).filter(Boolean) : [],
      variants: Array.isArray(variants) ? variants.map(v => {
        const variantAttrs = {};
        if (v.attributes && typeof v.attributes === 'object') {
          Object.entries(v.attributes).forEach(([key, val]) => {
            variantAttrs[key.toLowerCase()] = String(val || '').trim();
          });
        }
        return {
          _id: v._id || new mongoose.Types.ObjectId(),
          attributes: variantAttrs,
          price: Number(v?.price ?? price),
          originalStorePrice: Number(v?.price ?? price),
          mrp: v?.mrp == null ? undefined : Number(v?.mrp),
          stock: Number(v?.stock ?? 0),
          sku: v?.sku ? String(v.sku).trim() : "",
          weight: Number(v?.weight ?? weight ?? 0),
          length: Number(v?.length ?? length ?? 0),
          width: Number(v?.width ?? width ?? 0),
          height: Number(v?.height ?? height ?? 0),
          isActive: v?.isActive != null ? !!v.isActive : true,
          images: Array.isArray(v?.images) ? v.images.map(i => (typeof i === "string" ? { url: i } : i)).filter(i => i && i.url) : []
        };
      }) : [],
      isVerified: false,
      approvalStatus: "PENDING",
      rejectionReason: "",
      reviewedAt: null,
      reviewedBy: ""
    });

    try {
      if ((doc.variants || []).length > 0) {
        const sum = (doc.variants || []).filter(v => v.isActive !== false).reduce((s, v) => s + Number(v.stock || 0), 0);
        if (Number.isFinite(sum)) {
          doc.stock = sum;
          await doc.save();
        }
      }
    } catch {}

    try {
      notifyAdmin("new_listing_review", {
        productId: doc._id,
        name: doc.name,
        storeId: req.store._id,
        storeName: req.store.name
      });
    } catch {}

    sendPushToAdmins({
      title: "New Seller Listing Pending Review",
      body: `${req.store.name} submitted "${doc.name}" for catalog approval.`,
      eventType: "ADMIN_LISTING_REVIEW",
      route: "/admin/products",
      data: { productId: String(doc._id) }
    }).catch(() => {});

    await bumpCacheVersion("products:grouped");
    await bumpCacheVersion("products:list");
    res.status(201).json(doc);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create product" });
  }
});

router.put("/products/:id", protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
    
    const beforeDoc = await Product.findById(req.params.id);
    if (!beforeDoc) return res.status(404).json({ error: "not_found" });
    if (beforeDoc.store?.toString() !== req.store._id.toString()) {
      return res.status(403).json({ error: "forbidden" });
    }

    const allowed = ["name", "description", "highlights", "specifications", "price", "categoryId", "subCategoryId", "images", "stock", "weight", "length", "width", "height", "gst", "mrp", "isActive", "bulkDiscountQuantity", "bulkDiscountPriceReduction", "bulkTiers", "variants", "brandId", "minOrderQty", "section", "hsnCode", "sku", "packSize", "attributes", "variantDisplayType"];
    const payload = {};
    for (const k of allowed) if (k in req.body) payload[k] = req.body[k];
    if (payload.packSize !== undefined) payload.packSize = Number(payload.packSize || 1);

    if (payload.brandId) {
      if (!mongoose.isValidObjectId(payload.brandId)) return res.status(400).json({ error: "invalid_brand" });
      payload.brand = payload.brandId;
      delete payload.brandId;
    }
    if (payload.categoryId) {
      if (!mongoose.isValidObjectId(payload.categoryId)) return res.status(400).json({ error: "invalid_category" });
      payload.category = payload.categoryId;
      delete payload.categoryId;
    }
    if (payload.subCategoryId !== undefined) {
      if (payload.subCategoryId === null || payload.subCategoryId === "") {
        payload.subCategory = null;
      } else {
        if (!mongoose.isValidObjectId(payload.subCategoryId)) return res.status(400).json({ error: "invalid_subcategory" });
        payload.subCategory = payload.subCategoryId;
      }
      delete payload.subCategoryId;
    }
    if (Array.isArray(payload.images)) payload.images = payload.images.map((i) => (typeof i === "string" ? { url: i } : i)).filter((i) => i && i.url);
    if (Array.isArray(payload.highlights)) {
      payload.highlights = payload.highlights.map(h => String(h || '').trim()).filter(Boolean).slice(0, 12);
    }
    if (Array.isArray(payload.specifications)) {
      payload.specifications = normalizeSpecifications(payload.specifications);
    }
    if (Array.isArray(payload.bulkTiers)) {
      payload.bulkTiers = payload.bulkTiers
        .map(t => ({ quantity: Number(t?.quantity), priceReduction: Number(t?.priceReduction) }))
        .filter(t => Number.isFinite(t.quantity) && t.quantity > 0 && Number.isFinite(t.priceReduction) && t.priceReduction >= 0)
        .sort((a,b) => a.quantity - b.quantity);
    }
    if (Array.isArray(payload.attributes)) {
      payload.attributes = payload.attributes.map(a => String(a || '').trim()).filter(Boolean);
    }

    if (payload.price !== undefined) {
      payload.originalStorePrice = Number(payload.price);
    }

    if (Array.isArray(payload.variants) && payload.variants.length > 0) {
      payload.variants = payload.variants.map(v => {
        const variantAttrs = {};
        if (v.attributes && typeof v.attributes === 'object') {
          Object.entries(v.attributes).forEach(([key, val]) => {
            variantAttrs[key.toLowerCase()] = String(val || '').trim();
          });
        }
        let existingStock = 0;
        if (v._id && beforeDoc && beforeDoc.variants) {
          const existing = beforeDoc.variants.find(ex => ex._id.toString() === v._id.toString());
          if (existing) existingStock = existing.stock || 0;
        }
        return {
          _id: v._id || new mongoose.Types.ObjectId(),
          attributes: variantAttrs,
          price: Number(v?.price ?? 0),
          originalStorePrice: Number(v?.price ?? 0),
          mrp: v?.mrp == null ? undefined : Number(v?.mrp),
          stock: v.stock != null ? Number(v.stock) : existingStock,
          sku: v?.sku ? String(v.sku).trim() : "",
          weight: Number(v?.weight ?? 0),
          length: Number(v?.length ?? 0),
          width: Number(v?.width ?? 0),
          height: Number(v?.height ?? 0),
          isActive: v?.isActive != null ? !!v.isActive : true,
          images: Array.isArray(v?.images) ? v.images.map(i => (typeof i === "string" ? { url: i } : i)).filter(i => i && i.url) : []
        };
      });
      const sum = payload.variants.filter(v => v.isActive !== false).reduce((s, v) => s + Number(v.stock || 0), 0);
      payload.stock = Number.isFinite(sum) ? sum : 0;
    } else if (Array.isArray(payload.variants) && payload.variants.length === 0) {
      delete payload.variants;
    } else {
      if (!("stock" in req.body) && beforeDoc) {
        payload.stock = beforeDoc.stock;
      }
    }

    const storePercentage = req.store.storePercentage || 0;
    
    // Validate main product price and MRP gap
    const currentPrice = payload.price !== undefined ? Number(payload.price) : Number(beforeDoc.price);
    const currentMrp = payload.mrp !== undefined 
      ? (payload.mrp == null || payload.mrp === "" ? undefined : Number(payload.mrp)) 
      : (beforeDoc.mrp ? Number(beforeDoc.mrp) : undefined);
    if (currentMrp !== undefined && currentMrp > 0) {
      const requiredGap = currentPrice * (storePercentage / 100);
      if (currentMrp - currentPrice < requiredGap - 0.01) {
        return res.status(400).json({
          error: "mrp_insufficient_gap",
          message: `MRP must be at least ${storePercentage}% higher than price.`
        });
      }
    }

    // Validate variants price and MRP gaps
    if (Array.isArray(payload.variants) && payload.variants.length > 0) {
      for (const v of payload.variants) {
        const variantPrice = Number(v.price ?? 0);
        const variantMrp = v.mrp !== undefined && v.mrp !== null ? Number(v.mrp) : undefined;
        if (variantMrp !== undefined && variantMrp > 0) {
          const requiredGap = variantPrice * (storePercentage / 100);
          if (variantMrp - variantPrice < requiredGap - 0.01) {
            return res.status(400).json({
              error: "variant_mrp_insufficient_gap",
              message: `Variant MRP must be at least ${storePercentage}% higher than variant price.`
            });
          }
        }
      }
    }

    if (payload.price != null && beforeDoc) {
      const newPrice = Number(payload.price);
      const oldPrice = Number(beforeDoc.price);
      const mrp = currentMrp !== undefined ? currentMrp : (beforeDoc.mrp ? Number(beforeDoc.mrp) : newPrice);
      if (newPrice > mrp) {
        return res.status(400).json({ error: "price_cannot_exceed_mrp" });
      }
      payload.priceTrend = newPrice > oldPrice ? 1 : 0;
    }

    if (beforeDoc.approvalStatus === "REJECTED") {
      payload.approvalStatus = "PENDING";
      payload.isVerified = false;
      payload.rejectionReason = "";
      payload.reviewedAt = null;
      payload.reviewedBy = "";
    } else if (beforeDoc.approvalStatus === "PENDING" || beforeDoc.isVerified === false) {
      payload.approvalStatus = "PENDING";
      payload.isVerified = false;
    }

    const updated = await Product.findByIdAndUpdate(req.params.id, payload, { new: true });
    
    try {
      const changes = {};
      if (beforeDoc) {
        if (payload.price != null && Number(beforeDoc.price) !== Number(payload.price)) changes.price = { before: beforeDoc.price, after: payload.price };
        if (payload.gst != null && Number(beforeDoc.gst) !== Number(payload.gst)) changes.gst = { before: beforeDoc.gst, after: payload.gst };
        if (payload.minOrderQty != null && Number(beforeDoc.minOrderQty) !== Number(payload.minOrderQty)) changes.minOrderQty = { before: beforeDoc.minOrderQty, after: payload.minOrderQty };
        if (Array.isArray(payload.bulkTiers)) changes.bulkTiers = { before: beforeDoc.bulkTiers, after: payload.bulkTiers };
      }
      if (Object.keys(changes).length) {
        await AuditLog.create({
          actorId: req.store?._id || "",
          actorRole: "store",
          type: "PRODUCT_UPDATE",
          entityType: "PRODUCT",
          entityId: updated._id.toString(),
          before: changes,
          after: null,
          note: "Product updated by store"
        });
      }
    } catch {}

    await bumpCacheVersion("products:grouped");
    await bumpCacheVersion("products:list");
    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update product" });
  }
});

// Dedicated endpoint to update product attributes/options
router.put("/products/:id/attributes", protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
    const product = await Product.findOne({ _id: req.params.id, store: req.store._id });
    if (!product) return res.status(404).json({ error: "not_found" });

    const { attributes } = req.body || {};
    if (!Array.isArray(attributes)) return res.status(400).json({ error: "attributes_must_be_array" });

    product.attributes = attributes.map(a => String(a || '').trim()).filter(Boolean);
    product.markModified("attributes");
    await product.save();

    await bumpCacheVersion("products:grouped");
    await bumpCacheVersion("products:list");
    res.json(product);
  } catch (err) {
    console.error("Failed to update attributes:", err);
    res.status(500).json({ error: "Failed to update attributes" });
  }
});

router.delete("/products/:id", protect, verifySellerDeletePassword, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
    
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: "not_found" });
    if (product.store?.toString() !== req.store._id.toString()) {
      return res.status(403).json({ error: "forbidden" });
    }

    product.isActive = false;
    await product.save();
    
    await bumpCacheVersion("products:grouped");
    await bumpCacheVersion("products:list");
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete product" });
  }
});

router.patch("/products/:id/stock", protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
    const qty = Number(req.body?.quantity);
    if (!Number.isInteger(qty) || qty === 0) return res.status(400).json({ error: "invalid_quantity" });
    
    const doc = await Product.findById(req.params.id);
    if (!doc || !doc.isActive) return res.status(404).json({ error: "not_found" });
    if (doc.store?.toString() !== req.store._id.toString()) return res.status(403).json({ error: "forbidden" });

    if (doc.stock + qty < 0) return res.status(400).json({ error: "insufficient_stock" });
    const before = doc.stock;
    doc.stock += qty;
    await doc.save();
    
    await StockTxn.create({ 
      product: doc._id, 
      type: "ADJUST", 
      quantity: qty, 
      before, 
      after: doc.stock, 
      refType: "MANUAL", 
      note: req.body?.note || `Manual Adjustment (${qty > 0 ? '+' : ''}${qty})`
    });
    
    await bumpCacheVersion("products:grouped");
    await bumpCacheVersion("products:list");
    res.json({ id: doc._id.toString(), stock: doc.stock });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to adjust stock" });
  }
});

// Store variants CRUD
router.post("/products/:id/variants", protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
    const p = await Product.findById(req.params.id);
    if (!p || p.isActive === false) return res.status(404).json({ error: "not_found" });
    if (p.store?.toString() !== req.store._id.toString()) return res.status(403).json({ error: "forbidden" });
    
    const v = req.body || {};
    const attrs = sanitizeVariantAttrs(v?.attributes);
    if (attrs.size === 0) {
      return res.status(400).json({ error: "attributes_required", message: "Please provide at least one valid variant attribute." });
    }
    if (hasDuplicateVariantAttrs(p.variants, attrs)) {
      return res.status(400).json({ error: "duplicate_variant", message: "A variant with these exact attributes already exists." });
    }

    const { sku, conflict } = await resolveVariantSku({
      Product,
      sku: v?.sku,
      productId: p._id,
      autoResolve: Boolean(v?.autoResolveSku)
    });
    if (conflict) {
      return res.status(400).json({ error: "sku_exists", message: `SKU "${sku}" already exists on another active product.` });
    }

    const resolvedPrice = safeVariantNumber(v?.price, safeVariantNumber(p.originalStorePrice ?? p.price, 0));
    const resolvedMrp = safeVariantMrp(v?.mrp);

    const newVar = {
      _id: new mongoose.Types.ObjectId(),
      attributes: attrs,
      price: resolvedPrice,
      originalStorePrice: resolvedPrice,
      mrp: resolvedMrp,
      stock: safeVariantNumber(v?.stock, 0),
      sku,
      weight: safeVariantNumber(v?.weight, safeVariantNumber(p.weight, 0)),
      length: safeVariantNumber(v?.length, safeVariantNumber(p.length, 0)),
      width: safeVariantNumber(v?.width, safeVariantNumber(p.width, 0)),
      height: safeVariantNumber(v?.height, safeVariantNumber(p.height, 0)),
      isActive: v?.isActive != null ? !!v.isActive : true,
      images: Array.isArray(v?.images) ? v.images.map(i => (typeof i === "string" ? { url: i } : i)).filter(i => i && i.url) : []
    };
    
    p.variants.push(newVar);
    p.markModified("variants");
    await p.save();
    
    try {
      const sum = (p.variants || []).filter(v => v.isActive !== false).reduce((s, v) => s + Number(v.stock || 0), 0);
      p.stock = Number.isFinite(sum) ? sum : 0;
      await p.save();
    } catch {}
    
    await bumpCacheVersion("products:grouped");
    await bumpCacheVersion("products:list");
    res.status(201).json(newVar);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to add variant" });
  }
});

router.put("/products/:id/variants/:vid", protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
    const p = await Product.findById(req.params.id);
    if (!p || p.isActive === false) return res.status(404).json({ error: "not_found" });
    if (p.store?.toString() !== req.store._id.toString()) return res.status(403).json({ error: "forbidden" });
    
    const idx = (p.variants || []).findIndex(v => v._id.toString() === req.params.vid);
    if (idx === -1) return res.status(404).json({ error: "variant_not_found" });
    const v = p.variants[idx];
    const payload = req.body || {};
    
    if (payload.sku !== undefined) {
      const { sku, conflict } = await resolveVariantSku({
        Product,
        sku: payload.sku,
        productId: p._id,
        excludeVid: req.params.vid,
        autoResolve: Boolean(payload.autoResolveSku)
      });
      if (conflict) return res.status(400).json({ error: "sku_exists", message: `SKU "${sku}" already exists on another active product.` });
      v.sku = sku || "";
    }
    if (payload.attributes) {
      const attrs = sanitizeVariantAttrs(payload.attributes);
      if (attrs.size === 0) return res.status(400).json({ error: "attributes_required" });
      if (hasDuplicateVariantAttrs(p.variants, attrs, req.params.vid)) {
        return res.status(400).json({ error: "duplicate_variant" });
      }
      v.attributes = attrs;
    }
    if (payload.weight != null) v.weight = Number(payload.weight);
    if (payload.length != null) v.length = Number(payload.length);
    if (payload.width != null) v.width = Number(payload.width);
    if (payload.height != null) v.height = Number(payload.height);
    if (payload.price != null) {
      v.price = Number(payload.price);
      v.originalStorePrice = Number(payload.price);
    }
    if (payload.mrp !== undefined) {
      v.mrp = payload.mrp == null || payload.mrp === "" ? undefined : Number(payload.mrp);
    }
    if (payload.stock != null) {
      const qty = Number(payload.stock);
      const before = v.stock;
      v.stock = qty;
      p.stock = (p.variants || []).filter(vx => vx.isActive !== false).reduce((s, vx) => s + (vx.stock || 0), 0);
      await p.save();
      await StockTxn.create({ product: p._id, type: "ADJUST", quantity: qty, before, after: qty, variantSku: v.sku });
    }
    if (payload.isActive != null) {
      v.isActive = !!payload.isActive;
      p.stock = (p.variants || []).filter(vx => vx.isActive !== false).reduce((s, vx) => s + (vx.stock || 0), 0);
    }
    if (Array.isArray(payload.images)) v.images = payload.images.map(i => (typeof i === "string" ? { url: i } : i)).filter(i => i && i.url);
    p.markModified("variants");
    await p.save();
    
    try {
      const sum = (p.variants || []).filter(x => x.isActive !== false).reduce((s, x) => s + Number(x.stock || 0), 0);
      p.stock = Number.isFinite(sum) ? sum : 0;
      await p.save();
    } catch {}
    
    await bumpCacheVersion("products:grouped");
    await bumpCacheVersion("products:list");
    res.json(v);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update variant" });
  }
});

router.delete("/products/:id/variants/:vid", protect, verifySellerDeletePassword, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
    const p = await Product.findById(req.params.id);
    if (!p || !p.isActive) return res.status(404).json({ error: "not_found" });
    if (p.store?.toString() !== req.store._id.toString()) return res.status(403).json({ error: "forbidden" });
    
    const initialCount = p.variants?.length || 0;
    p.variants = (p.variants || []).filter(v => v._id.toString() !== req.params.vid);
    
    if (p.variants.length === initialCount) return res.status(404).json({ error: "variant_not_found" });
    
    p.markModified("variants");
    await p.save();
    
    try {
      const sum = (p.variants || []).filter(x => x.isActive !== false).reduce((s, x) => s + Number(x.stock || 0), 0);
      p.stock = Number.isFinite(sum) ? sum : 0;
      await p.save();
    } catch {}
    
    await bumpCacheVersion("products:grouped");
    await bumpCacheVersion("products:list");
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to delete variant" });
  }
});

router.patch("/products/:id/variants/:vid/stock", protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
    const qty = Number(req.body?.quantity);
    if (!Number.isInteger(qty) || qty === 0) return res.status(400).json({ error: "invalid_quantity" });
    const p = await Product.findById(req.params.id);
    if (!p || !p.isActive) return res.status(404).json({ error: "not_found" });
    if (p.store?.toString() !== req.store._id.toString()) return res.status(403).json({ error: "forbidden" });
    
    const idx = (p.variants || []).findIndex(v => v._id.toString() === req.params.vid);
    if (idx === -1) return res.status(404).json({ error: "variant_not_found" });
    const v = p.variants[idx];
    if ((v.stock || 0) + qty < 0) return res.status(400).json({ error: "insufficient_stock" });
    const before = v.stock || 0;
    v.stock = before + qty;
    p.markModified("variants");
    await p.save();
    try {
      const sum = (p.variants || []).filter(x => x.isActive !== false).reduce((s, x) => s + Number(x.stock || 0), 0);
      p.stock = Number.isFinite(sum) ? sum : 0;
      await p.save();
    } catch {}
    await StockTxn.create({ product: p._id, type: "ADJUST", quantity: qty, before, after: v.stock, refType: "MANUAL", note: req.body?.note || `Manual Adjustment (${qty > 0 ? '+' : ''}${qty})`, variantSku: v.sku });
    
    await bumpCacheVersion("products:grouped");
    await bumpCacheVersion("products:list");
    res.json({ id: v._id.toString(), stock: v.stock });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to adjust variant stock" });
  }
});

router.get("/products/:id/stock-history", protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
    const p = await Product.findById(req.params.id);
    if (!p) return res.status(404).json({ error: "not_found" });
    if (p.store?.toString() !== req.store._id.toString()) return res.status(403).json({ error: "forbidden" });
    
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const items = await StockTxn.find({ product: req.params.id }).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit);
    res.json({ page, limit, count: items.length, items });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch stock history" });
  }
});

// Store categories/brands creation helper
router.post("/categories", protect, async (req, res) => {
  try {
    const { name, slug, brandId, image, description, attributes } = req.body || {};
    if (!name || !slug) return res.status(400).json({ error: "missing_fields" });
    
    if (brandId && !mongoose.isValidObjectId(brandId)) return res.status(400).json({ error: "invalid_brand" });
    
    const filter = { $or: [{ name: name.toLowerCase() }, { slug: slug.toLowerCase() }] };
    if (brandId) filter.brand = brandId;
    else filter.brand = null;

    const exists = await Category.findOne(filter);
    if (exists) return res.status(409).json({ error: "duplicate_category" });
    
    const payload = {
      name: name.toLowerCase(),
      slug: slug.toLowerCase(),
      brand: brandId || null,
      image: image || "",
      description: description || "",
      attributes: Array.isArray(attributes) ? attributes.map(a => a.toLowerCase().trim()) : []
    };
    const doc = await Category.create(payload);
    await delCache("categories:all");
    await bumpCacheVersion("products:grouped");
    await bumpCacheVersion("products:list");
    res.status(201).json(doc);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create category" });
  }
});

router.post("/subcategories", protect, async (req, res) => {
  try {
    const { name, slug, categoryId } = req.body || {};
    if (!name || !slug || !categoryId) return res.status(400).json({ error: "missing_fields" });
    if (!mongoose.isValidObjectId(categoryId)) return res.status(400).json({ error: "invalid_category" });
    
    const exists = await SubCategory.findOne({ $or: [{ name }, { slug }], category: categoryId });
    if (exists) return res.status(409).json({ error: "duplicate_subcategory" });
    
    const doc = await SubCategory.create({ name, slug, category: categoryId });
    res.status(201).json(doc);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create subcategory" });
  }
});

router.post("/brands", protect, async (req, res) => {
  try {
    const { name, slug, logo } = req.body || {};
    if (!name || !slug) return res.status(400).json({ error: "missing_fields" });
    
    const exists = await Brand.findOne({ $or: [{ name }, { slug }] });
    if (exists) return res.status(409).json({ error: "duplicate_brand" });
    
    const doc = await Brand.create({ name, slug, logo });
    await delCache("brands:all");
    await bumpCacheVersion("products:grouped");
    await bumpCacheVersion("products:list");
    res.status(201).json(doc);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to create brand" });
  }
});

router.get("/wallet", protect, async (req, res) => {
  try {
    const store = await Store.findById(req.store._id, "walletPending walletPaid");
    if (!store) return res.status(404).json({ error: "store_not_found" });

    const SellerTransaction = (await import("../models/SellerTransaction.js")).default;
    const transactions = await SellerTransaction.find({ store: req.store._id })
      .populate("order", "_id totalEstimate storeRevenue status customer orderNumber")
      .sort({ createdAt: -1 })
      .lean();

    // Sanitize transactions so seller NEVER sees customer markup price or earnings on cancelled orders
    const sanitizedTransactions = transactions.map(t => {
      let isCancelled = false;
      let sellerPrice = t.amount;
      if (t.order) {
        isCancelled = ["CANCELLED", "RETURNED", "FAILED"].includes(t.order.status);
        sellerPrice = t.order.storeRevenue > 0 ? t.order.storeRevenue : (isCancelled ? 0 : t.amount);
      }
      return {
        ...t,
        amount: isCancelled && t.type === 'EARNING' ? 0 : t.amount,
        isCancelled,
        order: t.order ? {
          _id: t.order._id,
          orderNumber: t.order.orderNumber,
          status: t.order.status,
          totalEstimate: isCancelled ? 0 : sellerPrice,
          storeRevenue: isCancelled ? 0 : sellerPrice
        } : null
      };
    });

    res.json({
      walletPending: Math.max(0, store.walletPending || 0),
      walletPaid: store.walletPaid || 0,
      transactions: sanitizedTransactions
    });
  } catch (err) {
    console.error("Seller wallet fetch failed:", err);
    res.status(500).json({ error: "wallet_fetch_failed", message: err.message });
  }
});

export default router;
