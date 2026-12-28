import mongoose from "mongoose";
import Product from "../models/Product.js";
import Order from "../models/Order.js";
import StockTxn from "../models/StockTxn.js";
import AuditLog from "../models/AuditLog.js";
import { bumpCacheVersion } from "./redis.js";
import { pushLowStockToSeller } from "../services/fcm.service.js";

/**
 * Deducts inventory stock for an order and logs StockTxn entries.
 * Idempotent: If stock is already deducted and force is not specified, skips duplicate deduction.
 * 
 * @param {Object|String} orderOrId - Order document or Order ID
 * @param {Object} options - Optional configuration (e.g. force)
 * @returns {Promise<Boolean>} Whether stock was deducted
 */
export async function deductOrderStock(orderOrId, options = {}) {
  const orderId = orderOrId?._id || orderOrId;
  if (!orderId) return false;

  let order = typeof orderOrId === "object" && orderOrId.items ? orderOrId : await Order.findById(orderId);
  if (!order) return false;

  if (order.stockDeducted && !options.force) {
    console.log(`[Inventory] Stock already deducted for order: ${order.orderNumber || order._id}`);
    return false;
  }

  const items = order.items || [];
  if (items.length === 0) return false;

  const uniqueIds = [...new Set(items.map(x => x.product.toString()))];
  const products = await Product.find({ _id: { $in: uniqueIds } });

  for (const it of items) {
    const qty = Number(it.quantity || 0);
    if (qty <= 0) continue;

    const p = products.find(x => x._id.toString() === it.product.toString()) || await Product.findById(it.product);
    if (!p) continue;

    let before = 0;
    let after = 0;
    let updatedVariant = false;

    if (it.variantSku) {
      const v = (p.variants || []).find(vx => vx.sku === String(it.variantSku));
      before = v ? Number(v.stock || 0) : 0;
      after = Math.max(0, before - qty);

      const res = await Product.updateOne(
        { _id: it.product, "variants.sku": String(it.variantSku) },
        { $inc: { "variants.$.stock": -qty } }
      );
      if (res.modifiedCount > 0) updatedVariant = true;
    }

    if (!updatedVariant) {
      before = Number(p.stock || 0);
      after = Math.max(0, before - qty);
      await Product.updateOne(
        { _id: it.product },
        { $inc: { stock: -qty } }
      );
    }

    // Record StockTxn log for deduction
    try {
      await StockTxn.create({
        product: it.product,
        type: "ORDER",
        quantity: -qty, // negative to show deduction
        before,
        after,
        refType: "ORDER",
        refId: order.orderNumber || order._id.toString(),
        order: order._id,
        note: `Order Deduction #${order.orderNumber || order._id.toString().slice(-6).toUpperCase()}`,
        variantSku: it.variantSku || ""
      });
    } catch (txnErr) {
      console.error("[Inventory] Failed to create StockTxn deduction:", txnErr);
    }

    try {
      await AuditLog.create({
        actorId: order.customer?.phone || "system",
        actorRole: "order",
        type: "STOCK",
        entityType: "PRODUCT",
        entityId: it.product.toString(),
        note: `Stock deducted -${qty} ${it.variantSku ? '(SKU: ' + it.variantSku + ')' : ''} for Order #${order.orderNumber || order._id.toString().slice(-6).toUpperCase()}`,
        before: { stock: before },
        after: { stock: after }
      });
    } catch (_) {}
  }

  // Recalculate parent product total stock from active variants
  for (const id of uniqueIds) {
    const p = await Product.findById(id);
    if (p && p.variants && p.variants.length > 0) {
      const sum = p.variants.filter(v => v.isActive !== false).reduce((s, v) => s + (v.stock || 0), 0);
      p.stock = Math.max(0, sum);
      await p.save();
    }
    if (p && p.store && Number(p.stock || 0) <= 5) {
      pushLowStockToSeller({
        storeId: p.store,
        productId: p._id,
        productName: p.name,
        stock: Number(p.stock || 0)
      }).catch(() => {});
    }
  }

  await bumpCacheVersion("products:grouped");
  await bumpCacheVersion("products:list");

  order.stockDeducted = true;
  await Order.updateOne({ _id: order._id }, { $set: { stockDeducted: true } });
  return true;
}

