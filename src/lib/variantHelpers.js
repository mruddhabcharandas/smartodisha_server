import mongoose from "mongoose";

/**
 * Normalizes variant attributes into a Mongoose-safe Map (no '.' or leading '$' in keys).
 */
export const sanitizeVariantAttrs = (rawAttrs) => {
  const attrs = new Map();
  if (!rawAttrs || typeof rawAttrs !== "object") return attrs;
  Object.entries(rawAttrs).forEach(([key, val]) => {
    const cleanKey = String(key || "")
      .toLowerCase()
      .trim()
      .replace(/\./g, "")
      .replace(/^\$+/, "");
    const cleanVal = String(val ?? "").trim();
    if (cleanKey && cleanVal) {
      attrs.set(cleanKey, cleanVal);
    }
  });
  return attrs;
};

/**
 * Checks if any existing variant in `variants` has the exact same attribute key-value pairs.
 */
export const hasDuplicateVariantAttrs = (variants = [], attrsMap, excludeVid = null) => {
  const keys = Array.from(attrsMap.keys());
  if (keys.length === 0) return false;
  return (variants || []).some((x) => {
    if (excludeVid && x?._id && x._id.toString() === String(excludeVid)) return false;
    const raw = x?.attributes instanceof Map ? Object.fromEntries(x.attributes) : (x?.attributes || {});
    const xNorm = {};
    Object.entries(raw).forEach(([k, val]) => {
      const ck = String(k || "").toLowerCase().trim().replace(/\./g, "").replace(/^\$+/, "");
      const cv = String(val ?? "").trim().toLowerCase();
      if (ck && cv) xNorm[ck] = cv;
    });
    const xKeys = Object.keys(xNorm);
    if (keys.length !== xKeys.length) return false;
    return keys.every((k) => xNorm[k] === String(attrsMap.get(k) || "").trim().toLowerCase());
  });
};

const isSkuTaken = async ({ Product, candidate, productId, excludeVid = null }) => {
  const orConditions = [
    { sku: candidate, _id: { $ne: productId } },
    { "variants.sku": candidate, _id: { $ne: productId } }
  ];
  if (excludeVid && mongoose.isValidObjectId(excludeVid)) {
    orConditions.push({
      _id: productId,
      variants: { $elemMatch: { sku: candidate, _id: { $ne: new mongoose.Types.ObjectId(excludeVid) } } }
    });
  } else {
    orConditions.push({ _id: productId, "variants.sku": candidate });
  }
  return Boolean(
    await Product.findOne({
      isActive: { $ne: false },
      $or: orConditions
    }).select("_id").lean()
  );
};

/**
 * Validates SKU uniqueness across active products, or auto-resolves a unique SKU when `autoResolve` is enabled.
 */
export const resolveVariantSku = async ({
  Product,
  sku,
  productId,
  excludeVid = null,
  autoResolve = false
}) => {
  const cleanSku = sku ? String(sku).trim() : "";
  if (!cleanSku) return { sku: undefined, conflict: false };

  const taken = await isSkuTaken({ Product, candidate: cleanSku, productId, excludeVid });
  if (!taken) return { sku: cleanSku, conflict: false };

  if (!autoResolve) return { sku: cleanSku, conflict: true };

  const pidTag = String(productId || "").slice(-4).toUpperCase() || "V1";
  const baseWithPid = `${cleanSku}-${pidTag}`;
  if (!(await isSkuTaken({ Product, candidate: baseWithPid, productId, excludeVid }))) {
    return { sku: baseWithPid, conflict: false };
  }

  for (let i = 2; i <= 25; i++) {
    const candidate = `${baseWithPid}-${i}`;
    if (!(await isSkuTaken({ Product, candidate, productId, excludeVid }))) {
      return { sku: candidate, conflict: false };
    }
  }

  const fallback = `${cleanSku}-${Date.now().toString(36).slice(-4).toUpperCase()}`;
  return { sku: fallback, conflict: false };
};

export const safeVariantNumber = (val, fallback = 0) => {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

export const safeVariantMrp = (val) => {
  if (val === undefined || val === null || val === "") return undefined;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};
