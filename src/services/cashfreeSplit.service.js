import cashfree from "../lib/cashfree.js";
import Store from "../models/Store.js";

const cleanDigits = (str, len = 10) => String(str || "").replace(/\D/g, "").slice(-len);

/**
 * Syncs a Store's bank/UPI/KYC details to Cashfree Easy Split Vendor API.
 * Never throws; returns { success, vendorId, status, error } and persists status on Store.
 */
export const syncCashfreeVendor = async (storeOrId) => {
  const store = typeof storeOrId === "string" || !storeOrId?.save
    ? await Store.findById(storeOrId?._id || storeOrId)
    : storeOrId;

  if (!store) return { success: false, error: "store_not_found" };

  if (!process.env.CASHFREE_APP_ID || !process.env.CASHFREE_SECRET_KEY) {
    return { success: false, error: "cashfree_not_configured" };
  }

  const hasBank = Boolean(store.bankDetails?.accountNumber && store.bankDetails?.ifscCode);
  const hasUpi = Boolean(store.upiId);

  if (!hasBank && !hasUpi) {
    store.cashfreeVendorStatus = "NOT_CREATED";
    store.cashfreeLastError = "Bank account or UPI ID is required for Cashfree Easy Split.";
    await store.save();
    return { success: false, error: store.cashfreeLastError };
  }

  const vendorId = store.cashfreeVendorId || `SO_VENDOR_${store._id.toString()}`;
  const cleanPhone = cleanDigits(store.phone || store.pickupPhone, 10) || "9999999999";

  const payload = {
    vendor_id: vendorId,
    status: "ACTIVE",
    name: store.legalBusinessName || store.bankDetails?.accountName || store.name,
    email: store.email,
    phone: cleanPhone,
    verify_account: true,
    dashboard_access: false,
    schedule_option: 1,
    kyc_details: {
      account_type: store.businessType === "INDIVIDUAL" ? "INDIVIDUAL" : "BUSINESS",
      business_type: store.businessType || "PROPRIETORSHIP",
      ...(store.panNumber ? { pan: store.panNumber.toUpperCase() } : {}),
      ...(store.gstNumber ? { gst: store.gstNumber.toUpperCase() } : {}),
      ...(store.cinNumber ? { cin: store.cinNumber.toUpperCase() } : {})
    }
  };

  if (hasBank) {
    payload.bank = {
      account_number: String(store.bankDetails.accountNumber).trim(),
      account_holder: String(store.bankDetails.accountName || store.legalBusinessName || store.name).trim(),
      ifsc: String(store.bankDetails.ifscCode).trim().toUpperCase()
    };
  }
  if (hasUpi) {
    payload.upi = {
      vpa: String(store.upiId).trim(),
      account_holder: String(store.bankDetails?.accountName || store.legalBusinessName || store.name).trim()
    };
  }

  try {
    // Check if vendor exists first, else create
    let responseData;
    try {
      await cashfree.get(`/pg/easy-split/vendors/${vendorId}`);
      const { data } = await cashfree.patch(`/pg/easy-split/vendors/${vendorId}`, payload);
      responseData = data;
    } catch (getErr) {
      if (getErr?.response?.status === 404 || !store.cashfreeVendorId) {
        const { data } = await cashfree.post("/pg/easy-split/vendors", payload);
        responseData = data;
      } else {
        throw getErr;
      }
    }

    store.cashfreeVendorId = responseData?.vendor_id || vendorId;
    store.cashfreeVendorStatus = responseData?.status === "ACTIVE" || responseData?.status === "APPROVED" ? "ACTIVE" : "PENDING";
    store.cashfreeLastError = "";
    await store.save();

    return {
      success: true,
      vendorId: store.cashfreeVendorId,
      status: store.cashfreeVendorStatus,
      raw: responseData
    };
  } catch (err) {
    const errMsg = err?.response?.data?.message || err?.response?.data?.error || err.message || "Cashfree vendor sync failed";
    console.warn(`[Cashfree Easy Split] Vendor sync failed for store ${store._id}:`, errMsg);
    store.cashfreeVendorId = store.cashfreeVendorId || vendorId;
    store.cashfreeVendorStatus = "FAILED";
    store.cashfreeLastError = errMsg;
    await store.save();
    return { success: false, error: errMsg, status: "FAILED" };
  }
};

/**
 * Builds Cashfree order_splits payload for an order if store is eligible.
 */
export const buildCashfreeOrderSplits = ({ store, sellerAmount }) => {
  if (!store || !store.splitPayoutEnabled) return null;
  if (!store.cashfreeVendorId || !["ACTIVE", "PENDING"].includes(store.cashfreeVendorStatus)) {
    return null;
  }
  const amount = Number(Number(sellerAmount || 0).toFixed(2));
  if (!Number.isFinite(amount) || amount <= 0) return null;

  return [
    {
      vendor_id: store.cashfreeVendorId,
      amount
    }
  ];
};

export default {
  syncCashfreeVendor,
  buildCashfreeOrderSplits
};
