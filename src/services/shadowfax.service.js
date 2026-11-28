import axios from "axios";

const _sanitize = (s) => String(s || "").trim().replace(/^['"`]+|['"`]+$/g, "").replace(/\/+$/, "");
const base = () => _sanitize(process.env.SHADOWFAX_BASE_URL || "https://dale.staging.shadowfax.in");
const token = () => String(process.env.SHADOWFAX_API_TOKEN || "");
const clientCode = () => String(process.env.SHADOWFAX_CLIENT_CODE || "").trim();

const authHeaders = () => ({
  Authorization: `Token ${token()}`,
  "Content-Type": "application/json",
  ...(clientCode() ? { "X-Client-Code": clientCode() } : {})
});

const DEFAULT_WEIGHT = 0.5;
const DEFAULT_BASE_RATE = 85;
const DEFAULT_PER_KG_RATE = 0;
const DEFAULT_FREE_DELIVERY_ABOVE = 999;
const DEFAULT_COD_MAX_LIMIT = 20000;

export const isShadowfaxConfigured = () => Boolean(base() && token());

/**
 * Check pincode serviceability with Shadowfax
 */
export const checkServiceability = async (pincode) => {
  const b = base();
  if (!b || !token()) {
    return {
      pincode,
      delivery_available: true,
      cod_available: true,
      eta: 3,
      provider: "SHADOWFAX"
    };
  }

  try {
    const url = `${b}/api/v3/clients/serviceability/?service_type=marketplace&pincode=${encodeURIComponent(pincode)}`;
    const { data, status } = await axios.get(url, {
      headers: authHeaders(),
      timeout: 8000,
      validateStatus: () => true
    });

    if (status >= 200 && status < 300 && data) {
      // Handle common Shadowfax response formats
      const item = Array.isArray(data?.data) ? data.data[0] : (data?.data || data);
      const isServiceable =
        item?.is_serviceable ??
        item?.serviceable ??
        item?.delivery_available ??
        (Array.isArray(data?.serviceable_pincodes) ? data.serviceable_pincodes.includes(String(pincode)) : undefined);

      if (typeof isServiceable === "boolean") {
        const codAllowed = item?.is_cod_available ?? item?.cod_available ?? item?.cod ?? isServiceable;
        return {
          pincode,
          delivery_available: isServiceable,
          cod_available: Boolean(codAllowed),
          eta: Number(item?.eta_days || item?.eta || 3),
          provider: "SHADOWFAX"
        };
      }
    }

    // Fallback when staging API format differs or returns non-200
    return {
      pincode,
      delivery_available: false,
      cod_available: false,
      eta: null,
      provider: "SHADOWFAX"
    };
  } catch (err) {
    console.warn("[Shadowfax] Serviceability check error:", err.message);
    return {
      pincode,
      delivery_available: false,
      cod_available: false,
      eta: null,
      provider: "SHADOWFAX"
    };
  }
};

/**
 * Calculate shipping cost using Shadowfax rates
 */
export const calculateShippingCost = async ({ origin, destination, weight, orderAmount, paymentMethod, freeDeliveryAbove }) => {
  const weightKg = Math.max(DEFAULT_WEIGHT, parseFloat(weight) || DEFAULT_WEIGHT);
  const orderAmt = parseFloat(orderAmount) || 0;
  const payment = String(paymentMethod || "").toLowerCase();

  const baseRate = parseFloat(process.env.SHADOWFAX_BASE_RATE) || DEFAULT_BASE_RATE;
  const perKgRate = parseFloat(process.env.SHADOWFAX_PER_KG_RATE) || DEFAULT_PER_KG_RATE;
  const freeDeliveryAboveVal =
    typeof freeDeliveryAbove === "number"
      ? freeDeliveryAbove
      : parseFloat(process.env.FREE_DELIVERY_ABOVE) || DEFAULT_FREE_DELIVERY_ABOVE;
  const codMaxLimit = parseFloat(process.env.COD_MAX_LIMIT) || DEFAULT_COD_MAX_LIMIT;

  let codAvailable = true;
  if (destination) {
    try {
      const svc = await checkServiceability(destination);
      codAvailable = svc.cod_available;
    } catch {}
  }

  let shippingCharge = baseRate + perKgRate * Math.max(0, weightKg - DEFAULT_WEIGHT);
  shippingCharge = Math.max(0, shippingCharge);

  const isFreeDelivery = payment !== "cod" && orderAmt >= freeDeliveryAboveVal;
  const finalDeliveryCharge = isFreeDelivery ? 0 : shippingCharge;

  let codCharge = 0;
  if (payment === "cod") {
    codCharge = Math.min(Math.max(Math.round(orderAmt * 0.05), 40), 100);
  }

  const exceedsCodLimit = orderAmt > codMaxLimit;

  return {
    deliveryCharge: Math.round(finalDeliveryCharge * 100) / 100,
    codCharge: Math.round(codCharge * 100) / 100,
    finalCharge: Math.round((finalDeliveryCharge + codCharge) * 100) / 100,
    codAvailable: codAvailable && !exceedsCodLimit,
    codLimit: codMaxLimit,
    isFreeDelivery,
    selectedCourier: "Shadowfax",
    baseAmt: baseRate,
    weight: weightKg,
    exceedsCodLimit
  };
};

/**
 * Create a forward B2C shipment in Shadowfax
 */
export const createShipment = async (shipmentData) => {
  const b = base();
  if (!b || !token()) {
    throw new Error("Shadowfax not configured. Please set SHADOWFAX_BASE_URL and SHADOWFAX_API_TOKEN");
  }

  const isCod = String(shipmentData.payment_mode || "").toUpperCase() === "COD";
  const weightGrams = Math.max(50, Math.round((Number(shipmentData.weight) || 0.5) * 1000));

  const payload = {
    order_type: "marketplace",
    order_details: {
      client_order_id: String(shipmentData.order_id),
      actual_weight: weightGrams,
      volumetric_weight: weightGrams,
      product_value: Math.max(1, Number(shipmentData.total_amount) || 1),
      payment_mode: isCod ? "COD" : "Prepaid",
      cod_amount: isCod ? Math.max(1, Number(shipmentData.cod_amount) || Number(shipmentData.total_amount) || 1) : 0,
      total_amount: Math.max(1, Number(shipmentData.total_amount) || 1),
      order_service: "regular"
    },
    customer_details: {
      name: shipmentData.name,
      contact: String(shipmentData.phone || "").replace(/\D/g, "").slice(-10),
      address_line_1: shipmentData.address,
      address_line_2: shipmentData.address2 || "",
      city: shipmentData.city,
      state: shipmentData.state,
      pincode: String(shipmentData.pin || shipmentData.pincode).trim(),
      alternate_contact: ""
    },
    pickup_details: {
      name: shipmentData.seller_name || shipmentData.pickup_name || "Warehouse",
      contact: String(shipmentData.seller_phone || shipmentData.pickup_phone || "").replace(/\D/g, "").slice(-10),
      address_line_1: shipmentData.seller_add || shipmentData.pickup_address || "Warehouse",
      city: shipmentData.seller_city || shipmentData.pickup_city || "Bhubaneswar",
      state: shipmentData.seller_state || shipmentData.pickup_state || "Odisha",
      pincode: String(shipmentData.seller_pin || shipmentData.pickup_pin || "751001").trim(),
      warehouse_code: shipmentData.pickup_location || ""
    },
    rts_details: {
      name: shipmentData.return_name || shipmentData.seller_name || "Warehouse",
      contact: String(shipmentData.return_phone || shipmentData.seller_phone || "").replace(/\D/g, "").slice(-10),
      address_line_1: shipmentData.return_add || shipmentData.seller_add || "Warehouse",
      city: shipmentData.return_city || shipmentData.seller_city || "Bhubaneswar",
      state: shipmentData.return_state || shipmentData.seller_state || "Odisha",
      pincode: String(shipmentData.return_pin || shipmentData.seller_pin || "751001").trim()
    },
    product_details: Array.isArray(shipmentData.items) && shipmentData.items.length > 0
      ? shipmentData.items.map((it) => ({
          sku_name: it.name,
          sku_id: it.sku || it.name,
          quantity: Number(it.quantity || it.units || 1),
          price: Number(it.price || it.selling_price || 0),
          hsn_code: it.hsn || "9999"
        }))
      : [
          {
            sku_name: shipmentData.product_desc || "Order Items",
            sku_id: String(shipmentData.order_id),
            quantity: 1,
            price: Math.max(1, Number(shipmentData.total_amount) || 1)
          }
        ]
  };

  const url = `${b}/api/v3/clients/orders/`;
  const { data } = await axios.post(url, payload, {
    headers: authHeaders(),
    timeout: 15000
  });

  const orderNode = data?.data || data;
  const awb =
    orderNode?.awb_number ||
    orderNode?.waybill ||
    orderNode?.sfx_order_id ||
    data?.awb_number ||
    "";

  if (!awb) {
    throw new Error(data?.message || data?.errors?.detail || "Shadowfax did not return an AWB number");
  }

  return {
    success: true,
    waybill: String(awb).trim(),
    awb: String(awb).trim(),
    shadowfaxOrderId: String(orderNode?.sfx_order_id || orderNode?.id || awb),
    trackingUrl: orderNode?.tracking_link || `https://tracker.shadowfax.in/#/track/${awb}`,
    labelUrl: orderNode?.label_url || "",
    raw: data
  };
};

/**
 * Track a shipment via Shadowfax AWB
 */
export const trackShipment = async (awb) => {
  const b = base();
  if (!b || !token()) {
    throw new Error("Shadowfax not configured");
  }
  if (!awb) {
    throw new Error("AWB number is required");
  }

  const cleanAwb = String(awb).trim();
  const url = `${b}/api/v4/clients/orders/${encodeURIComponent(cleanAwb)}/track/`;
  const { data } = await axios.get(url, {
    headers: authHeaders(),
    timeout: 12000
  });

  const trackData = data?.data || data;
  const scans = trackData?.tracking_details || trackData?.scans || [];
  const latestScan = Array.isArray(scans) && scans.length > 0 ? scans[scans.length - 1] : null;

  const rawStatus =
    trackData?.current_status ||
    trackData?.status ||
    latestScan?.status ||
    "Unknown";

  return {
    provider: "SHADOWFAX",
    waybill: cleanAwb,
    status: rawStatus,
    statusCode: trackData?.status_code || latestScan?.status_code || null,
    timestamp: trackData?.updated_at || latestScan?.created_at || latestScan?.timestamp || null,
    location: trackData?.current_location || latestScan?.location || null,
    trackingUrl: `https://tracker.shadowfax.in/#/track/${cleanAwb}`,
    scans,
    raw: data
  };
};

/**
 * Cancel a Shadowfax shipment before pickup
 */
export const cancelShipment = async (awb, reason = "Cancelled by merchant") => {
  const b = base();
  if (!b || !token() || !awb) return null;
  const url = `${b}/api/v3/clients/orders/${encodeURIComponent(awb)}/cancel/`;
  const { data } = await axios.post(url, { request_id: awb, cancel_remarks: reason }, { headers: authHeaders(), timeout: 10000 });
  return data;
};

/**
 * Fetch Shadowfax label PDF/URL if provided by API
 */
export const generateLabel = async (awb) => {
  const b = base();
  if (!b || !token() || !awb) return { success: false };
  try {
    const url = `${b}/api/v3/clients/orders/${encodeURIComponent(awb)}/label/`;
    const resp = await axios.get(url, {
      headers: authHeaders(),
      responseType: "arraybuffer",
      timeout: 12000,
      validateStatus: () => true
    });
    const contentType = String(resp.headers["content-type"] || "");
    if (resp.status >= 200 && resp.status < 300 && contentType.includes("pdf")) {
      return { success: true, pdfBuffer: Buffer.from(resp.data) };
    }
    if (resp.status >= 200 && resp.status < 300 && contentType.includes("json")) {
      const parsed = JSON.parse(Buffer.from(resp.data).toString("utf8"));
      const pdfUrl = parsed?.label_url || parsed?.data?.label_url || parsed?.pdf_url;
      if (pdfUrl) return { success: true, pdfUrl };
    }
  } catch (err) {
    console.warn("[Shadowfax] Label fetch fallback to local PDF:", err.message);
  }
  return { success: false };
};

export default {
  isShadowfaxConfigured,
  checkServiceability,
  calculateShippingCost,
  createShipment,
  trackShipment,
  cancelShipment,
  generateLabel
};
