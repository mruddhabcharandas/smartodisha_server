
import express from "express";
import mongoose from "mongoose";
import axios from "axios";
import Order from "../models/Order.js";
import Product, { PUBLIC_PRODUCT_FILTER } from "../models/Product.js";
import Customer from "../models/Customer.js";
import Coupon from "../models/Coupon.js";
import Store from "../models/Store.js";
import SystemSetting from "../models/SystemSetting.js";
import { auth, requireRole, requirePermission } from "../middleware/auth.js";
import StockTxn from "../models/StockTxn.js";
import Bill from "../models/Bill.js";
import Review from "../models/Review.js";
import { computeTotals } from "../lib/invoice.js";
import cashfree from "../lib/cashfree.js";
import crypto from "crypto";
import { createBillFromData } from "../lib/billing.js";
import { sendEmail, renderMail, sendCustomerOrderConfirmationEmail, sendSellerNewOrderAlertEmail, sendCustomerOrderStatusUpdateEmail, sendSellerOrderCancelledAlertEmail } from "../lib/mailer.js";
import AuditLog from "../models/AuditLog.js";
import { pushOrderPlaced, pushOrderStatusUpdated, pushCancelRequested, pushCancelReviewed } from "../services/fcm.service.js";
import { notifyAdmin } from "../lib/socket.js";
import SellerTransaction from "../models/SellerTransaction.js";

import { getStoreShippingConfig, calculateShippingCost } from "../lib/shipping.js";
import { getSystemRoutingConfig } from "../services/gatewayConfig.service.js";
import { deductOrderStock, restoreOrderStock } from "../lib/inventory.js";

const router = express.Router();

export const creditSellerWalletForOrder = async (orderId) => {
  try {
    const order = await Order.findById(orderId).populate("items.product");
    if (!order) return;

    // Check if cancelled, returned, or failed
    if (["CANCELLED", "RETURNED", "FAILED"].includes(order.status)) {
      console.log(`Order ${orderId} is ${order.status}, not crediting to seller wallet.`);
      return;
    }

    // Check if already credited or split-settled
    const existingTx = await SellerTransaction.findOne({
      order: orderId,
      type: { $in: ["EARNING", "SPLIT_SETTLEMENT"] }
    });
    if (existingTx) {
      console.log(`Order ${orderId} already recorded in seller transactions.`);
      return;
    }

    // If paid online via Easy Split / Razorpay Route, record SPLIT_SETTLEMENT instead of walletPending
    if (order.splitDetails?.enabled && order.splitDetails?.sellerAmount > 0 && order.paymentMethod !== "COD") {
      const splitAmt = Number(order.splitDetails.sellerAmount.toFixed(2));
      const storeId = order.store?.toString();
      if (storeId && splitAmt > 0) {
        await Store.findByIdAndUpdate(storeId, { $inc: { walletPaid: splitAmt } });
        await SellerTransaction.create({
          store: storeId,
          type: "SPLIT_SETTLEMENT",
          gateway: order.splitDetails.gateway || order.paymentGateway || "",
          amount: splitAmt,
          order: orderId,
          referenceId: order.splitDetails.transferId || order.razorpayPaymentId || order.cashfreePaymentId || "",
          note: `Auto Easy Split (${order.splitDetails.gateway || order.paymentGateway}) from Order #${order.orderNumber || orderId.toString().slice(-6).toUpperCase()}`
        });
        order.splitDetails.status = "SETTLED";
        order.splitDetails.settledAt = new Date();
        await order.save();
        console.log(`Recorded Easy Split ₹${splitAmt} for store ${storeId} on order ${orderId}`);
        return;
      }
    }

    // Group earnings by store using base store price or storeRevenue
    const storeEarnings = {};
    if (order.store && order.storeRevenue > 0) {
      const storeId = order.store.toString();
      storeEarnings[storeId] = Number(order.storeRevenue.toFixed(2));
    } else {
      for (const item of order.items) {
        const storeId = item.product?.store?.toString() || order.store?.toString();
        if (!storeId) continue;
        const p = item.product;
        const v = item.variantSku ? (p?.variants || []).find(v => v.sku === String(item.variantSku)) : null;
        const basePrice = item.originalStorePrice ?? (v ? (v.originalStorePrice ?? v.price) : (p?.originalStorePrice ?? item.price ?? 0));
        const itemEarnings = basePrice * (item.quantity || 1);
        storeEarnings[storeId] = (storeEarnings[storeId] || 0) + itemEarnings;
      }
    }

    // Credit each store's manual walletPending
    for (const storeId of Object.keys(storeEarnings)) {
      const amount = Number(storeEarnings[storeId].toFixed(2));
      if (amount <= 0) continue;

      await Store.findByIdAndUpdate(storeId, {
        $inc: { walletPending: amount }
      });

      await SellerTransaction.create({
        store: storeId,
        type: "EARNING",
        amount,
        order: orderId,
        note: `Earnings from Order #${order.orderNumber || orderId.toString().slice(-6).toUpperCase()}`
      });
      console.log(`Credited ₹${amount} to store ${storeId} for order ${orderId}`);
    }
  } catch (err) {
    console.error("Failed to credit seller wallet for order:", err);
  }
};

