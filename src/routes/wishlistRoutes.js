import express from "express";
import { auth, requireRole } from "../middleware/auth.js";
import Wishlist from "../models/Wishlist.js";
import Product from "../models/Product.js";

const router = express.Router();

const sanitizeWishlistItems = (items = []) =>
  (Array.isArray(items) ? items : []).filter(
    (item) => item?.product && typeof item.product === "object" && item.product._id && item.product.isActive !== false
  );

router.get("/", auth, requireRole("customer"), async (req, res) => {
  try {
    const wishlist = await Wishlist.findOne({ customer: req.user.id }).populate({
      path: "items.product",
      populate: {
        path: "store",
        select: "storePercentage adminCutPercentage name"
      }
    });
    if (!wishlist) return res.json({ items: [] });

    // Prune orphaned references where the product document was deleted
    const nonNullRefs = (wishlist.items || []).filter((item) => Boolean(item?.product));
    if (nonNullRefs.length !== (wishlist.items || []).length) {
      wishlist.items = nonNullRefs;
      await wishlist.save();
    }

    const validItems = sanitizeWishlistItems(wishlist.items);
    res.json({ ...wishlist.toObject(), items: validItems });
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch wishlist" });
  }
});

router.post("/add", auth, requireRole("customer"), async (req, res) => {
  try {
    const { productId } = req.body;

    if (!productId) {
      return res.status(400).json({ error: "Product ID is required" });
    }

    const product = await Product.findById(productId);
    if (!product || product.isActive === false) {
      return res.status(404).json({ error: "Product not found" });
    }

    let wishlist = await Wishlist.findOne({ customer: req.user.id });

    if (!wishlist) {
      wishlist = new Wishlist({ customer: req.user.id, items: [] });
    }

    wishlist.items = (wishlist.items || []).filter((item) => Boolean(item?.product));
    const existingItem = wishlist.items.find((item) => item.product.toString() === String(productId));
    if (existingItem) {
      await wishlist.populate({
        path: "items.product",
        populate: { path: "store", select: "storePercentage adminCutPercentage name" }
      });
      return res.json({
        message: "Product already in wishlist",
        wishlist: { ...wishlist.toObject(), items: sanitizeWishlistItems(wishlist.items) }
      });
    }

    wishlist.items.push({ product: productId });
    await wishlist.save();
    await wishlist.populate({
      path: "items.product",
      populate: {
        path: "store",
        select: "storePercentage adminCutPercentage name"
      }
    });

    res.json({
      message: "Product added to wishlist",
      wishlist: { ...wishlist.toObject(), items: sanitizeWishlistItems(wishlist.items) }
    });
  } catch (error) {
    res.status(500).json({ error: "Failed to add to wishlist" });
  }
});

router.delete("/remove/:productId", auth, requireRole("customer"), async (req, res) => {
  try {
    const { productId } = req.params;

    let wishlist = await Wishlist.findOne({ customer: req.user.id });
    if (!wishlist) {
      return res.status(404).json({ error: "Wishlist not found" });
    }

    wishlist.items = (wishlist.items || []).filter(
      (item) => item?.product && item.product.toString() !== String(productId)
    );
    await wishlist.save();
    await wishlist.populate({
      path: "items.product",
      populate: {
        path: "store",
        select: "storePercentage adminCutPercentage name"
      }
    });

    res.json({
      message: "Product removed from wishlist",
      wishlist: { ...wishlist.toObject(), items: sanitizeWishlistItems(wishlist.items) }
    });
  } catch (error) {
    res.status(500).json({ error: "Failed to remove from wishlist" });
  }
});

export default router;
