import express from "express";
import mongoose from "mongoose";
import Order from "../models/Order.js";
import Store from "../models/Store.js";
import Product from "../models/Product.js";
import SystemSetting from "../models/SystemSetting.js";
import { auth, requireRole, requirePermission } from "../middleware/auth.js";
import PDFDocument from "pdfkit";
import { getStoreShippingConfig, calculateShippingCost, checkChannelServiceability } from "../lib/shipping.js";
import * as delhivery from "../services/delhivery.service.js";
import * as shadowfax from "../services/shadowfax.service.js";

const router = express.Router();

const _cache = new Map();
const _now = () => Date.now();
const _putCache = (key, data, ttlMs) => _cache.set(key, { data, expires: _now() + ttlMs });
const _getCache = (key) => {
  const it = _cache.get(key);
  if (!it) return null;
  if (_now() > it.expires) { _cache.delete(key); return null; }
  return it.data;
};

router.get("/check-pincode", async (req, res) => {
  const pincode = String(req.query.pincode || "").trim();
  const orderAmount = Number(req.query.order_amount || 0);

  if (!pincode) return res.status(400).json({ error: "missing_pincode" });

  try {
    const { getSystemRoutingConfig } = await import("../services/gatewayConfig.service.js");
    const cfg = await getSystemRoutingConfig();
    const activeTag = cfg.deliverySequence.join("-");
    const cacheKey = `chk:${activeTag}:${pincode}`;
    const cached = _getCache(cacheKey);

    if (cached && cached.delivery_available) {
      return res.json({
        ...cached,
        cod_available: cached.cod_available && orderAmount <= Number(process.env.COD_MAX_LIMIT || 20000)
      });
    }

    const serviceability = await checkChannelServiceability(pincode);
    const codLimit = Number(process.env.COD_MAX_LIMIT || 20000);
    const provider = serviceability.provider || cfg.deliverySequence[0] || "SHADOWFAX";
    const rate = Number(provider === "SHADOWFAX" ? (process.env.SHADOWFAX_BASE_RATE || 85) : (process.env.DELHIVERY_BASE_RATE || 85));
    const result = {
      pincode,
      delivery_available: serviceability.delivery_available,
      cod_available: serviceability.cod_available && orderAmount <= codLimit,
      cod_limit: codLimit,
      cod_advance_percent: cfg.codAdvancePercent ?? 10,
      eta: serviceability.eta || 3,
      etaStart: new Date(Date.now() + (serviceability.eta || 3) * 24 * 60 * 60 * 1000).toISOString(),
      etaEnd: new Date(Date.now() + ((serviceability.eta || 3) + 2) * 24 * 60 * 60 * 1000).toISOString(),
      rate,
      selected_courier: serviceability.selected_courier || (provider === "SHADOWFAX" ? "Shadowfax" : "Delhivery"),
      provider
    };

    _putCache(cacheKey, result, 6 * 60 * 60 * 1000);
    res.json(result);
  } catch (error) {
    console.error("Serviceability check failed:", error);
    const now = new Date();
    const addDays = (d, n) => { const x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; };
    const codLimit = Number(process.env.COD_MAX_LIMIT || 20000);
    res.status(200).json({
      pincode,
      delivery_available: false,
      cod_available: false,
      cod_limit: codLimit,
      cod_advance_percent: 10,
      eta: 3,
      etaStart: addDays(now, 3).toISOString(),
      etaEnd: addDays(now, 5).toISOString(),
      rate: Number(process.env.SHIPPING_BASE_CHARGE || 85),
      selected_courier: "Courier"
    });
  }
});