const _sanitize = (s) => String(s || "").trim().replace(/^['"`]+|['"`]+$/g, "").replace(/\/+$/, "");

const validateAndApplyCoupon = async (code, amount) => {
  if (!code) return { discount: 0, finalAmount: amount };
  const c = await Coupon.findOne({ code: code.toUpperCase(), isActive: true });
  if (!c) return { discount: 0, finalAmount: amount };
  const now = new Date();
  if (c.expiryDate && c.expiryDate < now) return { discount: 0, finalAmount: amount };
  if (c.usageLimit > 0 && c.usedCount >= c.usageLimit) return { discount: 0, finalAmount: amount };
  if (amount < (c.minAmount || c.minOrderValue || 0)) return { discount: 0, finalAmount: amount };

  let discount = 0;
  if (c.type === "PERCENT") discount = (amount * c.value) / 100;
  else if (c.type === "FLAT") discount = c.value;

  if (c.maxDiscount > 0 && discount > c.maxDiscount) {
    discount = c.maxDiscount;
  }
  if (discount > amount) discount = amount;
  discount = Math.floor(Math.max(0, discount));
  return { discount, finalAmount: Math.ceil(Math.max(0, amount - discount)), couponId: c._id };
};

const tryCreateDelhiveryShipment = async (order) => {
  console.log('=== Trying to create Delhivery shipment for order:', order._id.toString());
  try {
    const productIds = (order.items || []).map(it => it.product);
    const products = await Product.find({ _id: { $in: productIds } });
    const storeId = products[0]?.store;
    
    let pickupPincode = process.env.DELHIVERY_PICKUP_PINCODE || "360001";
    let pickupName = process.env.DELHIVERY_PICKUP_NAME || "Warehouse";
    let pickupAddress = process.env.DELHIVERY_PICKUP_ADDRESS || "Address";
    let pickupCity = process.env.DELHIVERY_PICKUP_CITY || "City";
    let pickupState = process.env.DELHIVERY_PICKUP_STATE || "State";
    let pickupPhone = process.env.DELHIVERY_PICKUP_PHONE || "9876543210";
    
    if (storeId) {
      const storeObj = await Store.findById(storeId).select("pickupAddress pickupName pickupPhone");
      if (storeObj) {
        if (storeObj.pickupAddress?.pincode) pickupPincode = storeObj.pickupAddress.pincode;
        if (storeObj.pickupName) pickupName = storeObj.pickupName;
        if (storeObj.pickupAddress?.addressLine1) pickupAddress = storeObj.pickupAddress.addressLine1;
        if (storeObj.pickupAddress?.city) pickupCity = storeObj.pickupAddress.city;
        if (storeObj.pickupAddress?.state) pickupState = storeObj.pickupAddress.state;
        if (storeObj.pickupPhone) pickupPhone = storeObj.pickupPhone;
      }
    }

    const Customer = (await import("../models/Customer.js")).default;

    let addr = order.shippingAddress || {};
    if (!addr.pincode || !addr.line1) {
      const cust = await Customer.findOne({ phone: order.customer.phone });
      if (cust) {
        if (cust.address) {
          const pincodeMatch = cust.address.match(/\b(\d{6})\b/);
          const cityStateMatch = cust.address.match(/,\s*([^,]+),\s*([^,]+)\s*-\s*\d{6}/);
          addr = {
            line1: cust.address.split(',').slice(0, 2).join(',').trim(),
            line2: '',
            city: cityStateMatch ? cityStateMatch[1].trim() : '',
            state: cityStateMatch ? cityStateMatch[2].trim() : '',
            pincode: pincodeMatch ? pincodeMatch[1] : (cust.kyc?.pincode || '')
          };
        } else if (cust.kyc) {
          addr = {
            line1: cust.kyc.addressLine1 || '',
            line2: cust.kyc.addressLine2 || '',
            city: cust.kyc.city || '',
            state: cust.kyc.state || '',
            pincode: cust.kyc.pincode || ''
          };
        }
      }
    }

    if (!addr.pincode) {
      console.log("Customer pincode is missing, skipping Delhivery shipment");
      return null;
    }
    if (!addr.line1) {
      console.log("Customer address is missing, skipping Delhivery shipment");
      return null;
    }

    let totalWeightGrams = 0;

    for (const it of order.items) {
      const p = products.find(prod => prod._id.toString() === it.product.toString());
      
      let productWeight = p?.weight || 0;

      if (it.variantId && p?.variants) {
        const variant = p.variants.find(v => v._id.toString() === it.variantId.toString());
        if (variant) {
          productWeight = variant.weight || productWeight;
        }
      }

      totalWeightGrams += (productWeight * it.quantity);
    }

    const weightKg = Math.max(totalWeightGrams / 1000, 0.05);
    const cleanPhone = String(order.customer.phone || "").replace(/\D/g, "").slice(-10);

    const { createShipment, createWarehouse } = await import("../services/delhivery.service.js");

    const cleanLocationName = `${pickupName}_${String(pickupPincode).trim()}`.toUpperCase().replace(/[^A-Z0-9_]/g, "_");

    try {
      await createWarehouse({
        name: cleanLocationName,
        pin: pickupPincode,
        phone: pickupPhone,
        add: pickupAddress,
        city: pickupCity,
        state: pickupState
      });
    } catch (whErr) {
      console.warn("Auto warehouse registration warning in tryCreateDelhiveryShipment:", whErr.message);
    }

    const isCod = order.paymentMethod === "COD";
    const codDue = Number(order.codDueAmount || 0);
    const totalEst = Number(order.totalEstimate || 0);
    const advPct = Number(order.codAdvancePercent ?? 10);
    const dueFraction = Math.max(0, 1 - advPct / 100);
    const codAmount = isCod
      ? Math.max(1, codDue > 0 ? codDue : (totalEst > 0 ? Math.round(totalEst * dueFraction) : 1))
      : 0;
    const finalTotalAmount = Math.max(1, totalEst > 0 ? totalEst : (codAmount || 1));

    const shipmentData = {
      pickup_location: cleanLocationName,
      name: order.customer.name,
      phone: cleanPhone,
      pin: addr.pincode,
      address: addr.line1 + (addr.line2 ? ` ${addr.line2}` : ''),
      city: addr.city,
      state: addr.state,
      order_id: order._id.toString(),
      payment_mode: isCod ? "COD" : "Pre-paid",
      total_amount: finalTotalAmount,
      product_desc: order.items.map(it => it.name).join(", "),
      weight: weightKg,
      seller_name: pickupName,
      seller_add: pickupAddress,
      seller_pin: pickupPincode,
      seller_city: pickupCity,
      seller_state: pickupState,
      seller_phone: pickupPhone,
      return_name: pickupName,
      return_add: pickupAddress,
      return_pin: pickupPincode,
      return_city: pickupCity,
      return_state: pickupState,
      return_phone: pickupPhone
    };

    if (isCod) {
      shipmentData.cod_amount = codAmount;
    }

    let result = null;
    let waybill = '';
    try {
      result = await createShipment(shipmentData);
      waybill = result?.waybill || result?.packages?.[0]?.waybill || result?.packages?.[0]?.wbn || result?.shipments?.[0]?.waybill || result?.upload_wbn || '';
    } catch (createErr) {
      console.warn("Auto Delhivery createShipment error:", createErr.message);
      const errStr = String(createErr.message || "");
      const wbnMatch = errStr.match(/\b\d{12,14}\b/);
      if (wbnMatch) {
        waybill = wbnMatch[0];
      } else if (/already\s*exist|duplicate/i.test(errStr)) {
        const { getShipmentByOrderId } = await import("../services/delhivery.service.js");
        const existing = await getShipmentByOrderId(order._id.toString()) || (order.orderNumber ? await getShipmentByOrderId(order.orderNumber) : null);
        if (existing?.waybill) {
          waybill = existing.waybill;
        }
      }
    }

    if (!waybill) {
      const { getShipmentByOrderId } = await import("../services/delhivery.service.js");
      const existing = await getShipmentByOrderId(order._id.toString()) || (order.orderNumber ? await getShipmentByOrderId(order.orderNumber) : null);
      if (existing?.waybill) {
        waybill = existing.waybill;
      }
    }

    if (waybill) {
      const trackingUrl = `https://www.delhivery.com/track/package/${waybill}`;
      order.shipping = { provider: "DELHIVERY", waybill, status: "Manifested", trackingUrl };
      order.delhiveryWaybill = waybill;
      order.shipment_status = "Manifested";
      order.shippingAddress = addr;
      order.status = "SHIPPED";
      await order.save();

      // Send Customer Dispatched & Tracking Email
      sendCustomerOrderStatusUpdateEmail(order, "SHIPPED").catch(mailErr => {
        console.warn("Failed to send customer shipment email:", mailErr?.message || mailErr);
      });

      try {
        await AuditLog.create({
          actorId: null,
          actorRole: "delhivery",
          type: "ORDER_STATUS",
          entityType: "ORDER",
          entityId: order._id.toString(),
          note: `Delhivery shipment created. Waybill: ${waybill}. Order marked as SHIPPED.`
        });
      } catch {}

      notifyAdmin("order_status_updated", {
        orderId: order._id,
        orderNumber: order.orderNumber,
        status: "SHIPPED",
        delhiveryStatus: "Manifested",
        waybill
      });

      return order;
    }

    return null;
  } catch (err) {
    console.error("Delhivery Shipment Exception:", err.message || err);
    // Don't throw, just return null so order creation doesn't fail
    return null;
  }
};

export const confirmAndFinalizeOrder = async (order, paymentIdOrMeta, cashfreeSignature) => {
  const orderId = order?._id ? order._id.toString() : order.toString();

  const meta =
    paymentIdOrMeta && typeof paymentIdOrMeta === "object"
      ? paymentIdOrMeta
      : {
          gateway: order?.paymentGateway || (order?.razorpayOrderId ? "RAZORPAY" : "CASHFREE"),
          paymentId: paymentIdOrMeta || "",
          signature: cashfreeSignature || ""
        };

  const setPatch = {
    stockDeducted: true,
    paymentStatus: order.paymentMethod === "COD" ? "PARTIAL_PAID" : "PAID",
    status: "CONFIRMED"
  };

  if (meta.gateway === "RAZORPAY") {
    setPatch.paymentGateway = "RAZORPAY";
    if (meta.paymentId) setPatch.razorpayPaymentId = meta.paymentId;
    if (meta.signature) setPatch.razorpaySignature = meta.signature;
    if (meta.transferId) setPatch["splitDetails.transferId"] = meta.transferId;
  } else {
    if (meta.paymentId) setPatch.cashfreePaymentId = meta.paymentId;
    if (meta.signature) setPatch.cashfreeSignature = meta.signature;
  }

  // Atomic lock on stockDeducted to guarantee single execution across concurrent webhooks and redirects
  const lockedOrder = await Order.findOneAndUpdate(
    { _id: orderId, stockDeducted: { $ne: true } },
    { $set: setPatch },
    { new: true }
  );

  if (!lockedOrder) {
    console.log("confirmAndFinalizeOrder: Order already finalized or stock already deducted:", orderId);
    return (await Order.findById(orderId)) || order;
  }

  console.log("=== confirmAndFinalizeOrder: Finalizing order atomically ===", lockedOrder._id.toString());

  // Decrement Stock exactly ONCE & log proper deduction StockTxn
  await deductOrderStock(lockedOrder, { force: true });

  // Update Coupon count if applied
  if (lockedOrder.couponCode) {
    try {
      const coupon = await Coupon.findOne({ code: lockedOrder.couponCode.toUpperCase() });
      if (coupon) {
        coupon.usedCount = (coupon.usedCount || 0) + 1;
        await coupon.save();
      }
    } catch (err) {
      console.error("Failed to increment coupon count:", err);
    }
  }

  // Keep reference for downstream helpers
  order = lockedOrder;

  // If Razorpay Route order has transfers and we don't yet have transferId, fetch it best-effort
  if (order.paymentGateway === "RAZORPAY" && order.splitDetails?.enabled && !order.splitDetails?.transferId && order.razorpayPaymentId) {
    try {
      const { getRazorpayInstance } = await import("../lib/razorpay.js");
      const rzp = getRazorpayInstance();
      const transfersRes = await rzp.payments.fetchTransfer(order.razorpayPaymentId).catch(() => null);
      const firstTransfer = transfersRes?.items?.[0];
      if (firstTransfer?.id) {
        order.splitDetails.transferId = firstTransfer.id;
        if (firstTransfer.on_hold === false) {
          order.splitDetails.status = "SETTLED";
          order.splitDetails.settledAt = new Date();
        }
      }
    } catch {}
  }

  // Create Bill
  try {
    await createBillFromData({
      customerData: { phone: order.customer.phone, name: order.customer.name, email: order.customer.email },
      items: order.items.map(it => ({
        product: it.product,
        variantSku: it.variantSku ? String(it.variantSku) : undefined,
        quantity: it.quantity
      })),
      paymentType: order.paymentMethod,
      existingOrderId: order._id
    });
  } catch (err) {
    console.error("Billing creation failed on finalize:", err);
  }

  // Send Luxury Emails
  try {
    const adminEmail = process.env.ADMIN_EMAIL || process.env.COMPANY_EMAIL;

    sendCustomerOrderConfirmationEmail(order).catch(err => {
      console.warn("Failed to send customer order confirmation email:", err?.message || err);
    });
    pushOrderPlaced(order).catch(() => {});

    if (order.store) {
      Store.findById(order.store).then(storeObj => {
        if (storeObj && storeObj.email) {
          sendSellerNewOrderAlertEmail(storeObj.email, storeObj.name, order).catch(err => {
            console.warn("Failed to send seller new order alert email:", err?.message || err);
          });
        }
      }).catch(e => console.warn("Failed to fetch store for email alert:", e));
    }

    if (adminEmail) {
      const adminHtml = renderMail({
        heading: "New System Order",
        subheading: `A new order #${order.orderNumber} has been placed in the system.`,
        highlight: `Revenue: ₹${Number(order.adminRevenue || 0).toLocaleString("en-IN")}`,
        blocks: [
          { label: "Order Number", value: order.orderNumber },
          { label: "Total Sale", value: `₹${Number(order.totalEstimate || 0).toLocaleString("en-IN")}` },
          { label: "Admin Cut", value: `₹${Number(order.adminRevenue || 0).toLocaleString("en-IN")}` },
          { label: "Customer", value: `${order.customer?.name} (${order.customer?.phone})` }
        ],
        ctaText: "Open Admin Orders",
        ctaUrl: `${process.env.FRONTEND_URL || "https://smartodisha.in"}/admin/orders`
      });
      sendEmail({ to: adminEmail, subject: `System Order Alert - #${order.orderNumber}`, html: adminHtml }).catch(() => {});
    }
  } catch (err) {
    console.error("Email notifications failed on finalize:", err);
  }

  // Shipment is NOT auto-created on finalization (Shadowfax / Delhivery).
  // The seller marks the order Packed and creates the shipment manually, same as Delhivery.
  await order.save();
  return order;
};

// Create new order
router.post("/", auth, requireRole("customer"), async (req, res) => {
  const { items, notes, paymentMethod, couponCode, cashfreeOrderId, cashfreePaymentId, cashfreeSignature } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "no_items" });
  if (paymentMethod !== "CASHFREE") return res.status(400).json({ error: "invalid_payment_method" });

  const cust = await Customer.findById(req.user.id).select("name phone email kyc address");
  if (!cust) return res.status(404).json({ error: "customer_not_found" });

  const ids = items.map((x) => x.productId);
  const products = await Product.find({ _id: { $in: ids }, ...PUBLIC_PRODUCT_FILTER }).populate('store');
  if (products.length !== ids.length) return res.status(400).json({ error: "product_not_found" });

  // Apply store percentage markup to product prices inside the products array before totals and stock validation (ONLY price, NOT MRP!)
  for (const p of products) {
    const storePercentage = p.store?.storePercentage || 0;
    p.price = Math.round(p.price * (1 + storePercentage / 100));
    if (p.variants && p.variants.length > 0) {
      for (const v of p.variants) {
        v.price = Math.round(v.price * (1 + storePercentage / 100));
      }
    }
  }

  for (const it of items) {
    const p = products.find(x => x._id.toString() === it.productId);
    if (!p) return res.status(400).json({ error: "product_not_found" });
    if (p.minOrderQty && Number(p.minOrderQty) > 0 && it.quantity < Number(p.minOrderQty)) {
      return res.status(400).json({ error: `MOQ_not_met:${p.minOrderQty}` });
    }
    if (it.variantSku) {
      const v = (p.variants || []).find(v => v.sku === String(it.variantSku));
      if (!v || (v.stock || 0) < it.quantity) {
        return res.status(400).json({ error: `Insufficient stock for ${p.name}` });
      }
    } else if (p.stock < it.quantity) {
      return res.status(400).json({ error: `Insufficient stock for ${p.name}` });
    }
  }

  const totals = computeTotals(products, items);
  const minAmount = Number(process.env.MIN_ORDER_AMOUNT || 5000);
  if (totals.total < minAmount) {
    return res.status(400).json({ error: "min_order_not_met", minAmount });
  }

  const { discount: coupDiscount, finalAmount: payableTotal, couponId } = await validateAndApplyCoupon(couponCode, totals.total);

  // Get store from first product (assuming all products from same store for now)
  const store = products[0]?.store;

  // Calculate base revenue (originalStorePrice total)
  let baseTotal = 0;
  for (const it of items) {
    const p = products.find(x => x._id.toString() === it.productId);
    const v = it.variantSku ? (p?.variants || []).find(v => v.sku === String(it.variantSku)) : null;
    const storePercentage = p?.store?.storePercentage || 0;
    const basePrice = v 
      ? (v.originalStorePrice ?? (storePercentage > 0 ? Number((v.price / (1 + storePercentage / 100)).toFixed(2)) : v.price))
      : (p?.originalStorePrice ?? (storePercentage > 0 ? Number((p.price / (1 + storePercentage / 100)).toFixed(2)) : p?.price ?? 0));
    baseTotal += basePrice * it.quantity;
  }

  // Calculate admin cut and store revenue
  const adminCutPercent = store?.adminCutPercentage || 5;
  const storeRevenue = baseTotal * (1 - adminCutPercent / 100);
  const adminRevenue = payableTotal - storeRevenue;

  const orderItems = totals.items.map((it) => {
    const p = products.find(x => x._id.toString() === it.product.toString());
    const v = it.variantSku ? (p?.variants || []).find(v => v.sku === String(it.variantSku)) : null;
    const storePercentage = p?.store?.storePercentage || 0;
    const basePrice = v 
      ? (v.originalStorePrice ?? (storePercentage > 0 ? Number((v.price / (1 + storePercentage / 100)).toFixed(2)) : v.price))
      : (p?.originalStorePrice ?? (storePercentage > 0 ? Number((p.price / (1 + storePercentage / 100)).toFixed(2)) : p?.price ?? 0));
    return {
      product: it.product,
      variantSku: it.variantSku ? String(it.variantSku) : "",
      attributes: v ? (v.attributes instanceof Map ? Object.fromEntries(v.attributes) : v.attributes) : undefined,
      name: it.name,
      price: it.price,
      originalStorePrice: basePrice,
      gst: it.gst,
      quantity: it.quantity,
      lineTotal: it.lineTotal,
      image: (v?.images?.[0]?.url || p?.images?.[0]?.url || "")
    };
  });

  let cashfreeOrder = null;
  try {
    let phoneVal = cust.phone;
    const defaultAddr = (cust.savedAddresses || []).find(a => a.isDefault);
    if (defaultAddr && defaultAddr.phone) {
      phoneVal = defaultAddr.phone;
    }
    let cleanPhone = String(phoneVal || "").replace(/\D/g, "");
    if (cleanPhone.length > 10) cleanPhone = cleanPhone.slice(-10);
    if (cleanPhone.length !== 10) cleanPhone = String(cust.phone || "").replace(/\D/g, "").slice(-10);
    if (cleanPhone.length !== 10) cleanPhone = "9999999999";
    const emailVal = cust.email || "customer@example.com";
    const nameVal = (defaultAddr && defaultAddr.fullName) || cust.name || "Customer";

    const { data } = await cashfree.post("/pg/orders", {
      order_id: `order_${Date.now()}`,
      order_amount: payableTotal,
      order_currency: "INR",
      customer_details: {
        customer_id: `customer_${cust._id.toString()}`,
        customer_name: nameVal,
        customer_email: emailVal,
        customer_phone: cleanPhone
      },
      order_meta: {
        payment_methods: "upi,cc,dc,nb,app"
      }
    });
    cashfreeOrder = data;
  } catch (err) {
    console.error("Cashfree Order Creation Failed:", err.response?.data || err.message);
    return res.status(500).json({ error: "payment_initiation_failed" });
  }

  const doc = await Order.create({
    customer: { name: cust.name, phone: cust.phone, email: cust.email || "" },
    shippingAddress: {
      line1: cust.kyc?.addressLine1 || cust.address || "",
      line2: cust.kyc?.addressLine2 || "",
      city: cust.kyc?.city || "",
      state: cust.kyc?.state || "",
      pincode: cust.kyc?.pincode || ""
    },
    items: orderItems,
    totalEstimate: payableTotal,
    couponCode: couponCode?.toUpperCase() || "",
    couponDiscount: coupDiscount,
    status: "PENDING_PAYMENT",
    paymentMethod: "CASHFREE",
    paymentStatus: "PENDING",
    cashfreeOrderId: cashfreeOrder?.order_id || cashfreeOrderId || "",
    cashfreePaymentId: cashfreePaymentId || "",
    cashfreeSignature: cashfreeSignature || "",
    notes: notes || "",
    store: store?._id || null,
    storeRevenue: Number(storeRevenue.toFixed(2)),
    adminRevenue: Number(adminRevenue.toFixed(2))
  });

  res.status(201).json({
    order: doc,
    cashfreeOrderId: cashfreeOrder?.order_id,
    paymentSessionId: cashfreeOrder?.payment_session_id
  });
});

