import crypto from "crypto";
import Store from "../models/Store.js";
import { getRazorpayInstance, isRazorpayConfigured, razorpayApi } from "../lib/razorpay.js";

const cleanDigits = (str, len = 10) => String(str || "").replace(/\D/g, "").slice(-len);

const mapBusinessType = (bt) => {
  const map = {
    INDIVIDUAL: "individual",
    PROPRIETORSHIP: "proprietorship",
    PARTNERSHIP: "partnership",
    PRIVATE_LIMITED: "private_limited",
    LLP: "llp"
  };
  return map[bt] || "proprietorship";
};

/**
 * Syncs a Store to Razorpay Route as a Linked Account + Stakeholder + Bank Settlement Config.
 * Persists razorpayAccountId and status on Store without throwing.
 */
export const syncRazorpayLinkedAccount = async (storeOrId) => {
  const store = typeof storeOrId === "string" || !storeOrId?.save
    ? await Store.findById(storeOrId?._id || storeOrId)
    : storeOrId;

  if (!store) return { success: false, error: "store_not_found" };

  if (!isRazorpayConfigured()) {
    return { success: false, error: "razorpay_not_configured" };
  }

  const hasBank = Boolean(store.bankDetails?.accountNumber && store.bankDetails?.ifscCode);
  if (!hasBank) {
    store.razorpayAccountStatus = "NOT_CREATED";
    store.razorpayLastError = "Bank account number and IFSC code are required for Razorpay Route.";
    await store.save();
    return { success: false, error: store.razorpayLastError };
  }

  const cleanPhone = cleanDigits(store.phone || store.pickupPhone, 10) || "9999999999";
  const legalName = String(store.legalBusinessName || store.bankDetails?.accountName || store.name).trim();
  const contactName = String(store.contactName || store.bankDetails?.accountName || store.name).trim();
  const addrLine1 = store.address?.line1 || store.pickupAddress?.line1 || "Main Road";
  const city = store.address?.city || store.pickupAddress?.city || "Bhubaneswar";
  const state = store.address?.state || store.pickupAddress?.state || "Odisha";
  const pincode = cleanDigits(store.address?.pincode || store.pickupAddress?.pincode, 6) || "751001";

  try {
    let accountId = store.razorpayAccountId;

    const accountPayload = {
      email: store.email,
      phone: cleanPhone,
      type: "route",
      reference_id: `store_${store._id.toString()}`,
      legal_business_name: legalName,
      business_type: mapBusinessType(store.businessType),
      contact_name: contactName,
      profile: {
        category: "ecommerce",
        subcategory: "ecommerce_marketplace",
        addresses: {
          registered: {
            street1: addrLine1,
            street2: store.address?.line2 || store.pickupAddress?.line2 || addrLine1,
            city,
            state,
            postal_code: pincode,
            country: "IN"
          }
        }
      },
      ...(store.panNumber || store.gstNumber
        ? {
            legal_info: {
              ...(store.panNumber ? { pan: store.panNumber.toUpperCase() } : {}),
              ...(store.gstNumber ? { gst: store.gstNumber.toUpperCase() } : {})
            }
          }
        : {})
    };

    if (!accountId) {
      const { data: acc } = await razorpayApi.post("/v2/accounts", accountPayload);
      accountId = acc.id;
      store.razorpayAccountId = accountId;
    } else {
      await razorpayApi.patch(`/v2/accounts/${accountId}`, {
        legal_business_name: legalName,
        contact_name: contactName,
        ...(store.panNumber || store.gstNumber
          ? {
              legal_info: {
                ...(store.panNumber ? { pan: store.panNumber.toUpperCase() } : {}),
                ...(store.gstNumber ? { gst: store.gstNumber.toUpperCase() } : {})
              }
            }
          : {})
      });
    }

    // 2. Create or update Stakeholder
    const stakeholderPayload = {
      name: contactName,
      email: store.email,
      phone: { primary: `+91${cleanPhone}` },
      ...(store.panNumber ? { kyc: { pan: store.panNumber.toUpperCase() } } : {}),
      addresses: {
        residential: {
          street: addrLine1,
          city,
          state,
          postal_code: pincode,
          country: "IN"
        }
      }
    };
    if (!store.razorpayStakeholderId) {
      const { data: sh } = await razorpayApi.post(`/v2/accounts/${accountId}/stakeholders`, stakeholderPayload);
      store.razorpayStakeholderId = sh.id;
    } else {
      await razorpayApi.patch(`/v2/accounts/${accountId}/stakeholders/${store.razorpayStakeholderId}`, {
        name: contactName,
        ...(store.panNumber ? { kyc: { pan: store.panNumber.toUpperCase() } } : {})
      });
    }

    // 3. Request / configure Route product + bank settlement
    let productId = store.razorpayProductId;
    if (!productId) {
      const { data: prod } = await razorpayApi.post(`/v2/accounts/${accountId}/products`, {
        product_name: "route",
        tnc_accepted: true
      });
      productId = prod.id;
      store.razorpayProductId = productId;
    }

    const { data: updatedProd } = await razorpayApi.patch(`/v2/accounts/${accountId}/products/${productId}`, {
      settlements: {
        account_number: String(store.bankDetails.accountNumber).trim(),
        ifsc_code: String(store.bankDetails.ifscCode).trim().toUpperCase(),
        beneficiary_name: String(store.bankDetails.accountName || legalName).trim()
      },
      tnc_accepted: true
    });

    const activationStatus = String(updatedProd?.activation_status || "").toLowerCase();
    if (activationStatus === "activated") {
      store.razorpayAccountStatus = "ACTIVATED";
    } else if (activationStatus === "needs_clarification") {
      store.razorpayAccountStatus = "NEEDS_CLARIFICATION";
    } else {
      store.razorpayAccountStatus = "PENDING";
    }
    store.razorpayLastError = "";
    await store.save();

    return {
      success: true,
      accountId,
      productId,
      status: store.razorpayAccountStatus
    };
  } catch (err) {
    const errMsg =
      err?.response?.data?.error?.description ||
      err?.response?.data?.error?.reason ||
      err?.response?.data?.message ||
      err.message ||
      "Razorpay Route onboarding failed";
    console.warn(`[Razorpay Route] Onboarding failed for store ${store._id}:`, errMsg);
    store.razorpayAccountStatus = "FAILED";
    store.razorpayLastError = errMsg;
    await store.save();
    return { success: false, error: errMsg, status: "FAILED" };
  }
};

