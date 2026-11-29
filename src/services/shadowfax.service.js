import axios from "axios";

const _sanitize = (s) => String(s || "").trim().replace(/^['"`]+|['"`]+$/g, "").replace(/\/+$/, "");
const rootBase = () => _sanitize(process.env.SHADOWFAX_BASE_URL || "https://dale.staging.shadowfax.in").replace(/\/api$/i, "");
const apiBase = () => `${rootBase()}/api`;
const token = () => String(process.env.SHADOWFAX_API_TOKEN || "").trim();
const clientCode = () => String(process.env.SHADOWFAX_CLIENT_CODE || "").trim();

const authHeaders = () => ({
  Authorization: `Token ${token()}`,
  "Content-Type": "application/json",
  ...(clientCode() ? { "X-Client-Code": clientCode() } : {})
});

const DEFAULT_WEIGHT = 0.5;
const DEFAULT_BASE_RATE = 85;
const DEFAULT_FREE_DELIVERY_ABOVE = 999;
const DEFAULT_COD_MAX_LIMIT = 20000;
const DEFAULT_SHADOWFAX_COD_FEE = 9;

export const isShadowfaxConfigured = () => Boolean(rootBase() && token());

const getFallbackServiceability = (pincode, available = true) => ({
  pincode,
  delivery_available: available,
  cod_available: available,
  eta: available ? 3 : null,
  provider: "SHADOWFAX"
});

const parseServiceabilityPayload = (data, cleanPin) => {
  // Official Shadowfax v1 format: [{ code: 560034, services: ["Regular", "Surface"] }]
  const list = Array.isArray(data)
    ? data
    : (Array.isArray(data?.data) ? data.data : (Array.isArray(data?.results) ? data.results : null));
  if (list) {
    if (list.length === 0) {
      return { recognized: true, serviceable: false, codAvailable: false, services: [] };
    }

    const toPin = (v) => String(v ?? "").replace(/\D/g, "").slice(0, 6);
    const matched = list.find((item) => toPin(item?.code ?? item?.pincode) === cleanPin);

    // Requested pincode is not part of the returned serviceable set → genuinely unserviceable
    if (!matched) {
      return { recognized: true, serviceable: false, codAvailable: false, services: [] };
    }

    const services = Array.isArray(matched.services)
      ? matched.services
      : (matched.services ? [matched.services] : []);
    const legacyBool =
      matched?.is_serviceable ??
      matched?.serviceable ??
      matched?.delivery_available;
    // A pincode present in the serviceable list is serviceable even if the tier list is empty
    const serviceable = typeof legacyBool === "boolean" ? legacyBool : true;
    const codAllowed = matched?.is_cod_available ?? matched?.cod_available ?? matched?.cod ?? serviceable;
    return {
      recognized: true,
      serviceable,
      codAvailable: Boolean(codAllowed),
      services,
      eta: Number(matched?.eta_days || matched?.eta || 3)
    };
  }

  // Legacy object format fallback
  if (data && typeof data === "object") {
    if (Array.isArray(data.serviceable_pincodes)) {
      const ok = data.serviceable_pincodes.map(String).includes(cleanPin);
      return { recognized: true, serviceable: ok, codAvailable: ok, eta: 3 };
    }
    const item = data.data && !Array.isArray(data.data) ? data.data : data;
    const legacyBool = item?.is_serviceable ?? item?.serviceable ?? item?.delivery_available;
    if (typeof legacyBool === "boolean") {
      const codAllowed = item?.is_cod_available ?? item?.cod_available ?? item?.cod ?? legacyBool;
      return {
        recognized: true,
        serviceable: legacyBool,
        codAvailable: Boolean(codAllowed),
        eta: Number(item?.eta_days || item?.eta || 3)
      };
    }
  }

  return { recognized: false };
};

/**
 * Check pincode serviceability with Shadowfax (v1/clients/serviceability)
 * Uses Delhivery-style safe fallback when token is missing, API fails, or response shape is unrecognized.
 */
export const checkServiceability = async (pincode) => {
  const cleanPin = String(pincode || "").replace(/\D/g, "").slice(0, 6);
  if (cleanPin.length !== 6) {
    return getFallbackServiceability(pincode, false);
  }

  const baseApi = apiBase();
  if (!baseApi || !token()) {
    return getFallbackServiceability(cleanPin, true);
  }

  // Shadowfax supports service types like "marketplace" and "regular" (see Forward Logistics docs).
  const servicesToQuery = ["marketplace", "regular"];
  try {
    let anyRecognizedFailure = false;

    for (const svcType of servicesToQuery) {
      const url = `${baseApi}/v1/clients/serviceability/?service=${encodeURIComponent(svcType)}&pincodes=${encodeURIComponent(cleanPin)}`;
      const { data, status } = await axios.get(url, {
        headers: authHeaders(),
        timeout: 8000,
        validateStatus: () => true
      });

      if (status >= 200 && status < 300 && data !== undefined) {
        const parsed = parseServiceabilityPayload(data, cleanPin);
        if (parsed.recognized) {
          if (parsed.serviceable) {
            return {
              pincode: cleanPin,
              delivery_available: true,
              cod_available: parsed.codAvailable !== false,
              eta: parsed.eta || 3,
              services: parsed.services || [],
              provider: "SHADOWFAX"
            };
          }
          anyRecognizedFailure = true;
          continue;
        }
        console.warn(`[Shadowfax] Unrecognized serviceability payload for ${cleanPin}, using fallback:`, JSON.stringify(data).slice(0, 200));
        return getFallbackServiceability(cleanPin, true);
      }

      console.warn(`[Shadowfax] Serviceability API ${svcType} returned HTTP ${status}, trying next service type`);
      continue;
    }

    if (anyRecognizedFailure) {
      return getFallbackServiceability(cleanPin, false);
    }
    return getFallbackServiceability(cleanPin, true);
  } catch (err) {
    console.warn("[Shadowfax] Serviceability check failed, using fallback:", err.message);
    return getFallbackServiceability(cleanPin, true);
  }
};

/**
 * Fetch the real Shadowfax shipping rate for an origin → destination pincode pair
 * via the Rate Calculator API (POST /api/v1/clients/rate_calculator/).
 * Returns { zone, shippingRate, gst, total } or null when no rate is available.
 */
export const getShippingRate = async ({ origin, destination, weight } = {}) => {
  const baseApi = apiBase();
  if (!baseApi || !token()) return null;

  const originPin = String(origin || "").replace(/\D/g, "").slice(0, 6);
  const destPin = String(destination || "").replace(/\D/g, "").slice(0, 6);
  if (originPin.length !== 6 || destPin.length !== 6) return null;

  const weightKg = Math.max(DEFAULT_WEIGHT, parseFloat(weight) || DEFAULT_WEIGHT);

  try {
    const { data, status } = await axios.post(
      `${baseApi}/v1/clients/rate_calculator/`,
      {
        origin_pincode: Number(originPin),
        destination_pincode: Number(destPin),
        weight: weightKg,
        service: "forward"
      },
      { headers: authHeaders(), timeout: 8000, validateStatus: () => true }
    );

    if (
      status >= 200 &&
      status < 300 &&
      data &&
      String(data.message || "").toLowerCase() === "success" &&
      data.shipping_rate != null
    ) {
      const shippingRate = Number(data.shipping_rate);
      const gst = Number(data.gst);
      if (Number.isFinite(shippingRate) && shippingRate >= 0) {
        const safeGst = Number.isFinite(gst) ? gst : 0;
        return {
          zone: data.zone ?? null,
          shippingRate,
          gst: safeGst,
          total: Math.round((shippingRate + safeGst) * 100) / 100
        };
      }
    }
    return null;
  } catch (err) {
    console.warn("[Shadowfax] Rate calculator failed:", err.message);
    return null;
  }
};

/**
 * Calculate shipping cost using the live Shadowfax rate.
 * Delivery charge comes from the Shadowfax Rate Calculator (no env base pricing).
 * COD handling fee remains admin-managed (flat, default ₹9).
 */
export const calculateShippingCost = async ({
  origin,
  destination,
  weight,
  orderAmount,
  paymentMethod,
  freeDeliveryAbove,
  shadowfaxCodFee
}) => {
  const weightKg = Math.max(DEFAULT_WEIGHT, parseFloat(weight) || DEFAULT_WEIGHT);
  const orderAmt = parseFloat(orderAmount) || 0;
  const payment = String(paymentMethod || "").toLowerCase();

  const freeDeliveryAboveVal =
    typeof freeDeliveryAbove === "number"
      ? freeDeliveryAbove
      : parseFloat(process.env.FREE_DELIVERY_ABOVE) || DEFAULT_FREE_DELIVERY_ABOVE;
  const codMaxLimit = parseFloat(process.env.COD_MAX_LIMIT) || DEFAULT_COD_MAX_LIMIT;
  const configuredCodFee =
    typeof shadowfaxCodFee === "number" && !Number.isNaN(shadowfaxCodFee)
      ? shadowfaxCodFee
      : DEFAULT_SHADOWFAX_COD_FEE;

  let codAvailable = true;
  if (destination) {
    try {
      const svc = await checkServiceability(destination);
      codAvailable = svc.cod_available;
    } catch {}
  }

  // Delivery charge is whatever Shadowfax quotes for this pincode pair.
  const rate = await getShippingRate({ origin, destination, weight: weightKg });
  // Safety default only when the rate API is unreachable / pair has no quote,
  // so checkout never breaks. Never used while Shadowfax returns a rate.
  let shippingCharge = rate ? rate.total : DEFAULT_BASE_RATE;
  shippingCharge = Math.max(0, shippingCharge);

  const isFreeDelivery = payment !== "cod" && orderAmt >= freeDeliveryAboveVal;
  const finalDeliveryCharge = isFreeDelivery ? 0 : shippingCharge;

  const codCharge = payment === "cod" ? Math.max(0, configuredCodFee) : 0;
  const exceedsCodLimit = orderAmt > codMaxLimit;

  const roundedDeliveryCharge = Math.ceil(Math.max(0, finalDeliveryCharge));
  const roundedCodCharge = Math.ceil(Math.max(0, codCharge));
  const roundedBaseAmt = Math.ceil(Math.max(0, rate ? rate.total : shippingCharge));

  return {
    deliveryCharge: roundedDeliveryCharge,
    codCharge: roundedCodCharge,
    finalCharge: Math.ceil(roundedDeliveryCharge + roundedCodCharge),
    codAvailable: codAvailable && !exceedsCodLimit,
    codLimit: codMaxLimit,
    isFreeDelivery,
    selectedCourier: "Shadowfax",
    baseAmt: roundedBaseAmt,
    zone: rate?.zone ?? null,
    weight: weightKg,
    exceedsCodLimit
  };
};

/**
 * Create a forward B2C shipment in Shadowfax (POST /api/v3/clients/orders/)
 * Aligned with official Shadowfax Forward Logistics Quickstart & Orders API schema.
 */
export const createShipment = async (shipmentData) => {
  const baseApi = apiBase();
  if (!baseApi || !token()) {
    throw new Error("Shadowfax not configured. Please set SHADOWFAX_BASE_URL and SHADOWFAX_API_TOKEN");
  }

  const isCod = String(shipmentData.payment_mode || "").toUpperCase() === "COD";
  const weightGrams = Math.max(50, Math.round((Number(shipmentData.weight) || DEFAULT_WEIGHT) * 1000));

  const parsePin = (val, fallback = 751001) => {
    const digits = String(val || "").replace(/\D/g, "").slice(0, 6);
    return digits.length === 6 ? Number(digits) : fallback;
  };
  const parsePhone = (val, fallback = "9876543210") => {
    const digits = String(val || "").replace(/\D/g, "").slice(-10);
    return digits.length === 10 ? digits : fallback;
  };

  const payload = {
    customer_details: {
      name: shipmentData.name || "Customer",
      contact: parsePhone(shipmentData.phone),
      address_line_1: [shipmentData.address, shipmentData.address2].filter(Boolean).join(", ") || "Address",
      city: String(shipmentData.city || "Bhubaneswar").toUpperCase(),
      ...(shipmentData.state ? { state: String(shipmentData.state) } : {}),
      pincode: parsePin(shipmentData.pin || shipmentData.pincode)
    },
    order_details: {
      client_order_id: String(shipmentData.order_id),
      product_value: Math.max(1, Number(shipmentData.total_amount) || 1),
      payment_mode: isCod ? "cod" : "prepaid",
      cod_amount: isCod ? Math.max(1, Number(shipmentData.cod_amount) || Number(shipmentData.total_amount) || 1) : 0,
      total_amount: Math.max(1, Number(shipmentData.total_amount) || 1),
      actual_weight: weightGrams,
      volumetric_weight: weightGrams,
      order_service: "Regular"
    },
    pickup_details: {
      pickup_type: "seller",
      name: shipmentData.seller_name || shipmentData.pickup_name || "Warehouse",
      contact: parsePhone(shipmentData.seller_phone || shipmentData.pickup_phone),
      address_line_1: shipmentData.seller_add || shipmentData.pickup_address || "Warehouse",
      city: String(shipmentData.seller_city || shipmentData.pickup_city || "Bhubaneswar").toUpperCase(),
      ...(shipmentData.seller_state || shipmentData.pickup_state
        ? { state: String(shipmentData.seller_state || shipmentData.pickup_state) }
        : {}),
      pincode: parsePin(shipmentData.seller_pin || shipmentData.pickup_pin, 751001),
      ...(shipmentData.pickup_location ? { warehouse_code: shipmentData.pickup_location } : {})
    },
    return_details: {
      return_type: "seller",
      name: shipmentData.return_name || shipmentData.seller_name || "Warehouse",
      contact: parsePhone(shipmentData.return_phone || shipmentData.seller_phone),
      address_line_1: shipmentData.return_add || shipmentData.seller_add || "Warehouse",
      city: String(shipmentData.return_city || shipmentData.seller_city || "Bhubaneswar").toUpperCase(),
      ...(shipmentData.return_state || shipmentData.seller_state
        ? { state: String(shipmentData.return_state || shipmentData.seller_state) }
        : {}),
      pincode: parsePin(shipmentData.return_pin || shipmentData.seller_pin, 751001)
    },
    product_details: Array.isArray(shipmentData.items) && shipmentData.items.length > 0
      ? shipmentData.items.map((it) => ({
          sku_name: it.name,
          sku_id: String(it.sku || it.name),
          quantity: Number(it.quantity || it.units || 1),
          price: Number(it.price || it.selling_price || 0),
          category: it.category || "General",
          ...(it.hsn ? { hsn_code: it.hsn } : {})
        }))
      : [
          {
            sku_name: shipmentData.product_desc || "Order Items",
            sku_id: String(shipmentData.order_id),
            quantity: 1,
            price: Math.max(1, Number(shipmentData.total_amount) || 1),
            category: "General"
          }
        ]
  };

  const url = `${baseApi}/v3/clients/orders/`;
  const { data } = await axios.post(url, payload, {
    headers: authHeaders(),
    timeout: 15000
  });

  // Official docs note: rejections can arrive with HTTP 200 and message: "Failure"
  if (String(data?.message || "").toLowerCase() === "failure") {
    const errMsg =
      data?.errors?.detail ||
      (typeof data?.errors === "string" ? data.errors : JSON.stringify(data?.errors || data));
    throw new Error(`Shadowfax rejected order: ${errMsg}`);
  }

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
    // Always return the direct deep-link (AWB embedded) so tracking opens instantly.
    // Shadowfax's own tracking_link is a generic page that asks for the AWB manually.
    trackingUrl: `https://tracker.shadowfax.in/#/track/${String(awb).trim()}/Fwd`,
    labelUrl: orderNode?.label_url || "",
    raw: data
  };
};

/**
 * Track a shipment via Shadowfax AWB (GET /api/v4/clients/orders/{awb}/track/)
 */
export const trackShipment = async (awb) => {
  const baseApi = apiBase();
  if (!baseApi || !token()) {
    throw new Error("Shadowfax not configured");
  }
  if (!awb) {
    throw new Error("AWB number is required");
  }

  const cleanAwb = String(awb).trim();
  const url = `${baseApi}/v4/clients/orders/${encodeURIComponent(cleanAwb)}/track/`;
  const { data } = await axios.get(url, {
    headers: authHeaders(),
    timeout: 12000
  });

  const orderDetails = data?.order_details || data?.data?.order_details || data?.data || data;
  const scans = data?.tracking_details || data?.data?.tracking_details || orderDetails?.scans || [];
  const latestScan = Array.isArray(scans) && scans.length > 0 ? scans[scans.length - 1] : null;

  const rawStatus =
    orderDetails?.status_display ||
    orderDetails?.current_status ||
    orderDetails?.status ||
    latestScan?.status ||
    "Unknown";

  return {
    provider: "SHADOWFAX",
    waybill: cleanAwb,
    status: rawStatus,
    statusCode: orderDetails?.status || latestScan?.status_id || null,
    timestamp: orderDetails?.updated_at || latestScan?.created || latestScan?.created_at || null,
    location: orderDetails?.current_location || latestScan?.location || null,
    trackingUrl: `https://tracker.shadowfax.in/#/track/${cleanAwb}/Fwd`,
    scans,
    raw: data
  };
};

/**
 * Cancel a Shadowfax shipment before pickup (POST /api/v3/clients/orders/cancel/)
 */
export const cancelShipment = async (awb, reason = "Cancelled by merchant") => {
  const baseApi = apiBase();
  if (!baseApi || !token() || !awb) return null;
  const url = `${baseApi}/v3/clients/orders/cancel/`;
  const { data } = await axios.post(
    url,
    { request_id: String(awb).trim(), cancel_remarks: reason },
    { headers: authHeaders(), timeout: 10000 }
  );
  return data;
};

/**
 * Fetch Shadowfax label PDF/URL via POST /api/client/generate_label/
 */
export const generateLabel = async (awb) => {
  const baseApi = apiBase();
  if (!baseApi || !token() || !awb) return { success: false };
  try {
    const url = `${baseApi}/client/generate_label/`;
    const resp = await axios.post(
      url,
      { awb_number: String(awb).trim(), file_type: "pdf" },
      { headers: authHeaders(), timeout: 12000, validateStatus: () => true }
    );
    if (resp.status >= 200 && resp.status < 300) {
      const pdfUrl = resp.data?.data?.label_url || resp.data?.label_url;
      if (pdfUrl) {
        try {
          const pdfResp = await axios.get(pdfUrl, { responseType: "arraybuffer", timeout: 12000 });
          if (pdfResp.status >= 200 && pdfResp.status < 300 && pdfResp.data) {
            return { success: true, pdfBuffer: Buffer.from(pdfResp.data), pdfUrl };
          }
        } catch {}
        return { success: true, pdfUrl };
      }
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