// Prepare Payment - unified multi-gateway + Easy Split flow
router.post("/prepare-payment", auth, requireRole("customer"), async (req, res) => {
  const { items, paymentMethod, couponCode, deliveryAddress } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "no_items" });
  if (!["CASHFREE", "RAZORPAY", "ONLINE", "COD"].includes(paymentMethod)) {
    return res.status(400).json({ error: "invalid_payment_method" });
  }
  try {
    const cust = await Customer.findById(req.user.id).select("name phone email savedAddresses kyc address");
    if (!cust) return res.status(404).json({ error: "customer_not_found" });

    let phoneVal = cust.phone;
    const defaultAddr = (cust.savedAddresses || []).find(a => a.isDefault);
    if (defaultAddr && defaultAddr.phone) {
      phoneVal = defaultAddr.phone;
    }
    let cleanPhone = String(phoneVal || "").replace(/\D/g, "");
    if (cleanPhone.length > 10) cleanPhone = cleanPhone.slice(-10);
    if (cleanPhone.length !== 10) cleanPhone = String(cust.phone || "").replace(/\D/g, "").slice(-10);
    if (cleanPhone.length !== 10) cleanPhone = "9999999999";

    const emailVal = cust.email || "customer@example.com";
    const nameVal = (defaultAddr && defaultAddr.fullName) || cust.name || "Customer";

    const uniqueIds = [...new Set(items.map((x) => x.productId))];
    const products = await Product.find({ _id: { $in: uniqueIds }, ...PUBLIC_PRODUCT_FILTER }).populate("store");
    if (products.length !== uniqueIds.length) return res.status(400).json({ error: "product_not_found" });

    for (const p of products) {
      const storePercentage = p.store?.storePercentage || 0;
      p.price = Math.round(p.price * (1 + storePercentage / 100));
      if (p.variants && p.variants.length > 0) {
        for (const v of p.variants) {
          v.price = Math.round(v.price * (1 + storePercentage / 100));
        }
      }
    }

    const totals = computeTotals(products, items);
    const minAmount = Number(process.env.MIN_ORDER_AMOUNT || 5000);
    if (totals.total < minAmount) return res.status(400).json({ error: "min_order_not_met", minAmount });

    const { discount: coupDiscount, finalAmount: payableProductTotal } = await validateAndApplyCoupon(couponCode, totals.total);

    let shippingCost = 0;
    let codCharge = 0;
    let totalWeightGrams = 0;
    let advPct = 10;
    let marketplaceFee = 0;
    try {
      for (const it of items) {
        const p = products.find(x => x._id.toString() === it.productId.toString());
        totalWeightGrams += (p?.weight ? p.weight : 500) * it.quantity;
      }

      const storeId = products[0]?.store?._id || products[0]?.store;
      const { origin } = await getStoreShippingConfig(storeId);
      const dest = deliveryAddress?.pincode || defaultAddr?.pincode || cust.kyc?.pincode;
      const settings = await SystemSetting.findOne();
      const freeDeliveryAbove = settings?.freeDeliveryAbove ?? Number(process.env.FREE_DELIVERY_ABOVE || 999);
      const cfg = await getSystemRoutingConfig();
      advPct = Number(cfg.codAdvancePercent ?? settings?.codAdvancePercent ?? 10);
      marketplaceFee = Number(cfg.marketplaceFee ?? 0);

      const shippingInfo = await calculateShippingCost({
        origin,
        dest,
        totalWeightGrams,
        orderAmount: payableProductTotal,
        paymentMethod,
        freeDeliveryAbove
      });

      shippingCost = Math.ceil(Math.max(0, Number(shippingInfo.deliveryCharge || 0)));
      codCharge = Math.ceil(Math.max(0, Number(shippingInfo.codCharge || 0)));
      if (shippingInfo.codAdvancePercent !== undefined) advPct = Number(shippingInfo.codAdvancePercent);
    } catch (e) {
      console.error("Shipping calculation failed, using default:", e.message);
      const settings = await SystemSetting.findOne();
      const freeDeliveryAbove = settings?.freeDeliveryAbove ?? Number(process.env.FREE_DELIVERY_ABOVE || 999);
      const isPrepaidFree = totals.total >= freeDeliveryAbove && paymentMethod !== "COD";
      shippingCost = isPrepaidFree ? 0 : 85;
      advPct = Number(settings?.codAdvancePercent ?? 10);
      const cfg = await getSystemRoutingConfig();
      marketplaceFee = Math.ceil(Math.max(0, Number(cfg.marketplaceFee ?? 0)));
      if (paymentMethod === "COD") {
        const activeChannel = cfg.deliverySequence[0] || "SHADOWFAX";
        codCharge = activeChannel === "SHADOWFAX"
          ? Math.ceil(Math.max(0, Number(cfg.shadowfaxCodFee ?? 9)))
          : Math.min(Math.max(Math.ceil(totals.total * ((cfg.delhiveryCodFeePercent ?? 5) / 100)), cfg.delhiveryCodFeeMin ?? 40), cfg.delhiveryCodFeeMax ?? 100);
      }
    }

    const roundedProductTotal = Math.ceil(Math.max(0, Number(payableProductTotal || 0)));
    const roundedMarketplaceFee = Math.ceil(Math.max(0, Number(marketplaceFee || 0)));
    const roundedShippingCost = Math.ceil(Math.max(0, Number(shippingCost || 0)));
    const roundedCodCharge = paymentMethod === "COD" ? Math.ceil(Math.max(0, Number(codCharge || 0))) : 0;
    const totalPayable = Math.ceil(roundedProductTotal + roundedShippingCost + roundedCodCharge + roundedMarketplaceFee);

    const orderItems = totals.items.map((it) => {
      const p = products.find(x => x._id.toString() === it.product.toString());
      const v = it.variantSku ? (p?.variants || []).find(v => v.sku === String(it.variantSku)) : null;
      const storePercentage = p?.store?.storePercentage || 0;
      const basePrice = v
        ? (v.originalStorePrice ?? (storePercentage > 0 ? Number((v.price / (1 + storePercentage / 100)).toFixed(2)) : v.price))
        : (p?.originalStorePrice ?? (storePercentage > 0 ? Number((p.price / (1 + storePercentage / 100)).toFixed(2)) : p?.price ?? 0));
      return {
        product: it.product,
        variantSku: it.variantSku ? String(it.variantSku) : "",
        attributes: v ? (v.attributes instanceof Map ? Object.fromEntries(v.attributes) : v.attributes) : undefined,
        name: it.name,
        price: it.price,
        originalStorePrice: basePrice,
        gst: it.gst,
        quantity: it.quantity,
        lineTotal: it.lineTotal,
        image: (v?.images?.[0]?.url || p?.images?.[0]?.url || "")
      };
    });

    const shippingAddress = deliveryAddress ? {
      line1: deliveryAddress.addressLine1,
      line2: deliveryAddress.addressLine2 || "",
      city: deliveryAddress.city,
      state: deliveryAddress.state,
      pincode: deliveryAddress.pincode
    } : {
      line1: cust.kyc?.addressLine1 || cust.address || "",
      line2: cust.kyc?.addressLine2 || "",
      city: cust.kyc?.city || "",
      state: cust.kyc?.state || "",
      pincode: cust.kyc?.pincode || ""
    };

    let baseTotal = 0;
    for (const it of items) {
      const p = products.find(x => x._id.toString() === it.productId.toString());
      const v = it.variantSku ? (p?.variants || []).find(v => v.sku === String(it.variantSku)) : null;
      const storePercentage = p?.store?.storePercentage || 0;
      const basePrice = v
        ? (v.originalStorePrice ?? (storePercentage > 0 ? Number((v.price / (1 + storePercentage / 100)).toFixed(2)) : v.price))
        : (p?.originalStorePrice ?? (storePercentage > 0 ? Number((p.price / (1 + storePercentage / 100)).toFixed(2)) : p?.price ?? 0));
      baseTotal += basePrice * it.quantity;
    }
    const store = products[0]?.store;
    const adminCutPercent = store?.adminCutPercentage ?? 5;
    const storeRevenue = Number((baseTotal * (1 - adminCutPercent / 100)).toFixed(2));
    const adminRevenue = Number((totalPayable - storeRevenue).toFixed(2));

    const isCod = paymentMethod === "COD";
    const payableNow = isCod ? Math.ceil(totalPayable * (advPct / 100)) : totalPayable;
    const codDueAmount = isCod ? totalPayable - payableNow : 0;

    const { initiatePaymentOrder } = await import("../services/paymentGateway.service.js");
    const gwResult = await initiatePaymentOrder({
      amount: payableNow,
      orderReceipt: `${isCod ? "cod" : "ord"}_${Date.now()}`,
      customer: {
        customerId: `customer_${cust._id.toString()}`,
        name: nameVal,
        email: emailVal,
        phone: cleanPhone
      },
      store,
      storeRevenue,
      adminRevenue,
      paymentMethod: isCod ? "COD" : "ONLINE"
    });

    await Order.create({
      customer: { name: nameVal, phone: cleanPhone, email: emailVal || "" },
      shippingAddress,
      items: orderItems,
      totalEstimate: totalPayable,
      productTotal: roundedProductTotal,
      shippingCost: roundedShippingCost,
      codCharge: roundedCodCharge,
      marketplaceFee: roundedMarketplaceFee,
      couponCode: couponCode?.toUpperCase() || "",
      couponDiscount: coupDiscount,
      status: "PENDING_PAYMENT",
      paymentMethod: isCod ? "COD" : gwResult.gateway,
      paymentGateway: gwResult.gateway,
      paymentStatus: "PENDING",
      cashfreeOrderId: gwResult.cashfreeOrderId || "",
      razorpayOrderId: gwResult.razorpayOrderId || "",
      splitDetails: gwResult.splitDetails || { enabled: false, status: "NONE" },
      codDueAmount,
      codAdvancePercent: isCod ? advPct : 0,
      notes: "",
      store: store?._id || null,
      storeRevenue,
      adminRevenue
    });

    return res.json({
      gateway: gwResult.gateway,
      gatewayOrderId: gwResult.gatewayOrderId,
      cashfreeOrderId: gwResult.cashfreeOrderId || null,
      paymentSessionId: gwResult.paymentSessionId || null,
      cashfreeMode: gwResult.cashfreeMode || null,
      razorpayOrderId: gwResult.razorpayOrderId || null,
      razorpayKeyId: gwResult.razorpayKeyId || null,
      amountInPaise: gwResult.amountInPaise || null,
      currency: gwResult.currency || "INR",
      amount: payableNow,
      totalAmount: totalPayable,
      productTotal: roundedProductTotal,
      shippingCost: roundedShippingCost,
      codCharge: roundedCodCharge,
      marketplaceFee: roundedMarketplaceFee,
      codAdvancePercent: isCod ? advPct : 0,
      codDueAmount,
      paymentMethod: isCod ? "COD" : gwResult.gateway,
      customerPrefill: { name: nameVal, email: emailVal, contact: cleanPhone }
    });
  } catch (e) {
    console.error("Prepare payment failed:", e.response?.data || e.message || e);
    return res.status(500).json({ error: e.message || "payment_initiation_failed" });
  }
});