/**
 * Builds Razorpay Route transfers array when store has an active/pending linked account.
 */
export const buildRazorpayTransfers = ({ store, sellerAmount, onHold = true, orderRef = "" }) => {
  if (!store || !store.splitPayoutEnabled) return null;
  if (!store.razorpayAccountId || !["ACTIVATED", "PENDING"].includes(store.razorpayAccountStatus)) {
    return null;
  }
  const amountPaise = Math.round(Number(sellerAmount || 0) * 100);
  if (!Number.isFinite(amountPaise) || amountPaise < 100) return null; // Razorpay min transfer 1 INR

  return [
    {
      account: store.razorpayAccountId,
      amount: amountPaise,
      currency: "INR",
      notes: {
        store_id: store._id.toString(),
        order_ref: orderRef
      },
      linked_account_notes: ["order_ref"],
      on_hold: Boolean(onHold)
    }
  ];
};

export const createRazorpayOrder = async ({ amountInRupees, receipt, notes = {}, transfers = null }) => {
  const rzp = getRazorpayInstance();
  const amountPaise = Math.round(Number(amountInRupees) * 100);
  const payload = {
    amount: amountPaise,
    currency: "INR",
    receipt: String(receipt).slice(0, 40),
    notes
  };
  if (Array.isArray(transfers) && transfers.length > 0) {
    payload.transfers = transfers;
  }
  return await rzp.orders.create(payload);
};

export const verifyRazorpaySignature = ({ razorpayOrderId, razorpayPaymentId, razorpaySignature }) => {
  const secret = process.env.RAZORPAY_KEY_SECRET || "";
  if (!secret || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) return false;
  const body = `${razorpayOrderId}|${razorpayPaymentId}`;
  const expected = crypto.createHmac("sha256", secret).update(body).digest("hex");
  return expected === razorpaySignature;
};

export const verifyRazorpayWebhookSignature = (rawBodyStr, signature) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET || "";
  if (!secret || !signature || !rawBodyStr) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBodyStr).digest("hex");
  return expected === signature;
};

export const fetchRazorpayOrder = async (razorpayOrderId) => {
  const rzp = getRazorpayInstance();
  return await rzp.orders.fetch(razorpayOrderId);
};

export const fetchRazorpayOrderPayments = async (razorpayOrderId) => {
  const rzp = getRazorpayInstance();
  return await rzp.orders.fetchPayments(razorpayOrderId);
};

export const createRazorpayRefund = async ({ paymentId, amountInRupees, notes = {}, reverseAll = false }) => {
  const rzp = getRazorpayInstance();
  const payload = {
    amount: Math.round(Number(amountInRupees) * 100),
    speed: "normal",
    notes
  };
  if (reverseAll) {
    payload.reverse_all = 1;
  }
  return await rzp.payments.refund(paymentId, payload);
};

export const releaseRazorpayTransferHold = async (transferId) => {
  if (!transferId || !isRazorpayConfigured()) return null;
  const { data } = await razorpayApi.patch(`/v1/transfers/${transferId}`, {
    on_hold: false
  });
  return data;
};

export default {
  syncRazorpayLinkedAccount,
  buildRazorpayTransfers,
  createRazorpayOrder,
  verifyRazorpaySignature,
  verifyRazorpayWebhookSignature,
  fetchRazorpayOrder,
  fetchRazorpayOrderPayments,
  createRazorpayRefund,
  releaseRazorpayTransferHold
};