router.post("/calculate", async (req, res) => {
  const storeId = req.body.store_id;
  const { origin } = await getStoreShippingConfig(storeId);

  const dest = String(req.body?.destination_pin || "").trim();
  const weightGrams = Number(req.body?.weight || 0);
  const orderAmount = Number(req.body?.order_amount || 0);
  const paymentMethod = String(req.body?.payment_method || "prepaid").toLowerCase();
  const pm = paymentMethod === "cod" ? "COD" : "CASHFREE";
  const products = req.body.products || [];

  try {
    const settings = await SystemSetting.findOne();
    const freeDeliveryAbove = settings?.freeDeliveryAbove ?? Number(process.env.FREE_DELIVERY_ABOVE || 999);

    const shippingInfo = await calculateShippingCost({
      origin,
      dest,
      totalWeightGrams: weightGrams,
      orderAmount,
      paymentMethod: pm,
      products,
      freeDeliveryAbove
    });

    res.json({
      origin,
      destination: dest,
      weight: shippingInfo.weight,
      order_amount: orderAmount,
      payment_method: paymentMethod,
      amount: shippingInfo.baseAmt,
      discount: shippingInfo.isFreeDelivery ? shippingInfo.baseAmt : 0,
      final: shippingInfo.finalCharge,
      label: shippingInfo.finalCharge === 0 && paymentMethod === "prepaid" ? "FREE DELIVERY" : `₹${shippingInfo.finalCharge} Delivery`,
      delivery_charge: shippingInfo.deliveryCharge,
      final_charge: shippingInfo.finalCharge,
      free_delivery_above: freeDeliveryAbove,
      cod_available: shippingInfo.codAvailable,
      cod_charge: shippingInfo.codCharge,
      cod_advance_percent: shippingInfo.codAdvancePercent ?? 10,
      selected_courier: shippingInfo.selectedCourier,
      provider: shippingInfo.provider
    });
  } catch (error) {
    console.error("Shipping calculation failed:", error);
    const settings = await SystemSetting.findOne();
    const freeDeliveryAbove = settings?.freeDeliveryAbove ?? Number(process.env.FREE_DELIVERY_ABOVE || 999);

    const fallbackShippingInfo = await calculateShippingCost({
      origin,
      dest: null,
      totalWeightGrams: weightGrams,
      orderAmount,
      paymentMethod: pm,
      products,
      freeDeliveryAbove
    });

    res.json({
      origin,
      destination: dest,
      weight: fallbackShippingInfo.weight,
      order_amount: orderAmount,
      payment_method: paymentMethod,
      amount: fallbackShippingInfo.baseAmt,
      discount: fallbackShippingInfo.isFreeDelivery ? fallbackShippingInfo.baseAmt : 0,
      final: fallbackShippingInfo.finalCharge,
      label: fallbackShippingInfo.finalCharge === 0 && paymentMethod === "prepaid" ? "FREE DELIVERY" : `₹${fallbackShippingInfo.finalCharge} Delivery`,
      delivery_charge: fallbackShippingInfo.deliveryCharge,
      final_charge: fallbackShippingInfo.finalCharge,
      free_delivery_above: freeDeliveryAbove,
      cod_available: fallbackShippingInfo.codAvailable,
      cod_charge: fallbackShippingInfo.codCharge,
      cod_advance_percent: fallbackShippingInfo.codAdvancePercent ?? 10,
      selected_courier: fallbackShippingInfo.selectedCourier,
      provider: fallbackShippingInfo.provider
    });
  }
});

router.get("/eta", async (req, res) => {
  const storeId = req.query.store_id;
  let origin = String(req.query.origin || process.env.DELHIVERY_PICKUP_PINCODE || process.env.SHIPROCKET_PICKUP_PINCODE || "360001").trim();

  if (storeId && mongoose.isValidObjectId(storeId)) {
    try {
      const store = await Store.findById(storeId);
      if (store?.pickupAddress?.pincode) {
        origin = store.pickupAddress.pincode;
      }
    } catch {}
  }

  const dest = String(req.query.dest || "").trim();
  if (!dest) return res.status(400).json({ error: "missing_params" });

  try {
    const serviceability = await checkChannelServiceability(dest);
    const now = new Date();
    const addDays = (d, n) => { const x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; };
    return res.json({
      origin,
      dest,
      provider: serviceability.provider,
      etaStart: addDays(now, serviceability.eta || 3).toISOString(),
      etaEnd: addDays(now, (serviceability.eta || 3) + 3).toISOString()
    });
  } catch {
    const now = new Date();
    const addDays = (d, n) => { const x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; };
    return res.json({ origin, dest, etaStart: addDays(now, 3).toISOString(), etaEnd: addDays(now, 6).toISOString() });
  }
});

