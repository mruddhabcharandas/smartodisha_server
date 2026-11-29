import Store from "../models/Store.js";
import mongoose from "mongoose";
import * as delhivery from "../services/delhivery.service.js";
import * as shadowfax from "../services/shadowfax.service.js";
import { getSystemRoutingConfig } from "../services/gatewayConfig.service.js";

// Helper to get store shipping config
export const getStoreShippingConfig = async (storeId) => {
  let config = {
    origin: process.env.DELHIVERY_PICKUP_PINCODE || "360001",
    pickupName: process.env.DELHIVERY_PICKUP_NAME || "Store",
    pickupAddress: process.env.DELHIVERY_PICKUP_ADDRESS || "Address",
    pickupCity: process.env.DELHIVERY_PICKUP_CITY || "City",
    pickupState: process.env.DELHIVERY_PICKUP_STATE || "State",
    pickupPhone: process.env.DELHIVERY_PICKUP_PHONE || "9876543210"
  };

  if (storeId && mongoose.isValidObjectId(storeId)) {
    try {
      const storeObj = await Store.findById(storeId).select("pickupAddress pickupName pickupPhone name phone");
      if (storeObj?.pickupAddress?.pincode) config.origin = storeObj.pickupAddress.pincode;
      if (storeObj?.pickupName || storeObj?.name) config.pickupName = storeObj.pickupName || storeObj.name;
      const addrLine = storeObj?.pickupAddress?.line1 || storeObj?.pickupAddress?.addressLine1;
      if (addrLine) {
        config.pickupAddress = `${addrLine} ${storeObj?.pickupAddress?.line2 || ""}`.trim();
      }
      if (storeObj?.pickupAddress?.city) config.pickupCity = storeObj.pickupAddress.city;
      if (storeObj?.pickupAddress?.state) config.pickupState = storeObj.pickupAddress.state;
      if (storeObj?.pickupPhone || storeObj?.phone) config.pickupPhone = storeObj.pickupPhone || storeObj.phone;
    } catch {}
  }

  return config;
};

// Calculate volumetric weight from dimensions (in cm)
export const calculateVolumetricWeight = (lengthCm, widthCm, heightCm, quantity = 1) => {
  if (!lengthCm || !widthCm || !heightCm) return 0;
  return (lengthCm * widthCm * heightCm) / 5000 * quantity;
};

// Check pincode serviceability across enabled delivery channels in admin priority order
export const checkChannelServiceability = async (pincode) => {
  const cfg = await getSystemRoutingConfig();
  for (const channel of cfg.deliverySequence) {
    try {
      const svc = channel === "SHADOWFAX"
        ? await shadowfax.checkServiceability(pincode)
        : await delhivery.checkServiceability(pincode);

      if (svc?.delivery_available) {
        return {
          ...svc,
          provider: channel,
          selected_courier: channel === "SHADOWFAX" ? "Shadowfax" : "Delhivery"
        };
      }
    } catch (err) {
      console.warn(`[Shipping] ${channel} serviceability error:`, err.message);
    }
  }

  const primary = cfg.deliverySequence[0] || "DELHIVERY";
  return {
    pincode,
    delivery_available: false,
    cod_available: false,
    eta: 3,
    provider: primary,
    selected_courier: primary === "SHADOWFAX" ? "Shadowfax" : "Delhivery"
  };
};