// Create Order after payment verification (supports both Cashfree & Razorpay)
router.post("/create-after-verify", auth, requireRole("customer"), async (req, res) => {
  console.log("=== create-after-verify API called ===");

  const {
    gateway,
    cashfreeOrderId,
    cashfreePaymentId,
    cashfreeSignature,
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature,
    items,
    paymentMethod,
    notes,
    couponCode,
    deliveryAddress,
    totalAmount,
    codDueAmount,
    codAdvancePercent,
    productTotal,
    shippingCost,
    codCharge,
    marketplaceFee
  } = req.body || {};

  if (!["CASHFREE", "RAZORPAY", "ONLINE", "COD"].includes(paymentMethod)) {
    return res.status(400).json({ error: "invalid_payment_method" });
  }

  try {
    const resolvedGateway = gateway || (razorpayOrderId ? "RAZORPAY" : "CASHFREE");
    const lookupFilter = resolvedGateway === "RAZORPAY" ? { razorpayOrderId } : { cashfreeOrderId };

    let existingOrder = (razorpayOrderId || cashfreeOrderId) ? await Order.findOne(lookupFilter) : null;
    if (existingOrder && existingOrder.paymentStatus === "PAID") {
      return res.json({ success: true, orderId: existingOrder._id, orderNumber: existingOrder.orderNumber });
    }

    const { verifyPaymentForOrder } = await import("../services/paymentGateway.service.js");
    const verifyRes = await verifyPaymentForOrder({
      gateway: resolvedGateway,
      cashfreeOrderId,
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature
    });

    if (!verifyRes.paid) {
      return res.status(400).json({ error: "payment_not_verified" });
    }

    if (!existingOrder) {
      const cust = await Customer.findById(req.user.id).select("name phone email kyc address");
      if (!cust) return res.status(404).json({ error: "customer_not_found" });
      if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: "no_items" });

      const uniqueIds = [...new Set(items.map((x) => x.productId))];
      const products = await Product.find({ _id: { $in: uniqueIds }, ...PUBLIC_PRODUCT_FILTER }).populate("store");
      if (products.length !== uniqueIds.length) return res.status(400).json({ error: "product_not_found" });

      const store = products[0]?.store;
      let baseTotal = 0;
      for (const it of items) {
        const p = products.find(x => x._id.toString() === it.productId);
        const v = it.variantSku ? (p?.variants || []).find(v => v.sku === String(it.variantSku)) : null;
        const storePercentage = p?.store?.storePercentage || 0;
        const basePrice = v
          ? (v.originalStorePrice ?? (storePercentage > 0 ? Number((v.price / (1 + storePercentage / 100)).toFixed(2)) : v.price))
          : (p?.originalStorePrice ?? (storePercentage > 0 ? Number((p.price / (1 + storePercentage / 100)).toFixed(2)) : p?.price ?? 0));
        baseTotal += basePrice * it.quantity;
      }
      const adminCutPercent = store?.adminCutPercentage ?? 5;
      const storeRevenue = baseTotal * (1 - adminCutPercent / 100);

      for (const p of products) {
        const storePercentage = p.store?.storePercentage || 0;
        p.price = Math.round(p.price * (1 + storePercentage / 100));
        if (p.mrp != null) p.mrp = Math.round(p.mrp * (1 + storePercentage / 100));
        if (p.variants && p.variants.length > 0) {
          for (const v of p.variants) {
            v.price = Math.round(v.price * (1 + storePercentage / 100));
            if (v.mrp != null) v.mrp = Math.round(v.mrp * (1 + storePercentage / 100));
          }
        }
      }

      const totals = computeTotals(products, items);
      const { discount: coupDiscount, finalAmount: payableProductTotal } = await validateAndApplyCoupon(couponCode, totals.total);
      const cfg = await getSystemRoutingConfig();
      const resolvedMarketplaceFee = Math.ceil(Math.max(0, marketplaceFee !== undefined ? Number(marketplaceFee) : Number(cfg.marketplaceFee ?? 0)));
      const resolvedShippingCost = Math.ceil(Math.max(0, Number(shippingCost || 0)));
      const resolvedCodCharge = paymentMethod === "COD" ? Math.ceil(Math.max(0, Number(codCharge || 0))) : 0;
      const resolvedAdvPct = Number(codAdvancePercent ?? cfg.codAdvancePercent ?? 10);
      const finalTotal = Math.ceil(totalAmount || (Math.ceil(payableProductTotal) + resolvedShippingCost + resolvedCodCharge + resolvedMarketplaceFee));
      const adminRevenue = finalTotal - storeRevenue;

      const orderItems = totals.items.map((it) => {
        const p = products.find(x => x._id.toString() === it.product.toString());
        const v = it.variantSku ? (p?.variants || []).find(v => v.sku === String(it.variantSku)) : null;
        const storePercentage = p?.store?.storePercentage || 0;
        const basePrice = v
          ? (v.originalStorePrice ?? (storePercentage > 0 ? Number((v.price / (1 + storePercentage / 100)).toFixed(2)) : v.price))
          : (p?.originalStorePrice ?? (storePercentage > 0 ? Number((p.price / (1 + storePercentage / 100)).toFixed(2)) : p?.price ?? 0));
        return {
          product: it.product,
          variantSku: it.variantSku ? String(it.variantSku) : "",
          attributes: v ? (v.attributes instanceof Map ? Object.fromEntries(v.attributes) : v.attributes) : undefined,
          name: it.name,
          price: it.price,
          originalStorePrice: basePrice,
          gst: it.gst,
          quantity: it.quantity,
          lineTotal: it.lineTotal,
          image: (v?.images?.[0]?.url || p?.images?.[0]?.url || "")
        };
      });

      const shippingAddress = deliveryAddress ? {
        line1: deliveryAddress.addressLine1,
        line2: deliveryAddress.addressLine2 || "",
        city: deliveryAddress.city,
        state: deliveryAddress.state,
        pincode: deliveryAddress.pincode
      } : {
        line1: cust.kyc?.addressLine1 || cust.address || "",
        line2: cust.kyc?.addressLine2 || "",
        city: cust.kyc?.city || "",
        state: cust.kyc?.state || "",
        pincode: cust.kyc?.pincode || ""
      };

      const dueFraction = Math.max(0, 1 - resolvedAdvPct / 100);
      existingOrder = await Order.create({
        customer: { name: cust.name, phone: cust.phone, email: cust.email || "" },
        shippingAddress,
        items: orderItems,
        totalEstimate: finalTotal,
        productTotal: Math.ceil(Number(productTotal || payableProductTotal)),
        shippingCost: resolvedShippingCost,
        codCharge: resolvedCodCharge,
        marketplaceFee: resolvedMarketplaceFee,
        couponCode: couponCode?.toUpperCase() || "",
        couponDiscount: coupDiscount,
        status: "PENDING_PAYMENT",
        paymentMethod: paymentMethod === "COD" ? "COD" : resolvedGateway,
        paymentGateway: resolvedGateway,
        paymentStatus: "PENDING",
        cashfreeOrderId: cashfreeOrderId || "",
        razorpayOrderId: razorpayOrderId || "",
        codDueAmount: paymentMethod === "COD" ? Math.ceil(Number(codDueAmount ?? Math.max(0, finalTotal - Math.ceil(finalTotal * (resolvedAdvPct / 100))))) : 0,
        codAdvancePercent: paymentMethod === "COD" ? resolvedAdvPct : 0,
        notes: notes || "",
        store: store?._id || null,
        storeRevenue: Number(storeRevenue.toFixed(2)),
        adminRevenue: Number(adminRevenue.toFixed(2))
      });
    }

    const finalized = await confirmAndFinalizeOrder(existingOrder, {
      gateway: resolvedGateway,
      paymentId: resolvedGateway === "RAZORPAY" ? (verifyRes.paymentId || razorpayPaymentId) : cashfreePaymentId,
      signature: resolvedGateway === "RAZORPAY" ? (verifyRes.signature || razorpaySignature) : cashfreeSignature
    });

    return res.json({
      success: true,
      orderId: finalized._id,
      orderNumber: finalized.orderNumber
    });
  } catch (e) {
    console.error("Create after verify error:", e);
    return res.status(500).json({ error: "order_create_failed" });
  }
});