router.post("/estimate", async (req, res) => {
  const { origin, destination, weight } = req.body || {};
  const w = Math.max(0, Number(weight || 0.5));
  const base = Number(process.env.SHIPPING_BASE_CHARGE || 0);
  const perKg = Number(process.env.SHIPPING_PER_KG_CHARGE || 0);
  const minCharge = Number(process.env.SHIPPING_MIN_CHARGE || 85);
  const variable = perKg * w;
  const total = Math.max(minCharge, Math.round((base + variable) * 100) / 100);
  res.json({
    origin: String(origin || ""),
    destination: String(destination || ""),
    weight: w,
    breakdown: { base, perKg, variable, minCharge },
    total
  });
});

// Delhivery specific endpoints for admin
router.post("/delhivery/create", auth, requirePermission("orders"), async (req, res) => {
  const { orderId } = req.body || {};
  if (!mongoose.isValidObjectId(orderId)) return res.status(400).json({ error: "invalid_id" });
  
  const order = await Order.findById(orderId);
  if (!order) return res.status(404).json({ error: "not_found" });
  
  try {
    const productIds = (order.items || []).map(it => it.product);
    const products = await Product.find({ _id: { $in: productIds } });
    const storeIds = [...new Set(products.map(p => p.store?.toString()).filter(Boolean))];
    const mainStoreId = storeIds[0];
    
    let pickupAddress = {
      name: process.env.DELHIVERY_PICKUP_NAME || process.env.SHIPROCKET_PICKUP_NAME || "Warehouse",
      address: process.env.DELHIVERY_PICKUP_ADDRESS || process.env.SHIPROCKET_PICKUP_ADDRESS || "",
      city: process.env.DELHIVERY_PICKUP_CITY || process.env.SHIPROCKET_PICKUP_CITY || "",
      state: process.env.DELHIVERY_PICKUP_STATE || process.env.SHIPROCKET_PICKUP_STATE || "",
      pincode: process.env.DELHIVERY_PICKUP_PINCODE || process.env.SHIPROCKET_PICKUP_PINCODE || "360001",
      phone: process.env.DELHIVERY_PICKUP_PHONE || process.env.SHIPROCKET_PICKUP_PHONE || ""
    };
    
    if (mainStoreId && mongoose.isValidObjectId(mainStoreId)) {
      const store = await Store.findById(mainStoreId);
      if (store) {
        if (store.pickupAddress) {
          pickupAddress = {
            name: store.pickupName || store.name,
            address: `${store.pickupAddress.line1 || ''} ${store.pickupAddress.line2 || ''}`.trim(),
            city: store.pickupAddress.city || '',
            state: store.pickupAddress.state || '',
            pincode: store.pickupAddress.pincode || '',
            phone: store.pickupPhone || store.phone
          };
        }
      }
    }

    let addr = order.shippingAddress || {};
    if (!addr.pincode || !addr.line1) {
      const Customer = (await import("../models/Customer.js")).default;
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

    let totalWeightGrams = 0;
    const orderItems = (order.items || []).map(it => {
      const p = products.find(prod => prod._id.toString() === it.product.toString());
      if (p && p.weight) {
        totalWeightGrams += (p.weight * it.quantity);
      }
      return {
        name: it.name,
        sku: it.variantSku || p?.sku || it.product.toString(),
        units: it.quantity,
        selling_price: it.price,
        discount: 0,
        tax: it.gst || 0,
        hsn: p?.hsnCode || "9999"
      };
    });

    const weightKg = totalWeightGrams > 0 ? (totalWeightGrams / 1000) : 0.5;
    const cleanPhone = String(order.customer.phone || "").replace(/\D/g, "").slice(-10);

    const isCod = order.paymentMethod === 'COD';
    const codDue = Number(order.codDueAmount || 0);
    const totalEst = Number(order.totalEstimate || 0);
    const advPct = Number(order.codAdvancePercent ?? 10);
    const dueFraction = Math.max(0, 1 - advPct / 100);
    const codAmount = isCod
      ? Math.max(1, codDue > 0 ? codDue : (totalEst > 0 ? Math.round(totalEst * dueFraction) : 1))
      : 0;
    const finalTotalAmount = Math.max(1, totalEst > 0 ? totalEst : (codAmount || 1));

    // Create Delhivery shipment
    const shipmentData = {
      format: "json",
      data: {
        shipments: [
          {
            add: addr.line1,
            address2: addr.line2 || '',
            city: addr.city,
            country: "India",
            name: order.customer.name,
            phone: cleanPhone,
            pin: addr.pincode,
            state: addr.state,
            order: order._id.toString(),
            payment_mode: isCod ? 'COD' : 'Pre-paid',
            shipping_mode: 'Surface',
            return_name: pickupAddress.name,
            return_address: pickupAddress.address,
            return_city: pickupAddress.city,
            return_pin: pickupAddress.pincode,
            return_state: pickupAddress.state,
            return_phone: pickupAddress.phone,
            products_desc: orderItems.map(i => i.name).join(', '),
            order_date: new Date().toISOString().split('T')[0],
            total_amount: finalTotalAmount,
            seller_name: pickupAddress.name,
            seller_add: pickupAddress.address,
            seller_city: pickupAddress.city,
            seller_pin: pickupAddress.pincode,
            seller_state: pickupAddress.state,
            seller_phone: pickupAddress.phone,
            seller_gst_tin: process.env.COMPANY_GST || '',
            ewaybill_no: '',
            ewaybill_date: '',
            ewaybill_validity: '',
            ewaybill_value: 0,
            products: orderItems.map(item => ({
              name: item.name,
              sku: item.sku,
              qty: item.units,
              selling_price: item.selling_price,
              discount: item.discount,
              tax: item.tax,
              hsn: item.hsn
            }))
          }
        ]
      }
    };

    if (isCod) {
      shipmentData.data.shipments[0].cod_amount = codAmount;
      shipmentData.data.shipments[0].total_amount = finalTotalAmount;
    }

    let result = null;
    let waybill = '';
    try {
      result = await delhivery.createShipment(shipmentData);
      waybill = result?.waybill || result?.packages?.[0]?.waybill || result?.packages?.[0]?.wbn || result?.shipments?.[0]?.waybill || result?.upload_wbn || '';
    } catch (createErr) {
      console.warn("Admin Delhivery createShipment error:", createErr.message);
      const errStr = String(createErr.message || "");
      const wbnMatch = errStr.match(/\b\d{12,14}\b/);
      if (wbnMatch) {
        waybill = wbnMatch[0];
      } else if (/already\s*exist|duplicate/i.test(errStr)) {
        const existing = await delhivery.getShipmentByOrderId(order._id.toString()) || (order.orderNumber ? await delhivery.getShipmentByOrderId(order.orderNumber) : null);
        if (existing?.waybill) {
          waybill = existing.waybill;
        }
      }
      if (!waybill) throw createErr;
    }

    if (!waybill) {
      const existing = await delhivery.getShipmentByOrderId(order._id.toString()) || (order.orderNumber ? await delhivery.getShipmentByOrderId(order.orderNumber) : null);
      if (existing?.waybill) {
        waybill = existing.waybill;
      }
    }
    
    const trackingUrl = `https://www.delhivery.com/track/package/${waybill}`;
    const status = 'Manifested';

    order.shipping = { provider: 'DELHIVERY', waybill, status, trackingUrl };
    order.delhiveryWaybill = waybill;
    order.shipment_status = status;
    order.shippingAddress = addr;
    order.status = 'SHIPPED';
    await order.save();

    try {
      const { notifyAdmin } = await import("../lib/socket.js");
      notifyAdmin("order_status_updated", {
        orderId: order._id,
        orderNumber: order.orderNumber,
        status: "SHIPPED",
        delhiveryStatus: status,
        waybill
      });
    } catch {}

    res.json({ waybill, trackingUrl, status, orderStatus: order.status });
  } catch (error) {
    console.error("Delhivery shipment creation failed:", error);
    res.status(502).json({ error: "shipment_creation_failed" });
  }
});

router.get("/delhivery/track/:waybill", async (req, res) => {
  const waybill = req.params.waybill;
  try {
    const result = await delhivery.trackShipment(waybill);
    
    // Auto-update order status in database directly from Delhivery
    if (result && result.status && result.status !== "Not Found" && result.status !== "Unknown") {
      const order = await Order.findOne({
        $or: [{ "shipping.waybill": waybill }, { delhiveryWaybill: waybill }]
      });
      if (order) {
        const { updateOrderWithDelhiveryStatus } = await import("../services/delhiveryTrackingSync.js");
        await updateOrderWithDelhiveryStatus(order, result.status, {
          waybill,
          location: result.location,
          timestamp: result.timestamp,
          statusCode: result.statusCode
        });
      }
    }

    res.json(result);
  } catch (err) {
    res.json({ waybill, status: "In Transit", last_update: new Date().toISOString() });
  }
});

// Unified & Shadowfax shipment create
router.post("/shipment/create", auth, requirePermission("orders"), async (req, res) => {
  const { orderId, provider } = req.body || {};
  if (!mongoose.isValidObjectId(orderId)) return res.status(400).json({ error: "invalid_id" });
  try {
    const { createShipmentForOrder } = await import("../services/shippingOrchestrator.service.js");
    const result = await createShipmentForOrder(orderId, {
      forcedProvider: provider || null,
      actorRole: req.user?.role || "admin",
      actorId: req.user?.id || null
    });
    res.json({
      success: true,
      provider: result.provider,
      waybill: result.waybill,
      trackingUrl: result.trackingUrl,
      status: result.status,
      orderStatus: result.order?.status
    });
  } catch (err) {
    res.status(502).json({ error: "shipment_creation_failed", message: err.message });
  }
});

router.post("/shadowfax/create", auth, requirePermission("orders"), async (req, res) => {
  const { orderId } = req.body || {};
  if (!mongoose.isValidObjectId(orderId)) return res.status(400).json({ error: "invalid_id" });
  try {
    const { createShipmentForOrder } = await import("../services/shippingOrchestrator.service.js");
    const result = await createShipmentForOrder(orderId, {
      forcedProvider: "SHADOWFAX",
      actorRole: req.user?.role || "admin",
      actorId: req.user?.id || null
    });
    res.json({
      success: true,
      provider: "SHADOWFAX",
      waybill: result.waybill,
      trackingUrl: result.trackingUrl,
      status: result.status,
      orderStatus: result.order?.status
    });
  } catch (err) {
    res.status(502).json({ error: "shipment_creation_failed", message: err.message });
  }
});

router.get("/shadowfax/track/:awb", async (req, res) => {
  const awb = req.params.awb;
  try {
    const result = await shadowfax.trackShipment(awb);
    if (result && result.status && result.status !== "Not Found" && result.status !== "Unknown") {
      const order = await Order.findOne({
        $or: [{ "shipping.waybill": awb }, { shadowfaxAwb: awb }]
      });
      if (order) {
        const { updateOrderWithCourierStatus } = await import("../services/delhiveryTrackingSync.js");
        await updateOrderWithCourierStatus(order, result.status, {
          provider: "SHADOWFAX",
          waybill: awb,
          location: result.location,
          timestamp: result.timestamp,
          statusCode: result.statusCode
        });
      }
    }
    res.json(result);
  } catch (err) {
    res.json({ provider: "SHADOWFAX", waybill: awb, status: "In Transit", last_update: new Date().toISOString() });
  }
});

// Admin/Seller: Sync single order directly from its assigned courier (Delhivery or Shadowfax)
const handleSyncSingleOrder = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "invalid_id" });
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "order_not_found" });

    const { syncOrderCourierStatus } = await import("../services/delhiveryTrackingSync.js");
    const syncRes = await syncOrderCourierStatus(order);
    res.json(syncRes);
  } catch (err) {
    console.error("Shipment sync order failed:", err);
    res.status(500).json({ error: "sync_failed", message: err.message });
  }
};