// Resolve courier provider, waybill, and exact courier tracking portal URL for an order
export const resolveOrderTrackingInfo = (order) => {
  const providerRaw = String(
    order?.shipping?.provider ||
    (order?.shadowfaxAwb ? "SHADOWFAX" : order?.delhiveryWaybill ? "DELHIVERY" : "")
  ).toUpperCase();
  const isShadowfax = providerRaw === "SHADOWFAX";
  const waybill =
    order?.shipping?.waybill ||
    (isShadowfax ? order?.shadowfaxAwb : order?.delhiveryWaybill) ||
    order?.delhiveryTracking?.waybill ||
    "";
  const defaultUrl = waybill
    ? (isShadowfax
        ? `https://tracker.shadowfax.in/#/track/${waybill}/Fwd`
        : `https://www.delhivery.com/track/package/${waybill}`)
    : "";
  const savedUrl = String(order?.shipping?.trackingUrl || "").trim();
  // Only trust a saved URL when it points to the right courier AND already embeds the
  // waybill — Shadowfax's generic tracking page otherwise opens blank and asks for manual AWB entry.
  const urlMatchesProvider =
    Boolean(savedUrl) &&
    Boolean(waybill) &&
    savedUrl.includes(String(waybill)) &&
    (isShadowfax ? savedUrl.toLowerCase().includes("shadowfax") : savedUrl.toLowerCase().includes("delhivery"));

  return {
    provider: isShadowfax ? "SHADOWFAX" : "DELHIVERY",
    providerLabel: isShadowfax ? "Shadowfax Express" : "Delhivery Express",
    waybill,
    trackingUrl: urlMatchesProvider ? savedUrl : defaultUrl
  };
};

// Main shared shipping calculation function
export const calculateShippingCost = async ({
  origin,
  dest,
  totalWeightGrams,
  orderAmount,
  paymentMethod, // "CASHFREE" | "RAZORPAY" | "COD"
  products, // array of products with dimensions
  freeDeliveryAbove
}) => {
  let actualWeightKg = totalWeightGrams > 0 ? totalWeightGrams / 1000 : 0.5;
  let volumetricWeightKg = 0;

  if (products && products.length > 0) {
    volumetricWeightKg = products.reduce((total, p) => {
      const qty = p.quantity || 1;
      return total + calculateVolumetricWeight(
        p.length || 10,
        p.width || 10,
        p.height || 10,
        qty
      );
    }, 0);
  }

  const weightKg = Math.max(actualWeightKg, volumetricWeightKg, 0.05);
  const pm = paymentMethod === "COD" ? "cod" : "prepaid";

  const cfg = await getSystemRoutingConfig();
  const primaryChannel = cfg.deliverySequence[0] || "SHADOWFAX";
  const resolvedFreeAbove = typeof freeDeliveryAbove === "number" ? freeDeliveryAbove : cfg.freeDeliveryAbove;

  for (const channel of cfg.deliverySequence) {
    try {
      const res = channel === "SHADOWFAX"
        ? await shadowfax.calculateShippingCost({
            origin,
            destination: dest,
            weight: weightKg,
            orderAmount,
            paymentMethod: pm,
            freeDeliveryAbove: resolvedFreeAbove,
            shadowfaxCodFee: cfg.shadowfaxCodFee
          })
        : await delhivery.calculateShippingCost({
            origin,
            destination: dest,
            weight: weightKg,
            orderAmount,
            paymentMethod: pm,
            freeDeliveryAbove: resolvedFreeAbove,
            codFeePercent: cfg.delhiveryCodFeePercent,
            codFeeMin: cfg.delhiveryCodFeeMin,
            codFeeMax: cfg.delhiveryCodFeeMax
          });

      if (res) {
        return {
          ...res,
          provider: channel,
          codAdvancePercent: cfg.codAdvancePercent
        };
      }
    } catch (err) {
      console.warn(`[Shipping] ${channel} rate calc error:`, err.message);
    }
  }

  const fallbackRes = await (primaryChannel === "SHADOWFAX" ? shadowfax : delhivery).calculateShippingCost({
    origin,
    destination: dest,
    weight: weightKg,
    orderAmount,
    paymentMethod: pm,
    freeDeliveryAbove: resolvedFreeAbove,
    shadowfaxCodFee: cfg.shadowfaxCodFee,
    codFeePercent: cfg.delhiveryCodFeePercent,
    codFeeMin: cfg.delhiveryCodFeeMin,
    codFeeMax: cfg.delhiveryCodFeeMax
  });

  return {
    ...fallbackRes,
    provider: primaryChannel,
    codAdvancePercent: cfg.codAdvancePercent
  };
};