// GET customer own order details
router.get("/my/:id", auth, requireRole("customer"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const cust = await Customer.findById(req.user.id).select("phone email savedAddresses");
    if (!cust) return res.status(404).json({ error: "customer_not_found" });

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "not_found" });

    // Verify ownership via phone matching or email or savedAddresses phones
    const orderPhoneClean = String(order.customer.phone || "").replace(/\D/g, "").slice(-10);
    const orderPhoneRaw = String(order.customer.phone || "").trim();
    const orderEmail = String(order.customer.email || "").trim().toLowerCase();

    const custPhones = new Set();
    if (cust.phone) {
      custPhones.add(String(cust.phone).trim());
      custPhones.add(String(cust.phone).replace(/\D/g, "").slice(-10));
    }
    (cust.savedAddresses || []).forEach(a => {
      if (a.phone) {
        custPhones.add(String(a.phone).trim());
        custPhones.add(String(a.phone).replace(/\D/g, "").slice(-10));
      }
    });

    const custEmail = cust.email ? String(cust.email).trim().toLowerCase() : "";

    const matchesPhone = custPhones.has(orderPhoneRaw) || (orderPhoneClean.length === 10 && custPhones.has(orderPhoneClean));
    const matchesEmail = orderEmail && custEmail && orderEmail === custEmail;

    if (!matchesPhone && !matchesEmail) {
      return res.status(403).json({ error: "forbidden" });
    }

    res.json(order);
  } catch (err) {
    console.error("Failed to fetch customer order:", err);
    res.status(500).json({ error: "failed_to_fetch_order" });
  }
});

// Verify Cashfree Payment
router.post("/verify-payment", async (req, res) => {
  const { cashfreeOrderId, cashfreePaymentId, cashfreeSignature, orderId, orderAmount } = req.body || {};

  const signatureData = `${cashfreeOrderId}${orderAmount}`;
  const expectedSignature = crypto
    .createHmac("sha256", process.env.CASHFREE_SECRET_KEY)
    .update(signatureData)
    .digest("base64");

  if (expectedSignature === cashfreeSignature) {
    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ error: "order_not_found" });

    try {
      const ids = order.items.map(i => i.product.toString());
      const products = await Product.find({ _id: { $in: ids }, isActive: true });
      for (const it of order.items) {
        const p = products.find(x => x._id.toString() === it.product.toString());
        if (!p) return res.status(400).json({ error: "product_not_found" });
        const qty = Number(it.quantity || 0);
        if (it.variantSku) {
          const v = (p.variants || []).find(v => v.sku === String(it.variantSku));
          if (!v || (v.stock || 0) < qty) return res.status(400).json({ error: "stock_changed" });
        } else if ((p.stock || 0) < qty) {
          return res.status(400).json({ error: "stock_changed" });
        }
      }
    } catch (err) {
      return res.status(400).json({ error: "revalidation_failed" });
    }

    order.paymentStatus = "PAID";
    order.status = "CONFIRMED";
    order.cashfreePaymentId = cashfreePaymentId;
    order.cashfreeSignature = cashfreeSignature;
    await order.save();

    // 4. Finalize order using shared logic
    const finalized = await confirmAndFinalizeOrder(order, cashfreePaymentId, cashfreeSignature);

    res.json({ success: true, message: "payment_verified", order: finalized });
  } else {
    res.status(400).json({ error: "invalid_signature" });
  }
});

// Sync Pending Payment - handles when customer pays on Cashfree or Razorpay and navigates back
router.post("/sync-pending", auth, requireRole("customer"), async (req, res) => {
  const { cashfreeOrderId, razorpayOrderId, gateway } = req.body || {};
  if (!cashfreeOrderId && !razorpayOrderId) return res.status(400).json({ error: "missing_order_id" });

  try {
    const order = await Order.findOne(
      razorpayOrderId ? { razorpayOrderId } : { cashfreeOrderId }
    );
    if (!order) return res.status(404).json({ error: "order_not_found" });

    if (["PAID", "PARTIAL_PAID", "PARTIALLY_PAID"].includes(order.paymentStatus) && order.status === "CONFIRMED") {
      return res.json({ paid: true, orderId: order._id, orderNumber: order.orderNumber });
    }

    const { verifyPaymentForOrder } = await import("../services/paymentGateway.service.js");
    const verifyRes = await verifyPaymentForOrder({
      gateway: gateway || order.paymentGateway || (order.razorpayOrderId ? "RAZORPAY" : "CASHFREE"),
      cashfreeOrderId: order.cashfreeOrderId || cashfreeOrderId,
      razorpayOrderId: order.razorpayOrderId || razorpayOrderId
    });

    if (verifyRes.paid) {
      const finalized = await confirmAndFinalizeOrder(order, {
        gateway: verifyRes.gateway,
        paymentId: verifyRes.paymentId || "",
        signature: verifyRes.signature || ""
      });
      return res.json({ paid: true, orderId: finalized._id, orderNumber: finalized.orderNumber });
    }

    return res.json({ paid: false, status: order.status });
  } catch (e) {
    console.error("[sync-pending] Error:", e);
    return res.status(500).json({ error: "sync_failed" });
  }
});

// Admin Payment Reconciliation status & manual 7-day sweep
router.get("/reconcile-status", auth, requirePermission("orders"), async (req, res) => {
  try {
    const days = Math.max(1, Math.min(30, parseInt(req.query.days) || 7));
    const { getReconciliationStatus } = await import("../services/paymentReconciliation.service.js");
    const status = await getReconciliationStatus({ days });
    res.json(status);
  } catch (e) {
    console.error("[reconcile-status] Error:", e);
    res.status(500).json({ error: "reconcile_status_failed", message: e.message });
  }
});

router.post("/reconcile-payments", auth, requirePermission("orders"), async (req, res) => {
  try {
    const days = Math.max(1, Math.min(30, parseInt(req.body?.days) || 7));
    const limit = Math.max(1, Math.min(500, parseInt(req.body?.limit) || 200));
    const { reconcilePendingPayments } = await import("../services/paymentReconciliation.service.js");
    const summary = await reconcilePendingPayments({
      days,
      limit,
      triggeredBy: `admin:${req.user?.id || "admin"}`
    });
    res.json({ success: true, ...summary });
  } catch (e) {
    console.error("[reconcile-payments] Error:", e);
    res.status(500).json({ error: "reconcile_failed", message: e.message });
  }
});

router.get("/my-orders", async (req, res) => {
  const { phone } = req.query;
  if (!phone) return res.status(400).json({ error: "missing_phone" });
  const cleanPhone = String(phone).replace(/\D/g, "").slice(-10);
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  // Auto-reconcile last 7 days pending orders for this phone (Cashfree & Razorpay)
  try {
    const pending = await Order.find({
      $or: [
        { "customer.phone": phone },
        { "customer.phone": cleanPhone }
      ],
      status: { $in: ["PENDING", "PENDING_PAYMENT"] },
      $and: [
        {
          $or: [
            { cashfreeOrderId: { $exists: true, $ne: "" } },
            { razorpayOrderId: { $exists: true, $ne: "" } }
          ]
        }
      ],
      createdAt: { $gte: sevenDaysAgo }
    }).limit(10);

    const { verifyPaymentForOrder } = await import("../services/paymentGateway.service.js");
    for (const po of pending) {
      try {
        const resVerify = await verifyPaymentForOrder({
          gateway: po.paymentGateway || (po.razorpayOrderId ? "RAZORPAY" : "CASHFREE"),
          cashfreeOrderId: po.cashfreeOrderId,
          razorpayOrderId: po.razorpayOrderId
        });
        if (resVerify.paid) {
          await confirmAndFinalizeOrder(po, {
            gateway: resVerify.gateway,
            paymentId: resVerify.paymentId || "",
            signature: resVerify.signature || ""
          });
        }
      } catch (_) {}
    }
  } catch (recErr) {
    console.warn("[Auto-Reconcile] Error checking pending orders:", recErr.message);
  }

  const items = await Order.find({
    $and: [
      {
        $or: [
          { "customer.phone": phone },
          { "customer.phone": cleanPhone }
        ]
      },
      { paymentStatus: { $ne: "FAILED" } },
      {
        $or: [
          { status: { $nin: ["PENDING", "PENDING_PAYMENT"] } },
          {
            status: { $in: ["PENDING", "PENDING_PAYMENT"] },
            createdAt: { $gte: sevenDaysAgo },
            $or: [
              { cashfreeOrderId: { $exists: true, $ne: "" } },
              { razorpayOrderId: { $exists: true, $ne: "" } }
            ]
          }
        ]
      }
    ]
  }).sort({ createdAt: -1 });
  res.json(items);
});