router.post("/shipment/sync/:id", auth, requireRole(["admin", "seller"]), handleSyncSingleOrder);
router.post("/shadowfax/sync/:id", auth, requireRole(["admin", "seller"]), handleSyncSingleOrder);
router.post("/delhivery/sync/:id", auth, requireRole(["admin", "seller"]), handleSyncSingleOrder);

// Admin/Seller: Sync all active shipments (both Delhivery & Shadowfax)
const handleSyncAllOrders = async (req, res) => {
  try {
    const { syncAllActiveShipments } = await import("../services/delhiveryTrackingSync.js");
    const result = await syncAllActiveShipments();
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("Shipment sync all failed:", err);
    res.status(500).json({ error: "sync_all_failed", message: err.message });
  }
};

router.post("/shipment/sync-all", auth, requireRole(["admin", "seller"]), handleSyncAllOrders);
router.post("/shadowfax/sync-all", auth, requireRole(["admin", "seller"]), handleSyncAllOrders);
router.post("/delhivery/sync-all", auth, requireRole(["admin", "seller"]), handleSyncAllOrders);

// Webhook endpoint for Delhivery push notifications
router.post("/delhivery/webhook", async (req, res) => {
  try {
    const payload = req.body;
    console.log("[Delhivery Webhook] Received update:", JSON.stringify(payload, null, 2));

    const { updateOrderWithDelhiveryStatus } = await import("../services/delhiveryTrackingSync.js");

    let items = [];
    if (Array.isArray(payload)) {
      items = payload;
    } else if (Array.isArray(payload?.ShipmentData)) {
      items = payload.ShipmentData.map(s => s.Shipment || s);
    } else if (Array.isArray(payload?.shipments)) {
      items = payload.shipments;
    } else if (payload) {
      items = [payload];
    }

    let updatedCount = 0;

    for (const item of items) {
      const waybill = item.waybill || item.Waybill || item.awb || item.AWB || item.wbn;
      const orderRef = item.order || item.Order || item.order_id || item.orderId;
      
      let rawStatus = "";
      if (typeof item.status === "string") rawStatus = item.status;
      else if (typeof item.Status === "string") rawStatus = item.Status;
      else if (item.Status?.Status) rawStatus = item.Status.Status;
      else if (item.Status?.Instructions) rawStatus = item.Status.Instructions;
      else if (item.CurrentStatus) rawStatus = item.CurrentStatus;
      else if (item.status?.status) rawStatus = item.status.status;

      if (!waybill && !orderRef) continue;

      const filter = [];
      if (waybill) {
        filter.push({ "shipping.waybill": waybill });
        filter.push({ delhiveryWaybill: waybill });
      }
      if (orderRef && mongoose.isValidObjectId(orderRef)) {
        filter.push({ _id: orderRef });
      }
      if (orderRef) {
        filter.push({ orderNumber: orderRef });
      }

      const order = await Order.findOne({ $or: filter });
      if (order && rawStatus) {
        const syncRes = await updateOrderWithDelhiveryStatus(order, rawStatus, {
          waybill: waybill || order.shipping?.waybill,
          location: item.location || item.StatusLocation,
          timestamp: item.timestamp || item.StatusDateTime
        });
        if (syncRes.hasChanged) updatedCount++;
      }
    }

    res.status(200).json({ success: true, processed: items.length, updated: updatedCount });
  } catch (err) {
    console.error("[Delhivery Webhook] Error:", err);
    res.status(400).json({ error: "webhook_processing_failed", message: err.message });
  }
});