/**
 * Restores inventory stock for a cancelled/returned order and logs StockTxn entries.
 * Idempotent: If stock is not deducted (or already restored), skips duplicate restoration.
 * 
 * @param {Object|String} orderOrId - Order document or Order ID
 * @param {Object} context - Optional context (reason, cancelledBy, actorId, actorRole)
 * @returns {Promise<Boolean>} Whether stock was restored
 */
export async function restoreOrderStock(orderOrId, context = {}) {
  const orderId = orderOrId?._id || orderOrId;
  if (!orderId) return false;

  let order = typeof orderOrId === "object" && orderOrId.items ? orderOrId : await Order.findById(orderId);
  if (!order) return false;

  // Only restore if stock was actually deducted!
  if (!order.stockDeducted) {
    console.log(`[Inventory] Stock not deducted (or already restored) for order: ${order.orderNumber || order._id}`);
    return false;
  }

  const { reason = "", cancelledBy = "system", actorId = "", actorRole = "" } = context;
  const items = order.items || [];
  if (items.length === 0) {
    order.stockDeducted = false;
    await Order.updateOne({ _id: order._id }, { $set: { stockDeducted: false } });
    return false;
  }

  const uniqueIds = [...new Set(items.map(x => x.product.toString()))];
  const products = await Product.find({ _id: { $in: uniqueIds } });

  for (const item of items) {
    const qty = Number(item.quantity || 0);
    if (qty <= 0) continue;

    const p = products.find(x => x._id.toString() === item.product.toString()) || await Product.findById(item.product);
    if (!p) continue;

    let before = 0;
    let after = 0;
    let restoredVariant = false;

    if (item.variantSku) {
      const v = (p.variants || []).find(vx => vx.sku === String(item.variantSku));
      before = v ? Number(v.stock || 0) : 0;
      after = before + qty;

      const res = await Product.updateOne(
        { _id: item.product, "variants.sku": String(item.variantSku) },
        { $inc: { "variants.$.stock": qty } }
      );
      if (res.modifiedCount > 0) restoredVariant = true;
    }

    if (!restoredVariant) {
      before = Number(p.stock || 0);
      after = before + qty;
      await Product.updateOne(
        { _id: item.product },
        { $inc: { stock: qty } }
      );
    }

    // Record StockTxn log for reversal / restore
    try {
      await StockTxn.create({
        product: item.product,
        type: "RESTORE",
        quantity: qty, // positive to show reversal / restore
        before,
        after,
        refType: "CANCEL",
        refId: order.orderNumber || order._id.toString(),
        order: order._id,
        note: `Order Cancelled Reversal #${order.orderNumber || order._id.toString().slice(-6).toUpperCase()}${reason ? ` (${reason})` : ''}`,
        variantSku: item.variantSku || ""
      });
    } catch (txnErr) {
      console.error("[Inventory] Failed to create StockTxn reversal:", txnErr);
    }

    try {
      await AuditLog.create({
        actorId: actorId || cancelledBy || "system",
        actorRole: actorRole || "system",
        type: "STOCK",
        entityType: "PRODUCT",
        entityId: item.product.toString(),
        note: `Stock restored +${qty} ${item.variantSku ? '(SKU: ' + item.variantSku + ')' : ''} for cancelled Order #${order.orderNumber || order._id.toString().slice(-6).toUpperCase()} (${reason || cancelledBy})`,
        before: { stock: before },
        after: { stock: after }
      });
    } catch (_) {}
  }

  // Recalculate parent product total stock from active variants
  for (const id of uniqueIds) {
    const p = await Product.findById(id);
    if (p && p.variants && p.variants.length > 0) {
      const sum = p.variants.filter(v => v.isActive !== false).reduce((s, v) => s + (v.stock || 0), 0);
      p.stock = Math.max(0, sum);
      await p.save();
    }
    if (p && p.store && Number(p.stock || 0) <= 5) {
      pushLowStockToSeller({
        storeId: p.store,
        productId: p._id,
        productName: p.name,
        stock: Number(p.stock || 0)
      }).catch(() => {});
    }
  }

  await bumpCacheVersion("products:grouped");
  await bumpCacheVersion("products:list");

  order.stockDeducted = false;
  await Order.updateOne({ _id: order._id }, { $set: { stockDeducted: false } });
  return true;
}