router.get("/my", auth, requireRole("customer"), async (req, res) => {
  try {
    const cust = await Customer.findById(req.user.id).select("phone email savedAddresses");
    if (!cust) return res.status(404).json({ error: "not_found" });

    const phones = new Set();
    if (cust.phone) {
      phones.add(String(cust.phone).trim());
      const cleaned = String(cust.phone).replace(/\D/g, "").slice(-10);
      if (cleaned.length === 10) phones.add(cleaned);
    }
    (cust.savedAddresses || []).forEach(a => {
      if (a.phone) {
        phones.add(String(a.phone).trim());
        const cleaned = String(a.phone).replace(/\D/g, "").slice(-10);
        if (cleaned.length === 10) phones.add(cleaned);
      }
    });

    const phoneList = Array.from(phones);
    const email = cust.email ? String(cust.email).trim().toLowerCase() : "";

    const orClauses = [
      { "customer.phone": { $in: phoneList } }
    ];
    if (email) {
      orClauses.push({ "customer.email": email });
    }

    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    // Auto-reconcile last 7 days PENDING_PAYMENT orders for this customer (Cashfree & Razorpay)
    try {
      const pending = await Order.find({
        $and: [
          { $or: orClauses },
          {
            $or: [
              { cashfreeOrderId: { $exists: true, $ne: "" } },
              { razorpayOrderId: { $exists: true, $ne: "" } }
            ]
          }
        ],
        status: { $in: ["PENDING", "PENDING_PAYMENT"] },
        createdAt: { $gte: sevenDaysAgo }
      }).limit(10);

      const { verifyPaymentForOrder } = await import("../services/paymentGateway.service.js");
      for (const po of pending) {
        try {
          const resVerify = await verifyPaymentForOrder({
            gateway: po.paymentGateway || (po.razorpayOrderId ? "RAZORPAY" : "CASHFREE"),
            cashfreeOrderId: po.cashfreeOrderId,
            razorpayOrderId: po.razorpayOrderId
          });
          if (resVerify.paid) {
            await confirmAndFinalizeOrder(po, {
              gateway: resVerify.gateway,
              paymentId: resVerify.paymentId || "",
              signature: resVerify.signature || ""
            });
          }
        } catch (_) {}
      }
    } catch (recErr) {
      console.warn("[Auto-Reconcile] Error checking pending orders in /my:", recErr.message);
    }

    const items = await Order.find({
      $and: [
        { $or: orClauses },
        { paymentStatus: { $ne: "FAILED" } },
        {
          $or: [
            { status: { $nin: ["PENDING", "PENDING_PAYMENT"] } },
            {
              status: { $in: ["PENDING", "PENDING_PAYMENT"] },
              createdAt: { $gte: sevenDaysAgo },
              $or: [
                { cashfreeOrderId: { $exists: true, $ne: "" } },
                { razorpayOrderId: { $exists: true, $ne: "" } }
              ]
            }
          ]
        }
      ]
    }).sort({ createdAt: -1 });
    res.json(items);
  } catch (err) {
    console.error("Failed to fetch customer orders list:", err);
    res.status(500).json({ error: "failed_to_fetch_orders" });
  }
});



router.get("/", auth, requirePermission("orders"), async (req, res) => {
  const status = req.query.status;
  const cancelStatus = String(req.query.cancelStatus || "").trim().toUpperCase();
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
  const filter = {};
  if (status) {
    filter.status = status;
  } else {
    filter.status = { $ne: "PENDING_ADMIN_APPROVAL" };
  }
  if (cancelStatus === "ALL_REQUESTS") {
    filter["cancelRequest.status"] = { $in: ["PENDING", "APPROVED", "REJECTED"] };
  } else if (cancelStatus) {
    filter["cancelRequest.status"] = cancelStatus;
  }
  const [items, total, pendingCancelCount] = await Promise.all([
    Order.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
    Order.countDocuments(filter),
    Order.countDocuments({
      "cancelRequest.status": "PENDING",
      status: { $nin: ["CANCELLED", "RETURNED", "DELIVERED", "FULFILLED"] }
    })
  ]);
  res.json({ page, limit, count: items.length, total, pendingCancelCount, items });
});

router.get("/:id", auth, requirePermission("orders"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  const item = await Order.findById(req.params.id);
  if (!item) return res.status(404).json({ error: "not_found" });
  res.json(item);
});

const hasDispatchedShipment = (order) => Boolean(
  order.shipping?.waybill ||
  order.delhiveryWaybill ||
  order.shadowfaxAwb ||
  order.delhiveryOrderId ||
  order.delhiveryAwbNumber ||
  order.shiprocketOrderId ||
  order.shiprocketAwbNumber
);

const computeCancelRefundBreakdown = (order) => {
  const isPaidOrder =
    ["PAID", "PARTIAL_PAID", "PARTIALLY_PAID"].includes(order.paymentStatus) &&
    ["CASHFREE", "RAZORPAY", "COD"].includes(order.paymentMethod);

  if (!isPaidOrder) {
    return { amountPaid: 0, refundAmount: 0, deductionAmount: 0 };
  }

  const amountPaid =
    order.paymentMethod === "COD"
      ? Math.max(0, Number(order.totalEstimate || 0) - Number(order.codDueAmount || 0))
      : Math.max(0, Number(order.totalEstimate || 0));

  // Keep exact 95% refund rule unchanged
  const refundAmount = amountPaid > 0 ? Math.max(0, Math.round((amountPaid * 0.95) * 100) / 100) : 0;
  const deductionAmount = Math.max(0, Math.round((amountPaid - refundAmount) * 100) / 100);
  return { amountPaid, refundAmount, deductionAmount };
};

const executeApprovedCancellation = async (
  order,
  { reason = "", cancelledBy = "admin", actorId = "", actorRole = "admin", adminNote = "" } = {}
) => {
  const finalReason = String(reason || order.cancelRequest?.reason || "Approved by admin").trim();
  const { amountPaid, refundAmount, deductionAmount } = computeCancelRefundBreakdown(order);

  await restoreOrderStock(order, {
    reason: finalReason,
    cancelledBy,
    actorId,
    actorRole
  });

  order.status = "CANCELLED";
  order.cancelRequest = {
    ...(order.cancelRequest?.toObject ? order.cancelRequest.toObject() : (order.cancelRequest || {})),
    status: "APPROVED",
    reason: order.cancelRequest?.reason || finalReason,
    requestedBy: order.cancelRequest?.requestedBy || cancelledBy,
    requestedAt: order.cancelRequest?.requestedAt || new Date(),
    reviewedBy: String(actorId || actorRole || "admin"),
    reviewedAt: new Date(),
    adminNote: String(adminNote || "").trim(),
    estimatedRefundAmount: refundAmount
  };

  if (amountPaid > 0) {
    order.refundAmount = refundAmount;
    order.refundReason = finalReason;
    order.refundStatus = (order.cashfreeOrderId || order.razorpayOrderId) ? "PENDING" : "NONE";
  } else {
    order.refundReason = finalReason;
  }

  await order.save();

  // Reverse seller wallet earnings if order was previously credited
  try {
    const earningTxs = await SellerTransaction.find({ order: order._id, type: "EARNING" });
    for (const tx of earningTxs) {
      if (tx.amount > 0) {
        await Store.findByIdAndUpdate(tx.store, { $inc: { walletPending: -tx.amount } });
        await Store.updateOne({ _id: tx.store, walletPending: { $lt: 0 } }, { $set: { walletPending: 0 } });
        await SellerTransaction.create({
          store: tx.store,
          type: "DEDUCTION",
          amount: tx.amount,
          order: order._id,
          note: `Reversal for cancelled order #${order.orderNumber || order._id.toString().slice(-6).toUpperCase()}`
        });
      }
    }
  } catch (revErr) {
    console.error("Seller wallet reversal failed on order cancellation:", revErr);
  }

  // Trigger gateway 95% refund if online / advance payment was captured
  if (amountPaid > 0 && (order.cashfreeOrderId || order.razorpayOrderId)) {
    try {
      const { refundOrderPayment } = await import("../services/paymentGateway.service.js");
      const refRes = await refundOrderPayment({
        order,
        refundAmount,
        reason: finalReason
      });

      order.refundId = refRes.refundId;
      order.refundStatus = refRes.status || "PENDING";
      if (order.splitDetails?.enabled) {
        order.splitDetails.status = "REVERSED";
      }
      await order.save();
    } catch (refundErr) {
      console.error("Gateway refund failed:", refundErr.response?.data || refundErr.message);
      order.refundStatus = "FAILED";
      await order.save();
      return {
        ok: false,
        refundFailed: true,
        order,
        refundAmount,
        deductionAmount,
        error: refundErr.message
      };
    }
  }

  await AuditLog.create({
    actorId: String(actorId || "admin"),
    actorRole: String(actorRole || "admin"),
    type: "ORDER_CANCEL",
    entityType: "ORDER",
    entityId: order._id.toString(),
    note: `Order cancelled (Admin Approved). Refund amount: ₹${refundAmount.toLocaleString()}, Deduction: ₹${deductionAmount.toLocaleString()}`
  });

  sendCustomerOrderStatusUpdateEmail(order, "CANCELLED", { reason: finalReason }).catch(() => {});
  pushCancelReviewed({ order, approved: true, reason: finalReason, refundAmount }).catch(() => {});

  if (order.store) {
    Store.findById(order.store).then(storeObj => {
      if (storeObj && storeObj.email) {
        sendSellerOrderCancelledAlertEmail(storeObj.email, storeObj.name, order, finalReason).catch(() => {});
      }
    }).catch(() => {});
  }

  return { ok: true, refundFailed: false, order, refundAmount, deductionAmount };
};