router.get("/delhivery/label/:waybill", auth, requireRole(["admin", "seller"]), async (req, res) => {
  const waybill = req.params.waybill;
  const order = await Order.findOne({ "shipping.waybill": waybill });
  
  if (!order) {
    return res.status(404).json({ error: "order_not_found" });
  }
  
  // Check access if seller
  if (req.user.role === "seller") {
    const store = await Store.findOne({ user: req.user.id });
    if (!store || order.store.toString() !== store._id.toString()) {
      return res.status(403).json({ error: "forbidden" });
    }
  }

  try {
    const labelData = await delhivery.generateLabel(waybill);
    if (labelData?.success) {
      if (labelData.format === "html" && labelData.html) {
        res.setHeader("Content-Type", "text/html");
        return res.send(labelData.html);
      }

      if (labelData.pdfBuffer) {
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `inline; filename=label_${waybill}.pdf`);
        return res.send(labelData.pdfBuffer);
      }

      const pdfUrl = labelData?.pdfUrl || labelData?.pdf_url || labelData?.data?.pdf_url || labelData?.data?.packages?.[0]?.pdf_url;
      if (pdfUrl) {
        const fetch = (await import('node-fetch')).default;
        const pdfRes = await fetch(pdfUrl);
        const pdfBuffer = await pdfRes.buffer();
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `inline; filename=label_${waybill}.pdf`);
        return res.send(pdfBuffer);
      }
    }
    
    // Fallback to custom PDF
    generateFallbackLabel(res, order, waybill);
  } catch (error) {
    console.error("Delhivery label generation failed:", error);
    generateFallbackLabel(res, order, waybill);
  }
});

