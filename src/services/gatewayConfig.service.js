import SystemSetting from "../models/SystemSetting.js";
import { isRazorpayConfigured } from "../lib/razorpay.js";

const isCashfreeConfigured = () => Boolean(process.env.CASHFREE_APP_ID && process.env.CASHFREE_SECRET_KEY);
const isDelhiveryConfigured = () => Boolean(process.env.DELHIVERY_API_TOKEN || process.env.DELHIVERY_TOKEN);
const isShadowfaxConfigured = () => Boolean(process.env.SHADOWFAX_API_TOKEN);

/**
 * Loads SystemSetting (creating defaults if none exist) and resolves strictly enabled
 * payment gateways and delivery channels in admin-configured priority order.
 */
export const getSystemRoutingConfig = async () => {
  const settings = await SystemSetting.findOne().lean();

  const cashfreeEnabled = settings?.cashfreeEnabled ?? true;
  const razorpayEnabled = settings?.razorpayEnabled ?? true;
  const primaryPayment = settings?.primaryPaymentGateway ||
    (String(process.env.ACTIVE_PAYMENT_GATEWAY || "").toUpperCase() === "CASHFREE" ? "CASHFREE" : "RAZORPAY");
  const autoFallbackPayment = settings?.autoFallbackPayment ?? (process.env.ENABLE_PAYMENT_BACKUP !== "false");

  const easySplitEnabled = settings?.easySplitEnabled ?? (process.env.ENABLE_EASY_SPLIT !== "false");
  const splitSettlementMode = settings?.splitSettlementMode || "ON_DELIVERY";

  const delhiveryEnabled = settings?.delhiveryEnabled ?? true;
  const shadowfaxEnabled = settings?.shadowfaxEnabled ?? true;
  const primaryDelivery = settings?.primaryDeliveryChannel ||
    (String(process.env.ACTIVE_DELIVERY_PARTNER || "").toUpperCase() === "DELHIVERY" ? "DELHIVERY" : "SHADOWFAX");
  const autoFallbackDelivery = settings?.autoFallbackDelivery ?? (process.env.ENABLE_DELIVERY_BACKUP !== "false");

  // Build ordered list of strictly enabled payment gateways
  const paymentCandidates = primaryPayment === "RAZORPAY" ? ["RAZORPAY", "CASHFREE"] : ["CASHFREE", "RAZORPAY"];
  const enabledPaymentGateways = paymentCandidates.filter((gw) => {
    if (gw === "CASHFREE") return cashfreeEnabled && isCashfreeConfigured();
    if (gw === "RAZORPAY") return razorpayEnabled && isRazorpayConfigured();
    return false;
  });

  // If admin disabled primary, or only one is enabled, ensure only enabled ones are returned
  const adminEnabledPaymentGateways = paymentCandidates.filter((gw) =>
    gw === "CASHFREE" ? cashfreeEnabled : razorpayEnabled
  );

  // Respect autoFallbackPayment only when both are enabled & configured
  const paymentSequence = enabledPaymentGateways.length > 0
    ? (autoFallbackPayment ? enabledPaymentGateways : [enabledPaymentGateways[0]])
    : [];

  // Build ordered list of strictly enabled delivery channels
  const deliveryCandidates = primaryDelivery === "SHADOWFAX" ? ["SHADOWFAX", "DELHIVERY"] : ["DELHIVERY", "SHADOWFAX"];
  const adminEnabledDeliveryChannels = deliveryCandidates.filter((ch) =>
    ch === "DELHIVERY" ? delhiveryEnabled : shadowfaxEnabled
  );

  // Allow configured channels first; if none configured (staging/mock mode), allow admin-enabled channels
  const configuredDelivery = adminEnabledDeliveryChannels.filter((ch) =>
    ch === "DELHIVERY" ? isDelhiveryConfigured() : isShadowfaxConfigured()
  );
  const deliveryBaseList = configuredDelivery.length > 0 ? configuredDelivery : adminEnabledDeliveryChannels;
  const deliverySequence = deliveryBaseList.length > 0
    ? (autoFallbackDelivery ? deliveryBaseList : [deliveryBaseList[0]])
    : [];

  return {
    freeDeliveryAbove: settings?.freeDeliveryAbove ?? Number(process.env.FREE_DELIVERY_ABOVE || 999),
    supportWebhookUrl: settings?.supportWebhookUrl || process.env.SUPPORT_WEBHOOK_URL || "",
    supportPhone: settings?.supportPhone || "917978257002",
    supportEmail: settings?.supportEmail || "support@smartodisha.in",
    cashfreeEnabled,
    razorpayEnabled,
    primaryPaymentGateway: primaryPayment,
    autoFallbackPayment,
    easySplitEnabled,
    splitSettlementMode,
    delhiveryEnabled,
    shadowfaxEnabled,
    primaryDeliveryChannel: primaryDelivery,
    autoFallbackDelivery,
    codAdvancePercent: settings?.codAdvancePercent ?? 10,
    shadowfaxCodFee: settings?.shadowfaxCodFee ?? 9,
    delhiveryCodFeePercent: settings?.delhiveryCodFeePercent ?? 5,
    delhiveryCodFeeMin: settings?.delhiveryCodFeeMin ?? 40,
    delhiveryCodFeeMax: settings?.delhiveryCodFeeMax ?? 100,
    marketplaceFee: settings?.marketplaceFee ?? 0,
    adminEnabledPaymentGateways,
    paymentSequence,
    adminEnabledDeliveryChannels,
    deliverySequence
  };
};

export default { getSystemRoutingConfig };