// Direct Admin Cancel Order with 5% deduction and auto refund (95%)
router.post("/:id/cancel", auth, requirePermission("orders"), async (req, res) => {
  const { reason, adminNote } = req.body || {};
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });

  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "not_found" });

    if (["CANCELLED", "RETURNED", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "FULFILLED"].includes(order.status)) {
      return res.status(400).json({ error: "cannot_cancel_shipped_order" });
    }

    if (hasDispatchedShipment(order)) {
      return res.status(400).json({ error: "cannot_cancel_shipped_order" });
    }

    if (!["PAID", "PARTIAL_PAID", "PARTIALLY_PAID"].includes(order.paymentStatus) || !["CASHFREE", "RAZORPAY", "COD"].includes(order.paymentMethod)) {
      return res.status(400).json({ error: "cannot_cancel_unpaid_order" });
    }

    const result = await executeApprovedCancellation(order, {
      reason: reason || "Cancelled by admin",
      cancelledBy: "admin",
      actorId: req.user?.id || "",
      actorRole: req.user?.role || "admin",
      adminNote
    });

    if (result.refundFailed) {
      return res.status(500).json({
        error: "order_cancelled_but_refund_failed",
        message: "Order has been cancelled, but refund failed. Please initiate refund manually.",
        order: result.order
      });
    }

    res.json({
      success: true,
      message: "Order cancelled and refund initiated",
      order: result.order,
      refundAmount: result.refundAmount,
      deductionAmount: result.deductionAmount
    });
  } catch (e) {
    console.error("Cancel order error:", e);
    res.status(500).json({ error: "cancel_failed", message: e.message });
  }
});

// Admin approves a customer/seller cancellation request and generates 95% refund
router.post("/:id/cancel-approve", auth, requirePermission("orders"), async (req, res) => {
  const { adminNote, reason } = req.body || {};
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });

  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "not_found" });

    if (["CANCELLED", "RETURNED", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "FULFILLED"].includes(order.status)) {
      return res.status(400).json({ error: "cannot_cancel_shipped_order", message: "Order is already shipped, delivered, or cancelled." });
    }

    if (hasDispatchedShipment(order)) {
      return res.status(400).json({ error: "cannot_cancel_shipped_order", message: "Shipment AWB has already been generated for this order." });
    }

    const result = await executeApprovedCancellation(order, {
      reason: reason || order.cancelRequest?.reason || "Cancellation approved by admin",
      cancelledBy: order.cancelRequest?.requestedBy || "customer",
      actorId: req.user?.id || "",
      actorRole: req.user?.role || "admin",
      adminNote
    });

    if (result.refundFailed) {
      return res.status(500).json({
        error: "order_cancelled_but_refund_failed",
        message: "Cancellation approved and order cancelled, but gateway refund failed. Please retry or process refund manually.",
        order: result.order
      });
    }

    res.json({
      success: true,
      message: result.refundAmount > 0
        ? `Cancellation approved & ₹${result.refundAmount.toLocaleString("en-IN")} (95%) refund initiated!`
        : "Cancellation approved and stock restored.",
      order: result.order,
      refundAmount: result.refundAmount,
      deductionAmount: result.deductionAmount
    });
  } catch (e) {
    console.error("Approve cancel order error:", e);
    res.status(500).json({ error: "cancel_approve_failed", message: e.message });
  }
});

// Admin rejects a customer/seller cancellation request (keeps order active)
router.post("/:id/cancel-reject", auth, requirePermission("orders"), async (req, res) => {
  const { adminNote, reason } = req.body || {};
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });

  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "not_found" });

    if (order.cancelRequest?.status !== "PENDING") {
      return res.status(400).json({ error: "no_pending_cancel_request", message: "No pending cancellation request on this order." });
    }

    const finalAdminNote = String(adminNote || reason || "Cancellation request declined after admin review.").trim();

    order.cancelRequest.status = "REJECTED";
    order.cancelRequest.reviewedBy = String(req.user?.id || req.user?.role || "admin");
    order.cancelRequest.reviewedAt = new Date();
    order.cancelRequest.adminNote = finalAdminNote;
    await order.save();

    await AuditLog.create({
      actorId: String(req.user?.id || "admin"),
      actorRole: String(req.user?.role || "admin"),
      type: "ORDER_CANCEL_REJECTED",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Admin rejected cancellation request. Note: ${finalAdminNote}`
    });

    sendCustomerOrderStatusUpdateEmail(order, "CANCEL_REJECTED", { adminNote: finalAdminNote }).catch(err => {
      console.warn("Failed to send cancel rejected email:", err?.message || err);
    });
    pushCancelReviewed({ order, approved: false, reason: finalAdminNote }).catch(() => {});

    res.json({
      success: true,
      message: "Cancellation request rejected. Order remains active.",
      order
    });
  } catch (e) {
    console.error("Reject cancel order error:", e);
    res.status(500).json({ error: "cancel_reject_failed", message: e.message });
  }
});

// Customer-side order cancellation REQUEST (requires Admin approval before cancel & 95% refund)
router.post("/:id/cancel-customer", auth, requireRole("customer"), async (req, res) => {
  const { reason } = req.body || {};
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });

  try {
    const cust = await Customer.findById(req.user.id).select("phone email savedAddresses");
    if (!cust) return res.status(404).json({ error: "customer_not_found" });

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "order_not_found" });

    const orderPhoneClean = String(order.customer.phone || "").replace(/\D/g, "").slice(-10);
    const orderPhoneRaw = String(order.customer.phone || "").trim();
    const orderEmail = String(order.customer.email || "").trim().toLowerCase();

    const custPhones = new Set();
    if (cust.phone) {
      custPhones.add(String(cust.phone).trim());
      custPhones.add(String(cust.phone).replace(/\D/g, "").slice(-10));
    }
    (cust.savedAddresses || []).forEach(a => {
      if (a.phone) {
        custPhones.add(String(a.phone).trim());
        custPhones.add(String(a.phone).replace(/\D/g, "").slice(-10));
      }
    });

    const custEmail = cust.email ? String(cust.email).trim().toLowerCase() : "";

    const matchesPhone = custPhones.has(orderPhoneRaw) || (orderPhoneClean.length === 10 && custPhones.has(orderPhoneClean));
    const matchesEmail = orderEmail && custEmail && orderEmail === custEmail;

    if (!matchesPhone && !matchesEmail) {
      return res.status(403).json({ error: "forbidden" });
    }

    if (["CANCELLED", "RETURNED", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "FULFILLED"].includes(order.status)) {
      return res.status(400).json({ error: "cannot_cancel_shipped_order" });
    }

    if (hasDispatchedShipment(order)) {
      return res.status(400).json({ error: "cannot_cancel_shipped_order" });
    }

    if (order.cancelRequest?.status === "PENDING") {
      return res.status(400).json({
        error: "cancel_request_already_pending",
        message: "Cancellation request is already submitted and awaiting admin approval."
      });
    }

    const cleanReason = String(reason || "Cancelled by customer").trim();
    const { refundAmount } = computeCancelRefundBreakdown(order);

    order.cancelRequest = {
      status: "PENDING",
      reason: cleanReason,
      requestedBy: "customer",
      requestedById: String(req.user.id || ""),
      requestedAt: new Date(),
      reviewedBy: "",
      reviewedAt: null,
      adminNote: "",
      estimatedRefundAmount: refundAmount
    };
    await order.save();

    await AuditLog.create({
      actorId: req.user.id,
      actorRole: "customer",
      type: "ORDER_CANCEL_REQUEST",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Customer requested order cancellation (pending admin approval). Est. 95% refund: ₹${refundAmount}. Reason: ${cleanReason}`
    });

    try {
      notifyAdmin("new_cancel_request", {
        _id: order._id,
        orderNumber: order.orderNumber,
        customer: order.customer,
        totalEstimate: order.totalEstimate,
        estimatedRefundAmount: refundAmount,
        requestedBy: "customer",
        reason: cleanReason
      });
    } catch {}
    pushCancelRequested({ order, requestedBy: "customer", reason: cleanReason }).catch(() => {});

    res.json({
      success: true,
      pendingApproval: true,
      estimatedRefundAmount: refundAmount,
      message: "Cancellation request submitted for admin approval. Refund (95%) will be generated once approved.",
      order
    });
  } catch (e) {
    console.error("Cancel customer order error:", e);
    res.status(500).json({ error: "cancel_failed", message: e.message });
  }
});

// Customer feedback after delivery
router.post("/:id/feedback", auth, requireRole("customer"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const { rating, comment, tags } = req.body || {};
    const r = Number(rating);
    if (!Number.isFinite(r) || r < 1 || r > 5) {
      return res.status(400).json({ error: "Rating must be between 1 and 5" });
    }

    const Customer = (await import("../models/Customer.js")).default;
    const cust = await Customer.findById(req.user.id).select("phone email savedAddresses");
    if (!cust) return res.status(404).json({ error: "customer_not_found" });

    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "order_not_found" });

    const orderPhoneClean = String(order.customer?.phone || "").replace(/\D/g, "").slice(-10);
    const orderEmail = String(order.customer?.email || "").trim().toLowerCase();

    const allowedPhones = new Set();
    if (cust.phone) allowedPhones.add(String(cust.phone).replace(/\D/g, "").slice(-10));
    (cust.savedAddresses || []).forEach(a => {
      if (a.phone) allowedPhones.add(String(a.phone).replace(/\D/g, "").slice(-10));
    });

    const isOwner = (orderPhoneClean && allowedPhones.has(orderPhoneClean)) || 
                    (orderEmail && cust.email && orderEmail === String(cust.email).trim().toLowerCase());

    if (!isOwner) {
      return res.status(403).json({ error: "unauthorized" });
    }

    if (!["DELIVERED", "FULFILLED"].includes(order.status)) {
      return res.status(400).json({ error: "Feedback can only be submitted after order delivery" });
    }

    if (order.feedbackRating && order.feedbackRating > 0) {
      return res.status(400).json({ error: "Feedback has already been submitted for this order" });
    }

    order.feedbackRating = r;
    order.feedbackComment = typeof comment === "string" ? comment.trim() : "";
    if (Array.isArray(tags)) {
      order.feedbackTags = tags.filter(t => typeof t === "string" && t.trim()).map(t => t.trim());
    }
    order.feedbackAt = new Date();
    await order.save();

    res.json({
      success: true,
      message: "Feedback submitted successfully. Thank you!",
      feedbackRating: order.feedbackRating,
      feedbackComment: order.feedbackComment,
      feedbackTags: order.feedbackTags,
      feedbackAt: order.feedbackAt
    });
  } catch (err) {
    console.error("Order feedback submission error:", err);
    res.status(500).json({ error: "feedback_failed", message: err.message });
  }
});