function generateFallbackLabel(res, order, waybill) {
  const doc = new PDFDocument({ margin: 24, size: "A6" });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename=label_${waybill}.pdf`);
  doc.pipe(res);
  
  doc.fontSize(16).text("Shipping Label", { align: "center" });
  doc.moveDown(0.5);
  doc.fontSize(12).text(`Waybill: ${waybill}`);
  doc.moveDown(0.5);
  doc.fontSize(12).text(`Name: ${order.customer?.name || ""}`);
  doc.fontSize(10).text(`Phone: ${order.customer?.phone || ""}`);
  const addr = order.shippingAddress || {};
  const line1 = [addr.line1, addr.line2].filter(Boolean).join(", ");
  doc.moveDown(0.5);
  doc.fontSize(10).text(line1);
  doc.fontSize(10).text(`${addr.city || ""}, ${addr.state || ""} - ${addr.pincode || ""}`);
  doc.moveDown(0.5);
  doc.fontSize(10).text(`Items: ${order.items?.length || 0}`);
  doc.fontSize(12).text(`Amount: ₹${Number(order.totalEstimate || 0).toLocaleString("en-IN")}`);
  doc.end();
}

// Get tracking info for order (always uses the exact courier platform the order shipped on)
router.get("/track/:orderId", auth, requireRole(["admin", "seller", "customer", "store"]), async (req, res) => {
  try {
    const order = await Order.findById(req.params.orderId);
    if (!order) {
      return res.status(404).json({ error: "order_not_found" });
    }
    if (req.user.role === "seller" || req.user.role === "store") {
      const storeId = req.user.id;
      if (order.store?.toString() !== String(storeId)) {
        const store = await Store.findOne({ user: req.user.id });
        if (!store || order.store?.toString() !== store._id.toString()) {
          return res.status(403).json({ error: "forbidden" });
        }
      }
    } else if (req.user.role === "customer") {
      const Customer = (await import("../models/Customer.js")).default;
      const customer = await Customer.findById(req.user.id) || await Customer.findOne({ user: req.user.id });
      const cleanOrderPhone = String(order.customer?.phone || "").replace(/\D/g, "").slice(-10);
      const cleanCustPhone = String(customer?.phone || "").replace(/\D/g, "").slice(-10);
      if (!customer || (cleanOrderPhone && cleanCustPhone && cleanOrderPhone !== cleanCustPhone)) {
        return res.status(403).json({ error: "forbidden" });
      }
    }

    const { trackOrderShipment } = await import("../services/shippingOrchestrator.service.js");
    const trackingData = await trackOrderShipment(order);
    res.json({ tracking: trackingData, order });
  } catch (e) {
    console.error("Track error:", e);
    res.status(500).json({ error: "track_failed" });
  }
});

export default router;