// Admin status patch
router.patch("/:id/status", auth, requirePermission("orders"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "not_found" });

    order.status = req.body.status;
    if (req.body.status === "CANCELLED" && order.stockDeducted) {
      await restoreOrderStock(order, {
        reason: "Admin updated status to CANCELLED",
        cancelledBy: "admin",
        actorId: req.user?.id || "",
        actorRole: req.user?.role || "admin"
      });
    }
    if (["DELIVERED", "FULFILLED"].includes(req.body.status)) {
      order.paymentStatus = "PAID";
      try {
        await createBillFromData({
          customerData: { phone: order.customer.phone, name: order.customer.name, email: order.customer.email },
          items: order.items.map(it => ({ product: it.product, variantSku: it.variantSku || undefined, quantity: it.quantity })),
          paymentType: order.paymentMethod,
          existingOrderId: order._id
        });
      } catch (err) {}
    }
    await order.save();
    if (["DELIVERED", "FULFILLED"].includes(req.body.status)) {
      await creditSellerWalletForOrder(order._id);
    }
    
    await AuditLog.create({
      actorId: req.user.id,
      actorRole: req.user.role,
      type: "ORDER_STATUS",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Status updated to ${req.body.status}`
    });

    // Notify customer on status update
    sendCustomerOrderStatusUpdateEmail(order, req.body.status).catch(err => {
      console.warn("Failed to send status update email from admin:", err?.message || err);
    });
    pushOrderStatusUpdated(order, req.body.status).catch(() => {});

    // If status is CANCELLED, alert seller not to dispatch
    if (req.body.status === "CANCELLED" && order.store) {
      Store.findById(order.store).then(storeObj => {
        if (storeObj && storeObj.email) {
          sendSellerOrderCancelledAlertEmail(storeObj.email, storeObj.name, order, "Cancelled after verification review").catch(() => {});
        }
      }).catch(() => {});
    }

    res.json(order);
  } catch (err) {
    res.status(500).json({ error: "status_update_failed" });
  }
});

// Admin pack order patch
router.patch("/:id/pack", auth, requirePermission("orders"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "not_found" });

    order.status = "PACKED";
    await order.save();

    await AuditLog.create({
      actorId: req.user.id,
      actorRole: req.user.role,
      type: "ORDER_STATUS",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: "Order marked as Packed"
    });

    sendCustomerOrderStatusUpdateEmail(order, "PACKED").catch(err => {
      console.warn("Failed to send packed email from admin:", err?.message || err);
    });
    pushOrderStatusUpdated(order, "PACKED").catch(() => {});

    res.json(order);
  } catch (err) {
    console.error("Admin pack failed:", err);
    res.status(500).json({ error: "pack_failed", message: err.message });
  }
});

// Admin deliver order patch
router.patch("/:id/deliver", auth, requirePermission("orders"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "not_found" });

    order.status = "DELIVERED";
    order.paymentStatus = "PAID";
    await order.save();
    await creditSellerWalletForOrder(order._id);

    try {
      await createBillFromData({
        customerData: { phone: order.customer.phone, name: order.customer.name, email: order.customer.email },
        items: order.items.map(it => ({ product: it.product, variantSku: it.variantSku || undefined, quantity: it.quantity })),
        paymentType: order.paymentMethod,
        existingOrderId: order._id
      });
    } catch (err) {}

    await AuditLog.create({
      actorId: req.user.id,
      actorRole: req.user.role,
      type: "ORDER_STATUS",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: "Order marked as Delivered"
    });

    sendCustomerOrderStatusUpdateEmail(order, "DELIVERED").catch(err => {
      console.warn("Failed to send delivered email from admin:", err?.message || err);
    });
    pushOrderStatusUpdated(order, "DELIVERED").catch(() => {});

    res.json(order);
  } catch (err) {
    res.status(500).json({ error: "deliver_failed" });
  }
});

// Admin finalize COD
router.patch("/:id/finalize-cod", auth, requirePermission("orders"), async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "not_found" });

    order.paymentStatus = "PAID";
    order.status = "DELIVERED";
    await order.save();
    await creditSellerWalletForOrder(order._id);

    try {
      await createBillFromData({
        customerData: { phone: order.customer.phone, name: order.customer.name, email: order.customer.email },
        items: order.items.map(it => ({ product: it.product, variantSku: it.variantSku || undefined, quantity: it.quantity })),
        paymentType: order.paymentMethod,
        existingOrderId: order._id
      });
    } catch (err) {}

    await AuditLog.create({
      actorId: req.user.id,
      actorRole: req.user.role,
      type: "ORDER_STATUS",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: "COD finalized and marked Delivered"
    });

    res.json(order);
  } catch (err) {
    res.status(500).json({ error: "finalize_cod_failed" });
  }
});

// Unified Admin Shipment Creation (routes through Admin-enabled Delhivery / Shadowfax)
const handleAdminCreateShipment = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "not_found" });
    if (order.cancelRequest?.status === "PENDING") {
      return res.status(400).json({
        error: "cancel_request_pending",
        message: "Cannot create shipment while a cancellation request is pending approval."
      });
    }

    const { createShipmentForOrder } = await import("../services/shippingOrchestrator.service.js");
    const forcedProvider = req.body?.provider || null;
    const result = await createShipmentForOrder(order, {
      forcedProvider,
      actorRole: req.user?.role || "admin",
      actorId: req.user?.id || null
    });

    res.json({
      success: true,
      provider: result.provider,
      waybill: result.waybill,
      trackingUrl: result.trackingUrl
    });
  } catch (err) {
    res.status(500).json({ error: "shipment_creation_failed", message: err.message });
  }
};

router.post("/:id/shipment/create", auth, requirePermission("orders"), handleAdminCreateShipment);
router.post("/:id/delhivery/standard-shipment", auth, requirePermission("orders"), handleAdminCreateShipment);

// Unified Admin Shipping Label PDF (Delhivery or Shadowfax based on order provider)
const handleAdminShipmentLabel = async (req, res) => {
  const waybill = req.params.waybill;
  try {
    const order = await Order.findById(req.params.id).populate("store");
    if (!order) return res.status(404).json({ error: "order_not_found" });

    const { generateOrderLabelBuffer } = await import("../services/shippingOrchestrator.service.js");
    const pdfBuffer = await generateOrderLabelBuffer(order, waybill);
    const providerTag = String(order.shipping?.provider || "courier").toLowerCase();

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename=${providerTag}_${waybill}.pdf`);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error("Admin label generation failed:", err.message);
    res.status(500).json({ error: "label_generation_failed", message: err.message });
  }
};

router.get("/:id/shipment/label/:waybill", auth, requirePermission("orders"), handleAdminShipmentLabel);
router.get("/:id/delhivery/label/:waybill", auth, requirePermission("orders"), handleAdminShipmentLabel);

// Repay for failed payments (supports both Cashfree & Razorpay per Admin settings)
router.post("/:id/repay", auth, requireRole("customer"), async (req, res) => {
  try {
    const { id } = req.params;
    const order = await Order.findById(id).populate("store");
    if (!order) {
      return res.status(404).json({ error: "order_not_found" });
    }
    if (order.paymentStatus !== "FAILED" && order.paymentStatus !== "PENDING") {
      return res.status(400).json({ error: "cannot_repay" });
    }
    const customer = await Customer.findById(req.user.id);
    if (!customer || order.customer.phone !== customer.phone) {
      return res.status(403).json({ error: "forbidden" });
    }

    let advPct = Number(order.codAdvancePercent ?? 10);
    if (order.codAdvancePercent === undefined) {
      try {
        const cfg = await getSystemRoutingConfig();
        advPct = Number(cfg.codAdvancePercent ?? 10);
      } catch {
        advPct = 10;
      }
    }
    const storedAdvance =
      order.paymentMethod === "COD" && Number(order.codDueAmount) > 0 && Number(order.totalEstimate) > Number(order.codDueAmount)
        ? Number((Number(order.totalEstimate) - Number(order.codDueAmount)).toFixed(2))
        : 0;
    const payableNow = order.paymentMethod === "COD"
      ? (storedAdvance > 0 ? storedAdvance : Math.ceil((order.totalEstimate || 0) * (advPct / 100)))
      : order.totalEstimate;

    const { initiatePaymentOrder } = await import("../services/paymentGateway.service.js");
    const gwResult = await initiatePaymentOrder({
      amount: payableNow,
      orderReceipt: `repay_${order._id.toString()}_${Date.now()}`,
      customer: {
        customerId: customer._id.toString(),
        name: order.customer.name,
        email: order.customer.email || "customer@example.com",
        phone: order.customer.phone
      },
      store: order.store,
      storeRevenue: order.storeRevenue || 0,
      adminRevenue: order.adminRevenue || 0,
      paymentMethod: order.paymentMethod === "COD" ? "COD" : "ONLINE"
    });

    order.paymentGateway = gwResult.gateway;
    if (gwResult.gateway === "RAZORPAY") {
      order.razorpayOrderId = gwResult.razorpayOrderId;
    } else {
      order.cashfreeOrderId = gwResult.cashfreeOrderId;
    }
    if (gwResult.splitDetails) {
      order.splitDetails = gwResult.splitDetails;
    }
    order.paymentStatus = "PENDING";
    order.status = "PENDING_PAYMENT";
    await order.save();

    await AuditLog.create({
      actorId: req.user.id,
      actorRole: "customer",
      type: "ORDER_PAYMENT_RETRY",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Retried payment via ${gwResult.gateway}`
    });

    res.json({
      success: true,
      gateway: gwResult.gateway,
      payment_session_id: gwResult.paymentSessionId || null,
      order_id: gwResult.gatewayOrderId,
      razorpayOrderId: gwResult.razorpayOrderId || null,
      razorpayKeyId: gwResult.razorpayKeyId || null,
      amountInPaise: gwResult.amountInPaise || null
    });
  } catch (err) {
    res.status(500).json({ error: "repay_failed", message: err.message });
  }
});

// Update order status
router.put("/:id/status", auth, requireRole(["admin", "seller"]), async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const validStatuses = ["PENDING", "PENDING_PAYMENT", "CONFIRMED", "PROCESSING", "PACKED", "SHIPPED", "OUT_FOR_DELIVERY", "DELIVERED", "CANCELLED", "RETURNED"];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: "invalid_status" });
    }
    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({ error: "order_not_found" });
    }
    // If seller, check if order belongs to their store
    if (req.user.role === "seller") {
      const store = await Store.findOne({ user: req.user.id });
      if (!store || order.store.toString() !== store._id.toString()) {
        return res.status(403).json({ error: "forbidden" });
      }
    }
    order.status = status;
    if (status === "CANCELLED" && order.stockDeducted) {
      await restoreOrderStock(order, {
        reason: `Status changed to CANCELLED by ${req.user.role}`,
        cancelledBy: req.user.role,
        actorId: req.user?.id || "",
        actorRole: req.user?.role || "user"
      });
    }
    await order.save();
    await AuditLog.create({
      actorId: req.user.id,
      actorRole: req.user.role,
      type: "ORDER_STATUS",
      entityType: "ORDER",
      entityId: order._id.toString(),
      note: `Order status changed to ${status}`
    });
    res.json({ success: true, order });
  } catch (err) {
    res.status(500).json({ error: "update_failed" });
  }
});

export default router;
