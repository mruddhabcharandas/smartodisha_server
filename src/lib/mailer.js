import axios from "axios";
import { resolveOrderTrackingInfo } from "./shipping.js";

// In-memory cache for Zoho OAuth token and account details
let cachedZoho = {
  token: null,
  tokenExpiresAt: 0,
  accountId: null,
  primaryAddress: null
};

export const extractCleanEmail = (raw) => {
  if (!raw) return "";
  const match = String(raw).match(/<([^>]+)>/);
  return (match ? match[1] : String(raw)).trim();
};

export async function getAccessToken() {
  const now = Date.now();
  if (cachedZoho.token && cachedZoho.tokenExpiresAt > now) {
    return cachedZoho.token;
  }

  const domain = (process.env.ZOHO_DOMAIN || "in").toLowerCase();
  const refreshToken = (process.env.ZOHO_REFRESH_TOKEN || "").trim();
  const clientId = (process.env.ZOHO_CLIENT_ID || "").trim();
  const clientSecret = (process.env.ZOHO_CLIENT_SECRET || "").trim();

  if (!refreshToken || !clientId || !clientSecret) {
    throw new Error(
      `Zoho credentials missing in environment: refresh_token=${!!refreshToken}, client_id=${!!clientId}, client_secret=${!!clientSecret}`
    );
  }

  try {
    const res = await axios.post(`https://accounts.zoho.${domain}/oauth/v2/token`, null, {
      params: {
        refresh_token: refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "refresh_token"
      }
    });

    if (!res.data?.access_token) {
      throw new Error(`Zoho token error: ${JSON.stringify(res.data)}`);
    }

    cachedZoho.token = res.data.access_token;
    const expiresIn = Number(res.data.expires_in) || 3600;
    cachedZoho.tokenExpiresAt = now + Math.max(300, expiresIn - 300) * 1000;
    return cachedZoho.token;
  } catch (err) {
    const detail = err?.response?.data || err.message;
    console.error("Zoho OAuth Token fetch failed:", detail);
    throw new Error(`Zoho OAuth failed: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
  }
}

export async function getZohoAccountInfo() {
  const domain = (process.env.ZOHO_DOMAIN || "in").toLowerCase();
  const accessToken = await getAccessToken();

  let accountId = (process.env.ZOHO_ACCOUNT_ID || cachedZoho.accountId || "").toString().trim();
  let primaryAddress = extractCleanEmail(process.env.ZOHO_MAIL_FROM || cachedZoho.primaryAddress || "");

  // Auto-discover accountId or primaryAddress if missing
  if (!accountId || !primaryAddress) {
    try {
      const accRes = await axios.get(`https://mail.zoho.${domain}/api/accounts`, {
        headers: {
          Authorization: `Zoho-oauthtoken ${accessToken}`
        }
      });
      const list = accRes.data?.data;
      if (Array.isArray(list) && list.length > 0) {
        if (!accountId) {
          accountId = String(list[0].accountId || "").trim();
        }
        if (!primaryAddress) {
          primaryAddress = String(list[0].primaryAddress || list[0].incomingUserName || list[0].mailboxAddress || "").trim();
        }
      }
    } catch (e) {
      console.warn("Zoho accounts auto-discovery notice:", e?.response?.data || e.message);
    }
  }

  cachedZoho.accountId = accountId;
  cachedZoho.primaryAddress = primaryAddress;

  return { accountId, primaryAddress, domain, accessToken };
}

const COMPANY_NAME = process.env.COMPANY_NAME || "SmartOdisha";
const LOGO_URL = process.env.LOGO_URL || "https://smartodisha.in/logo.png";
const FRONTEND_URL = process.env.FRONTEND_URL || "https://smartodisha.in";
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || "support@smartodisha.in";
const NOREPLY_EMAIL = process.env.NOREPLY_EMAIL || process.env.ZOHO_NOREPLY_EMAIL || "noreply@smartodisha.in";

/**
 * Centralized sender configuration across all transactional emails
 * SmartOdisha noreply@smartodisha.in
 */
export const CENTRALIZED_SENDER = Object.freeze({
  name: COMPANY_NAME,
  email: extractCleanEmail(NOREPLY_EMAIL) || "noreply@smartodisha.in",
  formatted: `${COMPANY_NAME} <${extractCleanEmail(NOREPLY_EMAIL) || "noreply@smartodisha.in"}>`
});

export const sendEmail = async ({ to, subject, text, html, from }) => {
  const content = html || (text ? `<pre>${text}</pre>` : "");
  try {
    const { accountId, primaryAddress, domain, accessToken } = await getZohoAccountInfo();

    if (!accountId) {
      throw new Error("Zoho Account ID is missing. Please set ZOHO_ACCOUNT_ID in environment or verify Zoho credentials.");
    }

    // Default sender is ALWAYS SmartOdisha <noreply@smartodisha.in>
    const cleanSenderEmail = extractCleanEmail(from) || CENTRALIZED_SENDER.email;
    const formattedSender = from && from.includes("<") ? from : `${CENTRALIZED_SENDER.name} <${cleanSenderEmail}>`;

    const headers = {
      Authorization: `Zoho-oauthtoken ${accessToken}`,
      "Content-Type": "application/json"
    };
    const url = `https://mail.zoho.${domain}/api/accounts/${accountId}/messages`;

    // Attempt 1: Full RFC formatted sender with display name "SmartOdisha <noreply@smartodisha.in>"
    const payload = {
      fromAddress: formattedSender,
      toAddress: to,
      subject,
      content,
      mailFormat: "html"
    };

    try {
      const res = await axios.post(url, payload, { headers });
      return { sent: true, data: res.data };
    } catch (sendErr) {
      const errData = sendErr?.response?.data;
      const errMsg = JSON.stringify(errData || sendErr.message || "").toLowerCase();

      // Attempt 2: If Zoho rejects angle brackets/display name in fromAddress, retry with pure clean email
      if (payload.fromAddress !== cleanSenderEmail) {
        console.warn(`[Zoho Mailer] Formatted sender '${formattedSender}' not accepted by Zoho endpoint. Retrying with '${cleanSenderEmail}'...`);
        payload.fromAddress = cleanSenderEmail;
        try {
          const retryRes = await axios.post(url, payload, { headers });
          return { sent: true, data: retryRes.data };
        } catch (cleanErr) {
          const cleanErrData = cleanErr?.response?.data;
          const cleanErrMsg = JSON.stringify(cleanErrData || cleanErr.message || "").toLowerCase();
          const isInvalidFrom = cleanErrData && (
            cleanErrData.code === "INVALID_FROM_ADDRESS" ||
            cleanErrData.status?.code === 400 ||
            cleanErrMsg.includes("from address") ||
            cleanErrMsg.includes("invalid_from")
          );

          if (isInvalidFrom && primaryAddress && cleanSenderEmail !== primaryAddress) {
            console.warn(`[Zoho Mailer] '${cleanSenderEmail}' is not an authorized alias in Zoho. Retrying with primary address: '${primaryAddress}'`);
            payload.fromAddress = primaryAddress;
            const fallbackRes = await axios.post(url, payload, { headers });
            return { sent: true, data: fallbackRes.data, fallbackUsed: true };
          }
          throw cleanErr;
        }
      }

      // If initial attempt was already clean address and failed due to unverified alias in Zoho
      const isInvalidFrom = errData && (
        errData.code === "INVALID_FROM_ADDRESS" ||
        errData.status?.code === 400 ||
        errMsg.includes("from address") ||
        errMsg.includes("invalid_from")
      );

      if (isInvalidFrom && primaryAddress && cleanSenderEmail !== primaryAddress) {
        console.warn(`[Zoho Mailer] '${cleanSenderEmail}' is not an authorized alias in Zoho. Retrying with primary address: '${primaryAddress}'`);
        payload.fromAddress = primaryAddress;
        const retryRes = await axios.post(url, payload, { headers });
        return { sent: true, data: retryRes.data, fallbackUsed: true };
      }

      throw sendErr;
    }
  } catch (err) {
    const detail = err?.response?.data || err.message;
    console.error("Email sending failed:", detail);
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
};

/**
 * Helper to build the Master Executive Email Wrapper
 */
const buildEmailWrapper = ({ previewText = "", badgeText = "", badgeColor = "#334155", badgeBg = "#f1f5f9", heading = "", subheading = "", bodyHtml = "", ctaText = "", ctaUrl = "" }) => {
  const year = new Date().getFullYear();
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${heading}</title>
  <style>
    body { margin:0; padding:0; background-color:#f4f5f7; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif; -webkit-font-smoothing:antialiased; color:#0f172a; }
    table { border-collapse:collapse; }
    img { border:0; display:block; }
    .email-container { max-width:600px; margin:28px auto; background:#ffffff; border-radius:16px; overflow:hidden; border:1px solid #e2e8f0; box-shadow:0 4px 24px rgba(15,23,42,0.05); }
    .header-banner { background:linear-gradient(135deg, #0b1120 0%, #172033 100%); padding:32px 28px; text-align:center; border-bottom:3px solid #c9a227; }
    .badge { display:inline-block; padding:5px 14px; border-radius:999px; font-size:10px; font-weight:700; letter-spacing:0.14em; text-transform:uppercase; margin-bottom:14px; }
    .content-area { padding:34px 30px; }
    .btn-primary { display:inline-block; background:#0f172a; color:#ffffff !important; padding:14px 32px; border-radius:10px; text-decoration:none; font-weight:700; font-size:13px; letter-spacing:0.06em; text-transform:uppercase; text-align:center; }
    .footer-area { background:#f8fafc; border-top:1px solid #e2e8f0; padding:26px 28px; text-align:center; color:#64748b; font-size:12px; line-height:1.6; }
    @media only screen and (max-width: 600px) {
      .email-container { margin:10px !important; border-radius:12px !important; }
      .content-area { padding:24px 18px !important; }
    }
  </style>
</head>
<body>
  ${previewText ? `<div style="display:none;font-size:1px;color:#f4f5f7;line-height:1px;max-height:0px;max-width:0px;opacity:0;overflow:hidden;">${previewText}</div>` : ""}

  <table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f4f5f7">
    <tr>
      <td align="center" style="padding:18px 8px;">
        <table class="email-container" width="100%" cellpadding="0" cellspacing="0" border="0">
          <!-- Header Banner -->
          <tr>
            <td class="header-banner">
              <table width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="center">
                    <img src="${LOGO_URL}" alt="${COMPANY_NAME}" height="42" style="height:42px; max-width:170px; object-fit:contain; margin:0 auto 12px auto;" />
                    <div style="color:#ffffff; font-size:16px; font-weight:800; letter-spacing:0.04em;">${COMPANY_NAME}</div>
                    <div style="color:#94a3b8; font-size:10px; font-weight:600; letter-spacing:0.22em; text-transform:uppercase; margin-top:4px;">Smart Choice, Smart Life</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main Content -->
          <tr>
            <td class="content-area">
              ${badgeText ? `
                <div style="text-align:center; margin-bottom:14px;">
                  <span class="badge" style="background:${badgeBg}; color:${badgeColor}; border:1px solid ${badgeColor}26;">${badgeText}</span>
                </div>
              ` : ""}

              ${heading ? `<h1 style="margin:0 0 10px; font-size:22px; line-height:1.3; color:#0f172a; font-weight:800; text-align:center; letter-spacing:-0.015em;">${heading}</h1>` : ""}
              ${subheading ? `<p style="margin:0 0 26px; font-size:14px; line-height:1.6; color:#475569; text-align:center; font-weight:400;">${subheading}</p>` : ""}

              ${bodyHtml}

              ${ctaText && ctaUrl ? `
                <div style="text-align:center; margin-top:32px; margin-bottom:8px;">
                  <a href="${ctaUrl}" class="btn-primary" target="_blank">${ctaText}</a>
                </div>
              ` : ""}
            </td>
          </tr>

          <!-- Trust Bar -->
          <tr>
            <td style="padding:14px 24px; background:#f8fafc; border-top:1px solid #e2e8f0; border-bottom:1px solid #e2e8f0;">
              <table width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="center" style="font-size:10px; font-weight:700; color:#64748b; letter-spacing:0.12em; text-transform:uppercase;">
                    Verified Sellers &nbsp;&middot;&nbsp; Pan-Odisha Delivery &nbsp;&middot;&nbsp; Dedicated Support
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer Area -->
          <tr>
            <td class="footer-area">
              <div style="background:#ffffff; border:1px solid #e2e8f0; border-radius:10px; padding:14px 18px; margin-bottom:16px; text-align:center;">
                <div style="color:#0f172a; font-size:12px; font-weight:700; margin-bottom:3px;">Need Assistance?</div>
                <div style="color:#475569; font-size:12px; line-height:1.5;">
                  For order support or account inquiries, contact <a href="mailto:${SUPPORT_EMAIL}" style="color:#0f172a; text-decoration:underline; font-weight:600;">${SUPPORT_EMAIL}</a>.
                </div>
              </div>
              <p style="margin:0 0 6px; color:#94a3b8; font-size:11px; font-weight:500;">
                Please do not reply directly to this email. This is an automated transactional notification.
              </p>
              <p style="margin:0 0 12px; color:#94a3b8; font-size:11px;">
                Sent to you as a registered customer or merchant partner of ${COMPANY_NAME}.
              </p>
              <div style="font-size:10px; color:#94a3b8; font-weight:700; letter-spacing:0.1em; text-transform:uppercase;">
                &copy; ${year} ${COMPANY_NAME}. All rights reserved.
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`;
};

/**
 * 1. Send OTP (Signup, Forgot Password, Login)
 */
export const sendOTP = async (email, otp, purpose = "ACCOUNT_VERIFICATION") => {
  const isForgot = purpose === "FORGOT_PASSWORD";
  const isSignup = purpose === "ACCOUNT_VERIFICATION" || purpose === "SIGNUP";
  const isPartner = purpose === "PARTNER_LOGIN";

  const subject = isForgot
    ? `Password Reset Verification Code: ${otp} | ${COMPANY_NAME}`
    : isSignup
    ? `Email Verification Code: ${otp} | ${COMPANY_NAME}`
    : isPartner
    ? `Partner Portal Verification Code: ${otp} | ${COMPANY_NAME}`
    : `Verification Code: ${otp} | ${COMPANY_NAME}`;

  const badgeText = isForgot
    ? "SECURITY ALERT · PASSWORD RESET"
    : isSignup
    ? "EMAIL VERIFICATION"
    : "ACCOUNT VERIFICATION";

  const badgeColor = isForgot ? "#b91c1c" : isSignup ? "#15803d" : "#1e293b";
  const badgeBg = isForgot ? "#fef2f2" : isSignup ? "#f0fdf4" : "#f1f5f9";

  const heading = isForgot
    ? "Reset Your Password"
    : isSignup
    ? "Verify Your Email Address"
    : "Your Verification Code";

  const subheading = isForgot
    ? "We received a request to reset your password. Use the one-time verification code below to continue."
    : isSignup
    ? "Thank you for registering with SmartOdisha. Enter the verification code below to activate your account."
    : "Use the one-time verification code below to complete your sign-in securely.";

  const bodyHtml = `
    <div style="background:#0f172a; border-radius:14px; padding:28px 20px; text-align:center; margin:20px 0; border:1px solid #1e293b;">
      <div style="font-size:10px; font-weight:700; letter-spacing:0.22em; text-transform:uppercase; color:#94a3b8; margin-bottom:10px;">One-Time Verification Code</div>
      <div style="font-size:38px; font-weight:800; letter-spacing:12px; color:#ffffff; font-family:'Courier New',Courier,monospace; margin-left:12px;">${otp}</div>
      <div style="margin-top:14px; display:inline-block; background:#1e293b; color:#e2e8f0; border:1px solid #334155; padding:4px 14px; border-radius:999px; font-size:11px; font-weight:600;">
        Expires in 10 minutes
      </div>
    </div>

    <div style="background:#f8fafc; border:1px solid #e2e8f0; border-left:3px solid #0f172a; border-radius:10px; padding:16px 18px; margin-top:20px;">
      <div style="font-size:12px; color:#334155; line-height:1.6;">
        <strong>Security Notice:</strong> Never share this verification code with anyone, including customer support representatives. SmartOdisha staff will never request your OTP. If you did not initiate this request, you may safely ignore this email.
      </div>
    </div>
  `;

  const html = buildEmailWrapper({
    previewText: `Your ${COMPANY_NAME} verification code is ${otp}. Valid for 10 minutes.`,
    badgeText,
    badgeColor,
    badgeBg,
    heading,
    subheading,
    bodyHtml
  });

  return sendEmail({ to: email, subject, html });
};

/**
 * 2. New User Welcome Email (Triggered after successful Signup)
 */
export const sendUserWelcomeEmail = async (email, name = "Customer") => {
  const subject = `Welcome to ${COMPANY_NAME}, ${name}`;

  const bodyHtml = `
    <div style="background:#ffffff; border:1px solid #e2e8f0; border-radius:12px; padding:22px; margin-bottom:22px;">
      <h3 style="margin:0 0 8px; color:#0f172a; font-size:15px; font-weight:700;">Dear ${name},</h3>
      <p style="margin:0; font-size:14px; color:#475569; line-height:1.65;">
        Thank you for joining SmartOdisha. Your account is now active, connecting you directly with verified regional sellers and curated brands with dependable delivery across Odisha.
      </p>
    </div>

    <!-- Feature Grid -->
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:24px;">
      <tr>
        <td width="50%" valign="top" style="padding-right:7px; padding-bottom:14px;">
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px; padding:16px;">
            <div style="font-size:10px; font-weight:800; color:#64748b; letter-spacing:0.14em; margin-bottom:6px;">01 &middot; LOGISTICS</div>
            <div style="font-size:13px; font-weight:700; color:#0f172a; margin-bottom:4px;">Express Delivery</div>
            <div style="font-size:12px; color:#64748b; line-height:1.5;">Direct doorstep shipping across Odisha with live tracking updates.</div>
          </div>
        </td>
        <td width="50%" valign="top" style="padding-left:7px; padding-bottom:14px;">
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px; padding:16px;">
            <div style="font-size:10px; font-weight:800; color:#64748b; letter-spacing:0.14em; margin-bottom:6px;">02 &middot; QUALITY</div>
            <div style="font-size:13px; font-weight:700; color:#0f172a; margin-bottom:4px;">Verified Catalogue</div>
            <div style="font-size:12px; color:#64748b; line-height:1.5;">Authentic regional products and reviewed listings from trusted merchants.</div>
          </div>
        </td>
      </tr>
      <tr>
        <td width="50%" valign="top" style="padding-right:7px;">
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px; padding:16px;">
            <div style="font-size:10px; font-weight:800; color:#64748b; letter-spacing:0.14em; margin-bottom:6px;">03 &middot; CHECKOUT</div>
            <div style="font-size:13px; font-weight:700; color:#0f172a; margin-bottom:4px;">Secure Payments</div>
            <div style="font-size:12px; color:#64748b; line-height:1.5;">Encrypted UPI, cards, netbanking, and Cash on Delivery options.</div>
          </div>
        </td>
        <td width="50%" valign="top" style="padding-left:7px;">
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px; padding:16px;">
            <div style="font-size:10px; font-weight:800; color:#64748b; letter-spacing:0.14em; margin-bottom:6px;">04 &middot; ASSISTANCE</div>
            <div style="font-size:13px; font-weight:700; color:#0f172a; margin-bottom:4px;">Dedicated Support</div>
            <div style="font-size:12px; color:#64748b; line-height:1.5;">Responsive support team available for all order and delivery inquiries.</div>
          </div>
        </td>
      </tr>
    </table>
  `;

  const html = buildEmailWrapper({
    previewText: `Welcome to SmartOdisha, ${name}. Your account is ready.`,
    badgeText: "ACCOUNT ACTIVATED",
    badgeColor: "#1e293b",
    badgeBg: "#f1f5f9",
    heading: `Welcome to ${COMPANY_NAME}, ${name}`,
    subheading: "Your account is active and ready for shopping.",
    bodyHtml,
    ctaText: "Explore Catalogue",
    ctaUrl: `${FRONTEND_URL}/`
  });

  return sendEmail({ to: email, subject, html });
};

/**
 * 3. Customer Order Confirmation Email (Sent on Order Placed / Payment Verified)
 */
export const sendCustomerOrderConfirmationEmail = async (order) => {
  if (!order || !order.customer?.email) return;

  const orderNum = order.orderNumber || String(order._id).slice(-8).toUpperCase();
  const customerName = order.customer?.name || "Valued Customer";
  const subject = `Order Confirmed: #${orderNum} - ${COMPANY_NAME}`;

  const itemsHtml = (order.items || []).map(it => {
    const attrText = it.attributes && typeof it.attributes === 'object'
      ? Object.entries(it.attributes).map(([k, v]) => `${k}: ${v}`).join(" • ")
      : (it.variantSku ? `SKU: ${it.variantSku}` : "");

    const productUrl = it.product ? `${FRONTEND_URL}/products/${it.product}` : `${FRONTEND_URL}/products`;

    return `
      <tr>
        <td style="padding:14px 0; border-bottom:1px solid #f1f5f9;">
          <table width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              ${it.image ? `
                <td width="56" valign="top" style="padding-right:14px;">
                  <a href="${productUrl}" target="_blank" style="text-decoration:none; display:block;">
                    <img src="${it.image}" alt="${it.name}" width="56" height="56" style="width:56px; height:56px; object-fit:cover; border-radius:12px; border:1px solid #e2e8f0;" />
                  </a>
                </td>
              ` : ""}
              <td valign="top">
                <div style="font-size:13px; font-weight:800; color:#0f172a; line-height:1.4;">
                  <a href="${productUrl}" target="_blank" style="color:#0f172a; text-decoration:none; font-weight:800;">${it.name}</a>
                </div>
                ${attrText ? `<div style="font-size:11px; color:#64748b; font-weight:600; margin-top:2px;">${attrText}</div>` : ""}
                <div style="font-size:12px; color:#94a3b8; font-weight:700; margin-top:4px;">Qty: ${it.quantity}</div>
              </td>
              <td width="90" align="right" valign="top">
                <div style="font-size:14px; font-weight:900; color:#0f172a;">₹${Number(it.lineTotal || (it.price * it.quantity)).toLocaleString("en-IN")}</div>
                ${it.quantity > 1 ? `<div style="font-size:10px; color:#94a3b8;">(₹${Number(it.price).toLocaleString("en-IN")} each)</div>` : ""}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    `;
  }).join("");

  const subtotal = order.productTotal || order.items.reduce((s, it) => s + (it.lineTotal || it.price * it.quantity), 0);
  const discount = order.couponDiscount || 0;
  const shipping = order.shippingCost || 0;
  const grandTotal = order.totalEstimate || 0;
  const codDue = order.codDueAmount || 0;

  const addr = order.shippingAddress || {};
  const addrText = [addr.line1, addr.line2, addr.city, addr.state, addr.pincode].filter(Boolean).join(", ");
  const trackingInfo = resolveOrderTrackingInfo(order);
  const carrierName = trackingInfo.provider === "SHADOWFAX" ? "Shadowfax Express" : "Delhivery Express";
  const paymentLabel = order.paymentMethod === "COD" ? "Cash on Delivery" : `Online Prepaid (${order.paymentMethod || "Verified"})`;

  const bodyHtml = `
    <!-- Order Highlight Card -->
    <div style="background:#0f172a; border-radius:14px; padding:20px 22px; margin-bottom:24px; border:1px solid #1e293b;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td>
            <div style="font-size:10px; font-weight:700; letter-spacing:0.16em; text-transform:uppercase; color:#94a3b8;">Order Reference</div>
            <div style="font-size:19px; font-weight:800; color:#ffffff; margin-top:3px; font-family:'Courier New',Courier,monospace;">#${orderNum}</div>
          </td>
          <td align="right">
            <div style="font-size:10px; font-weight:700; letter-spacing:0.16em; text-transform:uppercase; color:#94a3b8;">Order Total</div>
            <div style="font-size:21px; font-weight:800; color:#4ade80; margin-top:3px;">₹${Number(grandTotal).toLocaleString("en-IN")}</div>
          </td>
        </tr>
      </table>
    </div>

    <!-- Items Section -->
    <div style="margin-bottom:24px;">
      <div style="font-size:10px; font-weight:700; letter-spacing:0.14em; text-transform:uppercase; color:#64748b; margin-bottom:10px;">Order Items</div>
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        ${itemsHtml}
      </table>
    </div>

    <!-- Price Breakdown Card -->
    <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px; padding:18px 20px; margin-bottom:22px;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td style="font-size:13px; color:#64748b; padding-bottom:8px; font-weight:500;">Items Subtotal</td>
          <td align="right" style="font-size:13px; color:#0f172a; padding-bottom:8px; font-weight:700;">₹${Number(subtotal).toLocaleString("en-IN")}</td>
        </tr>
        ${discount > 0 ? `
          <tr>
            <td style="font-size:13px; color:#15803d; padding-bottom:8px; font-weight:600;">Coupon Discount (${order.couponCode || 'APPLIED'})</td>
            <td align="right" style="font-size:13px; color:#15803d; padding-bottom:8px; font-weight:700;">-₹${Number(discount).toLocaleString("en-IN")}</td>
          </tr>
        ` : ""}
        <tr>
          <td style="font-size:13px; color:#64748b; padding-bottom:8px; font-weight:500;">Shipping &amp; Handling</td>
          <td align="right" style="font-size:13px; color:#0f172a; padding-bottom:8px; font-weight:700;">${shipping > 0 ? `₹${Number(shipping).toLocaleString("en-IN")}` : '<span style="color:#15803d;">Complimentary</span>'}</td>
        </tr>
        <tr>
          <td style="padding-top:12px; border-top:1px solid #e2e8f0; font-size:14px; font-weight:800; color:#0f172a;">Grand Total</td>
          <td align="right" style="padding-top:12px; border-top:1px solid #e2e8f0; font-size:17px; font-weight:800; color:#0f172a;">₹${Number(grandTotal).toLocaleString("en-IN")}</td>
        </tr>
        ${order.paymentMethod === "COD" && codDue > 0 ? `
          <tr>
            <td colspan="2" style="padding-top:12px;">
              <div style="background:#fffbeb; border:1px solid #fde68a; border-radius:8px; padding:10px 14px; font-size:12px; color:#92400e; font-weight:600;">
                Balance payable on delivery: <strong>₹${Number(codDue).toLocaleString("en-IN")}</strong>
              </div>
            </td>
          </tr>
        ` : ""}
      </table>
    </div>

    <!-- Shipping Address & Payment Card -->
    <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px; padding:18px 20px;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td valign="top" width="55%" style="padding-right:14px;">
            <div style="font-size:10px; font-weight:700; letter-spacing:0.12em; text-transform:uppercase; color:#64748b; margin-bottom:5px;">Delivery Address</div>
            <div style="font-size:13px; font-weight:700; color:#0f172a;">${customerName}</div>
            <div style="font-size:12px; color:#475569; line-height:1.5; margin-top:2px;">${addrText || "Address on file"}</div>
            ${order.customer?.phone ? `<div style="font-size:12px; color:#475569; margin-top:4px;">Phone: ${order.customer.phone}</div>` : ""}
          </td>
          <td valign="top" width="45%" style="border-left:1px solid #e2e8f0; padding-left:14px;">
            <div style="font-size:10px; font-weight:700; letter-spacing:0.12em; text-transform:uppercase; color:#64748b; margin-bottom:5px;">Payment &amp; Dispatch</div>
            <div style="font-size:13px; font-weight:700; color:#0f172a;">${paymentLabel}</div>
            <div style="font-size:11px; color:#15803d; font-weight:700; margin-top:4px;">Status: ${order.paymentStatus}</div>
            <div style="font-size:11px; color:#64748b; margin-top:6px; font-weight:600;">Carrier: ${carrierName}</div>
          </td>
        </tr>
      </table>
    </div>
  `;

  const html = buildEmailWrapper({
    previewText: `Order #${orderNum} confirmed. Total: ₹${grandTotal}.`,
    badgeText: "ORDER CONFIRMED",
    badgeColor: "#15803d",
    badgeBg: "#f0fdf4",
    heading: `Order Confirmed, ${customerName}`,
    subheading: `Your order #${orderNum} has been received and is being prepared for dispatch.`,
    bodyHtml,
    ctaText: "View Order Status",
    ctaUrl: `${FRONTEND_URL}/orders`
  });

  return sendEmail({ to: order.customer.email, subject, html });
};

/**
 * 4. Seller New Order Alert Email (Sent to store owner when an order is placed)
 */
export const sendSellerNewOrderAlertEmail = async (sellerEmail, sellerName = "Seller Partner", order) => {
  if (!sellerEmail || !order) return;

  const orderNum = order.orderNumber || String(order._id).slice(-8).toUpperCase();
  const subject = `New Order #${orderNum} Requires Fulfillment | ${COMPANY_NAME}`;

  const totalQty = (order.items || []).reduce((s, it) => s + (it.quantity || 1), 0);
  const sellerPayout = order.storeRevenue || order.items.reduce((s, it) => s + (it.originalStorePrice * it.quantity), 0);

  const itemsRows = (order.items || []).map(it => {
    const attrText = it.attributes && typeof it.attributes === 'object'
      ? Object.entries(it.attributes).map(([k, v]) => `${k}: ${v}`).join(" · ")
      : (it.variantSku ? `SKU: ${it.variantSku}` : "");

    const productUrl = it.product ? `${FRONTEND_URL}/products/${it.product}` : `${FRONTEND_URL}/business/products`;

    return `
      <tr>
        <td style="padding:10px 0; border-bottom:1px solid #f1f5f9; font-size:13px; font-weight:600; color:#0f172a;">
          <a href="${productUrl}" target="_blank" style="color:#0f172a; text-decoration:none; font-weight:700;">${it.name}</a>
          ${attrText ? `<div style="font-size:11px; font-weight:500; color:#64748b; margin-top:2px;">${attrText}</div>` : ""}
        </td>
        <td align="center" style="padding:10px 0; border-bottom:1px solid #f1f5f9; font-size:13px; font-weight:700; color:#0f172a;">
          <span style="background:#f1f5f9; color:#0f172a; padding:3px 10px; border-radius:999px;">${it.quantity}</span>
        </td>
      </tr>
    `;
  }).join("");

  const destCity = order.shippingAddress?.city || "Odisha";
  const destPin = order.shippingAddress?.pincode || "";

  const bodyHtml = `
    <!-- Seller Payout Highlight Card -->
    <div style="background:linear-gradient(135deg, #0b1120 0%, #172033 100%); border-radius:14px; padding:22px; margin-bottom:22px; color:#ffffff;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td>
            <div style="font-size:10px; font-weight:700; letter-spacing:0.16em; text-transform:uppercase; color:#94a3b8;">Estimated Earnings</div>
            <div style="font-size:26px; font-weight:800; color:#facc15; margin-top:3px;">₹${Number(sellerPayout).toLocaleString("en-IN")}</div>
          </td>
          <td align="right">
            <div style="font-size:10px; font-weight:700; letter-spacing:0.16em; text-transform:uppercase; color:#94a3b8;">Order Reference</div>
            <div style="font-size:18px; font-weight:800; color:#ffffff; font-family:'Courier New',Courier,monospace; margin-top:3px;">#${orderNum}</div>
          </td>
        </tr>
      </table>
    </div>

    <!-- Quick Stats Grid -->
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:22px;">
      <tr>
        <td width="33%" style="padding-right:6px;">
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:12px; text-align:center;">
            <div style="font-size:10px; font-weight:700; color:#64748b; text-transform:uppercase;">Items</div>
            <div style="font-size:16px; font-weight:800; color:#0f172a; margin-top:3px;">${totalQty}</div>
          </div>
        </td>
        <td width="33%" style="padding:0 3px;">
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:12px; text-align:center;">
            <div style="font-size:10px; font-weight:700; color:#64748b; text-transform:uppercase;">Destination</div>
            <div style="font-size:13px; font-weight:700; color:#0f172a; margin-top:4px;">${destCity} ${destPin ? `(${destPin})` : ''}</div>
          </div>
        </td>
        <td width="33%" style="padding-left:6px;">
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:12px; text-align:center;">
            <div style="font-size:10px; font-weight:700; color:#64748b; text-transform:uppercase;">Payment</div>
            <div style="font-size:13px; font-weight:700; color:#15803d; margin-top:4px;">${order.paymentMethod}</div>
          </div>
        </td>
      </tr>
    </table>

    <!-- Packing Checklist -->
    <div style="background:#ffffff; border:1px solid #e2e8f0; border-radius:12px; padding:18px 20px; margin-bottom:22px;">
      <div style="font-size:10px; font-weight:700; letter-spacing:0.14em; text-transform:uppercase; color:#64748b; margin-bottom:10px;">Packing Checklist</div>
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <thead>
          <tr>
            <th align="left" style="font-size:10px; font-weight:700; color:#64748b; text-transform:uppercase; padding-bottom:8px; border-bottom:1px solid #e2e8f0;">Product</th>
            <th align="center" style="font-size:10px; font-weight:700; color:#64748b; text-transform:uppercase; padding-bottom:8px; border-bottom:1px solid #e2e8f0;">Qty</th>
          </tr>
        </thead>
        <tbody>
          ${itemsRows}
        </tbody>
      </table>
    </div>

    <!-- Fulfillment Instructions -->
    <div style="background:#fffbeb; border:1px solid #fde68a; border-left:3px solid #d97706; border-radius:10px; padding:15px 16px; font-size:12px; color:#92400e; line-height:1.6;">
      <strong>Next Steps:</strong> Sign in to your Seller Portal, confirm item availability, generate the shipping label, affix the barcode clearly, and schedule courier dispatch.
    </div>
  `;

  const html = buildEmailWrapper({
    previewText: `New Order #${orderNum} (${totalQty} items). Estimated earnings: ₹${sellerPayout}.`,
    badgeText: "NEW ORDER RECEIVED",
    badgeColor: "#c2410c",
    badgeBg: "#fff7ed",
    heading: `New Order #${orderNum}`,
    subheading: `Dear ${sellerName}, a new purchase has been placed. Please review and prepare it for dispatch.`,
    bodyHtml,
    ctaText: "Manage Order in Seller Hub",
    ctaUrl: `${FRONTEND_URL}/business/orders`
  });

  return sendEmail({ to: sellerEmail, subject, html });
};

/**
 * 5. Customer Order Status Update Email (Shipped, Out for Delivery, Delivered, Cancelled)
 */
export const sendCustomerOrderStatusUpdateEmail = async (order, targetStatus, customDetails = {}) => {
  if (!order || !order.customer?.email) return;

  const orderNum = order.orderNumber || String(order._id).slice(-8).toUpperCase();
  const customerName = order.customer?.name || "Customer";
  const trackingInfo = resolveOrderTrackingInfo(order);
  const waybill = trackingInfo.waybill;
  const trackingUrl = trackingInfo.trackingUrl;
  const courierBrand = trackingInfo.provider === "SHADOWFAX" ? "Shadowfax Express" : "Delhivery Express";
  const courierBadge = trackingInfo.provider === "SHADOWFAX" ? "SHADOWFAX EXPRESS" : "DELHIVERY EXPRESS";
  const courierExec = trackingInfo.provider === "SHADOWFAX" ? "Shadowfax" : "Delhivery";

  let badgeText = "ORDER UPDATE";
  let badgeColor = "#1e293b";
  let badgeBg = "#f1f5f9";
  let heading = `Order Update: #${orderNum}`;
  let subheading = `Your order status has been updated.`;
  let subject = `Order #${orderNum} Status Update | ${COMPANY_NAME}`;
  let ctaText = "View Order Details";
  let ctaUrl = `${FRONTEND_URL}/orders`;

  let statusCardContent = "";

  switch (targetStatus) {
    case "CONFIRMED":
      subject = `Order #${orderNum} Confirmed | ${COMPANY_NAME}`;
      badgeText = "ORDER CONFIRMED";
      badgeColor = "#15803d";
      badgeBg = "#f0fdf4";
      heading = "Order Confirmed";
      subheading = `Thank you, ${customerName}. Order #${orderNum} has been confirmed and is now being prepared for shipment.`;
      ctaText = "View Order Details";
      ctaUrl = `${FRONTEND_URL}/orders`;

      statusCardContent = `
        <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-left:3px solid #15803d; border-radius:12px; padding:18px; margin-bottom:22px;">
          <div style="font-size:13px; font-weight:700; color:#166534; margin-bottom:4px;">Order Verified &amp; Assigned</div>
          <div style="font-size:12px; color:#15803d; line-height:1.55;">
            The seller has accepted your order and courier pickup is being arranged.
          </div>
        </div>
      `;
      break;

    case "PROCESSING":
      subject = `Order #${orderNum} Is Being Prepared | ${COMPANY_NAME}`;
      badgeText = "PROCESSING";
      badgeColor = "#334155";
      badgeBg = "#f1f5f9";
      heading = "Your Order Is Being Prepared";
      subheading = `Dear ${customerName}, our seller is picking and inspecting the items in order #${orderNum}.`;
      ctaText = "View Order Status";
      ctaUrl = `${FRONTEND_URL}/orders`;

      statusCardContent = `
        <div style="background:#f8fafc; border:1px solid #e2e8f0; border-left:3px solid #334155; border-radius:12px; padding:18px; margin-bottom:22px;">
          <div style="font-size:13px; font-weight:700; color:#0f172a; margin-bottom:4px;">Quality Inspection in Progress</div>
          <div style="font-size:12px; color:#475569; line-height:1.55;">
            Your items are undergoing quality verification prior to packaging. We will notify you once packed.
          </div>
        </div>
      `;
      break;

    case "PACKED":
      subject = `Order #${orderNum} Packed & Ready for Dispatch | ${COMPANY_NAME}`;
      badgeText = "PACKED & READY";
      badgeColor = "#0e7490";
      badgeBg = "#ecfeff";
      heading = "Your Order Is Packed";
      subheading = `Dear ${customerName}, order #${orderNum} is securely packed and awaiting courier pickup.`;
      ctaText = "Track Order";
      ctaUrl = `${FRONTEND_URL}/orders`;

      statusCardContent = `
        <div style="background:#ecfeff; border:1px solid #a5f3fc; border-left:3px solid #0e7490; border-radius:12px; padding:18px; margin-bottom:22px;">
          <div style="font-size:13px; font-weight:700; color:#155e75; margin-bottom:4px;">Sealed for Courier Handover</div>
          <div style="font-size:12px; color:#0e7490; line-height:1.55;">
            Your shipping label has been generated and affixed. Courier pickup will be completed shortly.
          </div>
        </div>
      `;
      break;

    case "SHIPPED":
      subject = `Order #${orderNum} Dispatched via ${courierBrand} | ${COMPANY_NAME}`;
      badgeText = "DISPATCHED";
      badgeColor = "#1d4ed8";
      badgeBg = "#eff6ff";
      heading = "Your Order Is in Transit";
      subheading = `Dear ${customerName}, order #${orderNum} has been handed over to ${courierBrand} for delivery.`;
      ctaText = "Track Shipment";
      ctaUrl = trackingUrl || `${FRONTEND_URL}/orders`;

      statusCardContent = `
        <div style="background:#0f172a; border-radius:12px; padding:20px; margin-bottom:22px; color:#ffffff; border:1px solid #1e293b;">
          <table width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td>
                <div style="font-size:10px; font-weight:700; letter-spacing:0.15em; text-transform:uppercase; color:#94a3b8;">Logistics Partner</div>
                <div style="font-size:15px; font-weight:800; color:#ffffff; margin-top:3px;">${courierBadge}</div>
              </td>
              ${waybill ? `
                <td align="right">
                  <div style="font-size:10px; font-weight:700; letter-spacing:0.15em; text-transform:uppercase; color:#94a3b8;">Waybill / AWB No.</div>
                  <div style="font-size:15px; font-weight:800; color:#4ade80; font-family:'Courier New',Courier,monospace; margin-top:3px;">
                    ${trackingUrl ? `<a href="${trackingUrl}" target="_blank" style="color:#4ade80; text-decoration:underline;">${waybill}</a>` : waybill}
                  </div>
                </td>
              ` : ""}
            </tr>
          </table>
        </div>
      `;
      break;

    case "OUT_FOR_DELIVERY":
      subject = `Order #${orderNum} Is Out for Delivery | ${COMPANY_NAME}`;
      badgeText = "OUT FOR DELIVERY";
      badgeColor = "#b45309";
      badgeBg = "#fffbeb";
      heading = "Arriving Today";
      subheading = `The ${courierExec} delivery executive is on the way with order #${orderNum}.`;
      ctaText = "Track Delivery";
      ctaUrl = trackingUrl || `${FRONTEND_URL}/orders`;

      statusCardContent = `
        <div style="background:#fffbeb; border:1px solid #fde68a; border-left:3px solid #b45309; border-radius:12px; padding:18px; margin-bottom:22px;">
          <div style="font-size:13px; font-weight:700; color:#92400e; margin-bottom:4px;">Scheduled for Delivery Today</div>
          <div style="font-size:12px; color:#78350f; line-height:1.55;">
            Please ensure someone is available at the delivery address to receive the parcel.
            ${order.paymentMethod === "COD" && order.codDueAmount > 0 ? `<br/><br/><strong>Cash on Delivery Balance:</strong> Please keep <strong>₹${Number(order.codDueAmount).toLocaleString("en-IN")}</strong> ready in cash or UPI for the delivery agent.` : ""}
          </div>
        </div>
      `;
      break;

    case "DELIVERED":
      subject = `Order #${orderNum} Delivered | ${COMPANY_NAME}`;
      badgeText = "DELIVERED";
      badgeColor = "#15803d";
      badgeBg = "#f0fdf4";
      heading = "Order Delivered";
      subheading = `Your order #${orderNum} has been delivered. Thank you for shopping with ${COMPANY_NAME}.`;
      ctaText = "Review Your Order";
      ctaUrl = `${FRONTEND_URL}/orders`;

      statusCardContent = `
        <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-radius:12px; padding:20px; margin-bottom:22px; text-align:center;">
          <div style="font-size:14px; font-weight:800; color:#166534; margin-bottom:4px;">Successfully Delivered by ${courierBrand}</div>
          <div style="font-size:12px; color:#15803d;">We welcome your feedback on the products you received.</div>
        </div>
      `;
      break;

    case "RETURNED":
      subject = `Return Received for Order #${orderNum} | ${COMPANY_NAME}`;
      badgeText = "RETURN PROCESSED";
      badgeColor = "#475569";
      badgeBg = "#f1f5f9";
      heading = "Return Package Received";
      subheading = `The returned shipment for order #${orderNum} has been received at our facility.`;
      ctaText = "View Orders";
      ctaUrl = `${FRONTEND_URL}/orders`;

      statusCardContent = `
        <div style="background:#f8fafc; border:1px solid #e2e8f0; border-left:3px solid #475569; border-radius:12px; padding:18px; margin-bottom:22px;">
          <div style="font-size:13px; font-weight:700; color:#0f172a; margin-bottom:4px;">Return Received &amp; Verified</div>
          <div style="font-size:12px; color:#475569; line-height:1.55;">
            The returned items have been inspected. Any applicable refund will be processed per our return policy.
          </div>
        </div>
      `;
      break;

    case "CANCELLED":
      subject = `Order #${orderNum} Cancelled | ${COMPANY_NAME}`;
      badgeText = "ORDER CANCELLED";
      badgeColor = "#b91c1c";
      badgeBg = "#fef2f2";
      heading = "Order Cancelled";
      subheading = `Order #${orderNum} has been cancelled as confirmed below.`;
      ctaText = "Visit Storefront";
      ctaUrl = `${FRONTEND_URL}/`;

      statusCardContent = `
        <div style="background:#fef2f2; border:1px solid #fecaca; border-left:3px solid #b91c1c; border-radius:12px; padding:18px; margin-bottom:22px;">
          <div style="font-size:13px; font-weight:700; color:#991b1b; margin-bottom:4px;">Cancellation Reason</div>
          <div style="font-size:12px; color:#7f1d1d; line-height:1.55;">${customDetails.reason || order.refundReason || "Cancelled upon request"}</div>
          ${order.refundAmount > 0 ? `
            <div style="margin-top:12px; padding-top:12px; border-top:1px solid #fecaca; font-size:12px; color:#991b1b;">
              <strong>Refund Initiated:</strong> A refund of <strong>₹${Number(order.refundAmount).toLocaleString("en-IN")}</strong> has been initiated to your original payment method and typically settles within 2-5 business days.
            </div>
          ` : ""}
        </div>
      `;
      break;

    case "CANCEL_REJECTED":
      subject = `Cancellation Request Declined: Order #${orderNum} | ${COMPANY_NAME}`;
      badgeText = "CANCELLATION DECLINED";
      badgeColor = "#b45309";
      badgeBg = "#fffbeb";
      heading = "Cancellation Request Update";
      subheading = `Your cancellation request for order #${orderNum} was declined after review. Your order remains active.`;
      ctaText = "View Order Details";
      ctaUrl = `${FRONTEND_URL}/orders`;

      statusCardContent = `
        <div style="background:#fffbeb; border:1px solid #fde68a; border-left:3px solid #b45309; border-radius:12px; padding:18px; margin-bottom:22px;">
          <div style="font-size:13px; font-weight:700; color:#92400e; margin-bottom:4px;">Review Note</div>
          <div style="font-size:12px; color:#78350f; line-height:1.55;">${customDetails.adminNote || customDetails.reason || "Your order is already under processing or cannot be cancelled at this stage."}</div>
        </div>
      `;
      break;

    default:
      break;
  }

  const bodyHtml = `
    ${statusCardContent}

    <!-- Order Summary Recap -->
    <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:18px; padding:18px 20px;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td>
            <div style="font-size:11px; font-weight:800; text-transform:uppercase; color:#94a3b8;">Order ID</div>
            <div style="font-size:14px; font-weight:800; color:#0f172a; margin-top:2px;">
              <a href="${FRONTEND_URL}/orders" target="_blank" style="color:#4f46e5; text-decoration:none; font-family:monospace; font-weight:900;">#${orderNum}</a>
            </div>
          </td>
          <td align="right">
            <div style="font-size:11px; font-weight:800; text-transform:uppercase; color:#94a3b8;">Total Items</div>
            <div style="font-size:14px; font-weight:800; color:#0f172a; margin-top:2px;">${(order.items || []).length} Product(s)</div>
          </td>
        </tr>
      </table>
    </div>
  `;

  const html = buildEmailWrapper({
    previewText: `${heading} - SmartOdisha Order #${orderNum}`,
    badgeText,
    badgeColor,
    badgeBg,
    heading,
    subheading,
    bodyHtml,
    ctaText,
    ctaUrl
  });

  return sendEmail({ to: order.customer.email, subject, html });
};

/**
 * 6. Password Changed Security Confirmation Email
 */
export const sendPasswordChangedEmail = async (email, name = "User") => {
  const subject = `Security Alert: Password Updated | ${COMPANY_NAME}`;

  const bodyHtml = `
    <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px; padding:20px; margin-bottom:20px;">
      <h3 style="margin:0 0 8px; color:#0f172a; font-size:15px; font-weight:700;">Dear ${name},</h3>
      <p style="margin:0; font-size:13px; color:#475569; line-height:1.6;">
        The password for your SmartOdisha account was successfully changed on <strong>${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })} IST</strong>.
      </p>
    </div>

    <div style="background:#fef2f2; border:1px solid #fecaca; border-left:3px solid #b91c1c; border-radius:10px; padding:16px; font-size:12px; color:#991b1b; line-height:1.6;">
      <strong>Did not authorize this change?</strong><br/>
      If you did not request this update, reset your password immediately and contact support at <a href="mailto:${SUPPORT_EMAIL}" style="color:#b91c1c; font-weight:700;">${SUPPORT_EMAIL}</a>.
    </div>
  `;

  const html = buildEmailWrapper({
    previewText: `Your SmartOdisha account password has been updated.`,
    badgeText: "SECURITY CONFIRMATION",
    badgeColor: "#15803d",
    badgeBg: "#f0fdf4",
    heading: "Password Updated",
    subheading: "Your account credentials were changed successfully.",
    bodyHtml,
    ctaText: "Sign In to Your Account",
    ctaUrl: `${FRONTEND_URL}/login`
  });

  return sendEmail({ to: email, subject, html });
};

/**
 * 7. Seller Approval Greeting
 */
export const sendSellerGreeting = async (email, sellerName = "Seller Partner") => {
  const subject = `Seller Store Approved: ${sellerName} | ${COMPANY_NAME}`;

  const bodyHtml = `
    <div style="background:#ffffff; border:1px solid #e2e8f0; border-radius:12px; padding:22px; margin-bottom:22px;">
      <h3 style="margin:0 0 8px; color:#0f172a; font-size:15px; font-weight:700;">Welcome to ${COMPANY_NAME} Business</h3>
      <p style="margin:0; font-size:14px; color:#475569; line-height:1.65;">
        Your seller application has been approved by the SmartOdisha verification team. Your storefront is now active and ready to reach customers across Odisha.
      </p>
    </div>

    <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px; padding:20px; margin-bottom:22px;">
      <div style="font-size:10px; font-weight:700; color:#64748b; text-transform:uppercase; letter-spacing:0.12em; margin-bottom:10px;">Onboarding Checklist</div>
      <ul style="margin:0; padding-left:18px; color:#334155; font-size:13px; line-height:1.85;">
        <li>Add your product listings and media in <strong>Products Catalog</strong></li>
        <li>Configure sizes, colors, and SKUs in <strong>Variant Studio</strong></li>
        <li>Verify your pickup address and courier dispatch pin</li>
        <li>Complete Bank &amp; KYC settings in <strong>Store Profile</strong> for payouts</li>
      </ul>
    </div>
  `;

  const html = buildEmailWrapper({
    previewText: `Your store ${sellerName} has been approved on SmartOdisha.`,
    badgeText: "SELLER ACCOUNT APPROVED",
    badgeColor: "#15803d",
    badgeBg: "#f0fdf4",
    heading: `Welcome Aboard, ${sellerName}`,
    subheading: `Your seller storefront is now active on ${COMPANY_NAME}.`,
    bodyHtml,
    ctaText: "Open Seller Dashboard",
    ctaUrl: `${FRONTEND_URL}/business/login`
  });

  return sendEmail({ to: email, subject, html });
};

/**
 * 8. Structured Email Renderer (Tables-based for consistent client rendering)
 */
export const renderMail = ({ heading, subheading, badgeText = "", blocks, highlight, items, totals, ctaUrl, ctaText }) => {
  const blocksHtml = (blocks || []).map(({ label, value }, idx, arr) => `
    <tr>
      <td style="padding:10px 0; ${idx < arr.length - 1 ? "border-bottom:1px solid #f1f5f9;" : ""} font-size:11px; color:#64748b; font-weight:700; text-transform:uppercase; letter-spacing:0.06em;">${label}</td>
      <td align="right" style="padding:10px 0; ${idx < arr.length - 1 ? "border-bottom:1px solid #f1f5f9;" : ""} font-size:13px; color:#0f172a; font-weight:700;">${value}</td>
    </tr>
  `).join("");

  const itemsHtml = Array.isArray(items) && items.length ? `
    <div style="margin-top:20px; border:1px solid #e2e8f0; border-radius:12px; overflow:hidden;">
      <table width="100%" cellpadding="12" cellspacing="0" border="0" style="background:#f8fafc; font-size:10px; font-weight:700; color:#64748b; text-transform:uppercase; letter-spacing:0.08em;">
        <tr>
          <td align="left">Product</td>
          <td align="center" width="50">Qty</td>
          <td align="right" width="90">Total</td>
        </tr>
      </table>
      <table width="100%" cellpadding="12" cellspacing="0" border="0" style="background:#ffffff; font-size:13px; color:#0f172a;">
        ${items.map(it => `
          <tr style="border-top:1px solid #f1f5f9;">
            <td align="left" style="font-weight:600;">${it.name}</td>
            <td align="center" style="font-weight:700; color:#0f172a;">${it.quantity}</td>
            <td align="right" style="font-weight:700;">₹${Number(it.lineTotal || (it.price * it.quantity)).toLocaleString("en-IN")}</td>
          </tr>
        `).join("")}
      </table>
    </div>
  ` : "";

  const highlightHtml = highlight ? `
    <div style="background:#f8fafc; border:1px solid #e2e8f0; border-left:3px solid #0f172a; color:#0f172a; padding:14px 16px; border-radius:10px; text-align:center; font-weight:700; font-size:13px; margin-bottom:20px;">
      ${highlight}
    </div>
  ` : "";

  const bodyHtml = `
    ${highlightHtml}
    <div style="background:#ffffff; border:1px solid #e2e8f0; border-radius:12px; padding:16px 20px; margin-bottom:20px;">
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        ${blocksHtml}
      </table>
    </div>
    ${itemsHtml}
  `;

  return buildEmailWrapper({
    badgeText,
    heading,
    subheading,
    bodyHtml,
    ctaText: ctaText || "",
    ctaUrl: ctaUrl || ""
  });
};

export const sendPasswordResetEmail = async (email, name, resetUrl) => {
  const subject = `Reset Your Password | ${COMPANY_NAME}`;
  const bodyHtml = `
    <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:12px; padding:20px; margin-bottom:22px;">
      <p style="font-size:14px; color:#334155; line-height:1.65; margin:0;">
        Dear ${name},<br/><br/>
        We received a request to reset the password for your SmartOdisha account. Click the button below to choose a new password. This link expires in 1 hour.
      </p>
    </div>
  `;

  const html = buildEmailWrapper({
    previewText: `Password reset instructions for your SmartOdisha account.`,
    badgeText: "SECURITY REQUEST",
    badgeColor: "#b91c1c",
    badgeBg: "#fef2f2",
    heading: "Reset Your Password",
    subheading: "Use the secure link below to update your password.",
    bodyHtml,
    ctaText: "Reset Password",
    ctaUrl: resetUrl
  });

  return sendEmail({ to: email, subject, html });
};

/**
 * 9. Seller Payout Processed Email (Detailed disbursement statement)
 */
export const sendSellerPayoutProcessedEmail = async ({
  sellerEmail,
  sellerName = "Seller Partner",
  amount,
  referenceId = "",
  note = "",
  remainingPending = 0,
  totalPaid = 0,
  bankDetails = null,
  upiId = ""
}) => {
  if (!sellerEmail) return;

  const formattedAmount = Number(amount || 0).toLocaleString("en-IN");
  const formattedPending = Number(remainingPending || 0).toLocaleString("en-IN");
  const formattedTotalPaid = Number(totalPaid || 0).toLocaleString("en-IN");
  const dateStr = new Date().toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });

  const subject = `Payout Disbursed: ₹${formattedAmount} | ${COMPANY_NAME}`;

  let accountDestHtml = "";
  if (upiId && upiId.trim()) {
    accountDestHtml = `
      <div style="font-size:12px; font-weight:700; color:#0f172a;">UPI ID: <span style="font-family:'Courier New',Courier,monospace; color:#0f172a;">${upiId.trim()}</span></div>
    `;
  } else if (bankDetails && (bankDetails.accountNumber || bankDetails.accountName)) {
    const maskedAcc = bankDetails.accountNumber ? `•••• ${String(bankDetails.accountNumber).slice(-4)}` : "Registered Bank Account";
    accountDestHtml = `
      <div style="font-size:12px; font-weight:700; color:#0f172a;">${bankDetails.bankName || "Bank Transfer"} (${maskedAcc})</div>
      ${bankDetails.ifscCode ? `<div style="font-size:11px; color:#64748b; font-family:'Courier New',Courier,monospace;">IFSC: ${bankDetails.ifscCode}</div>` : ""}
    `;
  } else {
    accountDestHtml = `<div style="font-size:12px; font-weight:700; color:#0f172a;">Registered Merchant Settlement Account</div>`;
  }

  const bodyHtml = `
    <!-- Large Disbursement Banner -->
    <div style="background:linear-gradient(135deg, #064e3b 0%, #065f46 100%); border-radius:14px; padding:24px; margin-bottom:22px; color:#ffffff; text-align:center;">
      <div style="font-size:10px; font-weight:700; letter-spacing:0.18em; text-transform:uppercase; color:#a7f3d0; margin-bottom:6px;">Disbursement Amount</div>
      <div style="font-size:34px; font-weight:800; color:#ffffff; letter-spacing:-0.02em;">₹${formattedAmount}</div>
      <div style="font-size:12px; color:#d1fae5; font-weight:600; margin-top:6px;">Processed by SmartOdisha Settlements</div>
    </div>

    <!-- Payout Breakdown Details -->
    <div style="background:#ffffff; border:1px solid #e2e8f0; border-radius:12px; padding:20px; margin-bottom:22px;">
      <div style="font-size:10px; font-weight:700; letter-spacing:0.14em; text-transform:uppercase; color:#64748b; margin-bottom:12px; border-bottom:1px solid #f1f5f9; padding-bottom:8px;">Settlement Breakdown</div>
      
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td style="padding:8px 0; border-bottom:1px solid #f8fafc; font-size:12px; color:#64748b; font-weight:600;">Transaction / UTR Reference</td>
          <td align="right" style="padding:8px 0; border-bottom:1px solid #f8fafc; font-size:13px; color:#0f172a; font-weight:700; font-family:'Courier New',Courier,monospace;">
            ${referenceId ? referenceId : "Direct Settlement"}
          </td>
        </tr>
        <tr>
          <td style="padding:8px 0; border-bottom:1px solid #f8fafc; font-size:12px; color:#64748b; font-weight:600;">Disbursement Date</td>
          <td align="right" style="padding:8px 0; border-bottom:1px solid #f8fafc; font-size:12px; color:#0f172a; font-weight:700;">
            ${dateStr}
          </td>
        </tr>
        <tr>
          <td style="padding:8px 0; border-bottom:1px solid #f8fafc; font-size:12px; color:#64748b; font-weight:600;">Settlement Destination</td>
          <td align="right" style="padding:8px 0; border-bottom:1px solid #f8fafc;">
            ${accountDestHtml}
          </td>
        </tr>
        ${note ? `
        <tr>
          <td style="padding:8px 0; border-bottom:1px solid #f8fafc; font-size:12px; color:#64748b; font-weight:600;">Settlement Remarks / Note</td>
          <td align="right" style="padding:8px 0; border-bottom:1px solid #f8fafc; font-size:12px; color:#0f172a; font-weight:600; max-width:260px;">
            ${note}
          </td>
        </tr>
        ` : ""}
      </table>
    </div>

    <!-- Wallet Balance Status After Payout -->
    <table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-bottom:22px;">
      <tr>
        <td width="50%" style="padding-right:7px;">
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:15px; text-align:center;">
            <div style="font-size:10px; font-weight:700; color:#64748b; text-transform:uppercase; letter-spacing:0.08em;">Remaining Pending Balance</div>
            <div style="font-size:18px; font-weight:800; color:#0f172a; margin-top:4px;">₹${formattedPending}</div>
          </div>
        </td>
        <td width="50%" style="padding-left:7px;">
          <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:15px; text-align:center;">
            <div style="font-size:10px; font-weight:700; color:#64748b; text-transform:uppercase; letter-spacing:0.08em;">Total Settled to Date</div>
            <div style="font-size:18px; font-weight:800; color:#15803d; margin-top:4px;">₹${formattedTotalPaid}</div>
          </div>
        </td>
      </tr>
    </table>

    <div style="background:#f0fdf4; border:1px solid #bbf7d0; border-left:3px solid #15803d; border-radius:10px; padding:14px 16px; font-size:12px; color:#166534; line-height:1.6;">
      <strong>Clearing Notice:</strong> This settlement has been authorized by our finance desk. IMPS and UPI transfers typically credit immediately; NEFT/RTGS settlements may take 2 to 24 bank working hours.
    </div>
  `;

  const html = buildEmailWrapper({
    previewText: `SmartOdisha Payout Disbursed: ₹${formattedAmount} transferred to your seller account.`,
    badgeText: "PAYOUT DISBURSED",
    badgeColor: "#15803d",
    badgeBg: "#f0fdf4",
    heading: `Payout Initiated: ₹${formattedAmount}`,
    subheading: `Dear ${sellerName}, your settlement transfer has been processed. Statement details are below.`,
    bodyHtml,
    ctaText: "View Earnings Statement",
    ctaUrl: `${FRONTEND_URL}/business/wallet`
  });

  return sendEmail({ to: sellerEmail, subject, html });
};

/**
 * 10. Seller Wallet Deduction Alert Email
 */
export const sendSellerWalletDeductionEmail = async ({
  sellerEmail,
  sellerName = "Seller Partner",
  amount,
  note = "",
  remainingPending = 0,
  proofImage = "",
  transactionId = ""
}) => {
  if (!sellerEmail) return;

  const formattedAmount = Number(amount || 0).toLocaleString("en-IN");
  const formattedPending = Number(remainingPending || 0).toLocaleString("en-IN");
  const dateStr = new Date().toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });

  const subject = `Wallet Adjustment Notice: -₹${formattedAmount} | ${COMPANY_NAME}`;

  const bodyHtml = `
    <!-- Deduction Alert Card -->
    <div style="background:linear-gradient(135deg, #7f1d1d 0%, #991b1b 100%); border-radius:14px; padding:24px; margin-bottom:22px; color:#ffffff; text-align:center;">
      <div style="font-size:10px; font-weight:700; letter-spacing:0.18em; text-transform:uppercase; color:#fca5a5; margin-bottom:6px;">Settlement Adjustment</div>
      <div style="font-size:34px; font-weight:800; color:#ffffff; letter-spacing:-0.02em;">-₹${formattedAmount}</div>
      <div style="font-size:12px; color:#fecaca; font-weight:600; margin-top:6px;">Adjusted from Pending Wallet Balance</div>
    </div>

    <!-- Reason & Deduction Audit Details -->
    <div style="background:#ffffff; border:1px solid #e2e8f0; border-radius:12px; padding:20px; margin-bottom:22px;">
      <div style="font-size:10px; font-weight:700; letter-spacing:0.14em; text-transform:uppercase; color:#64748b; margin-bottom:12px; border-bottom:1px solid #f1f5f9; padding-bottom:8px;">Adjustment Statement</div>
      
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td style="padding:8px 0; border-bottom:1px solid #f8fafc; font-size:12px; color:#64748b; font-weight:600;">Reason / Remark</td>
          <td align="right" style="padding:8px 0; border-bottom:1px solid #f8fafc; font-size:13px; color:#991b1b; font-weight:700;">
            ${note || "Settlement Adjustment / Return Fee / Penalty"}
          </td>
        </tr>
        <tr>
          <td style="padding:8px 0; border-bottom:1px solid #f8fafc; font-size:12px; color:#64748b; font-weight:600;">Adjustment Date</td>
          <td align="right" style="padding:8px 0; border-bottom:1px solid #f8fafc; font-size:12px; color:#0f172a; font-weight:700;">
            ${dateStr}
          </td>
        </tr>
        ${transactionId ? `
        <tr>
          <td style="padding:8px 0; border-bottom:1px solid #f8fafc; font-size:12px; color:#64748b; font-weight:600;">Transaction ID</td>
          <td align="right" style="padding:8px 0; border-bottom:1px solid #f8fafc; font-size:12px; color:#0f172a; font-family:'Courier New',Courier,monospace; font-weight:700;">
            ${transactionId}
          </td>
        </tr>
        ` : ""}
        <tr>
          <td style="padding:8px 0; font-size:12px; color:#64748b; font-weight:600;">Updated Pending Balance</td>
          <td align="right" style="padding:8px 0; font-size:14px; color:#0f172a; font-weight:800;">
            ₹${formattedPending}
          </td>
        </tr>
      </table>

      ${proofImage ? `
        <div style="margin-top:16px; padding-top:16px; border-top:1px solid #f1f5f9;">
          <div style="font-size:10px; font-weight:700; color:#64748b; text-transform:uppercase; margin-bottom:8px;">Supporting Document</div>
          <a href="${proofImage}" target="_blank" style="display:inline-block; border-radius:10px; overflow:hidden; border:1px solid #e2e8f0; text-decoration:none;">
            <img src="${proofImage}" alt="Adjustment Documentation" style="max-height:160px; max-width:100%; object-fit:cover; display:block;" />
            <div style="padding:6px 12px; background:#f8fafc; font-size:11px; font-weight:600; color:#0f172a; text-align:center;">View Full Document</div>
          </a>
        </div>
      ` : ""}
    </div>

    <!-- Dispute / Help Notice -->
    <div style="background:#fef2f2; border:1px solid #fecaca; border-left:3px solid #b91c1c; border-radius:10px; padding:15px 16px; font-size:12px; color:#991b1b; line-height:1.6;">
      <strong>Clarification or Dispute:</strong> If you require clarification regarding this adjustment, please raise a support inquiry with our merchant support desk.
    </div>
  `;

  const html = buildEmailWrapper({
    previewText: `Notice: Wallet adjustment of -₹${formattedAmount} applied to your seller account.`,
    badgeText: "WALLET ADJUSTMENT",
    badgeColor: "#b91c1c",
    badgeBg: "#fef2f2",
    heading: `Wallet Adjustment: -₹${formattedAmount}`,
    subheading: `Dear ${sellerName}, an adjustment has been recorded on your pending balance.`,
    bodyHtml,
    ctaText: "View Wallet Statement",
    ctaUrl: `${FRONTEND_URL}/business/wallet`
  });

  return sendEmail({ to: sellerEmail, subject, html });
};

/**
 * 11. Seller Order Cancelled Alert Email
 */
export const sendSellerOrderCancelledAlertEmail = async (sellerEmail, sellerName = "Seller Partner", order, reason = "") => {
  if (!sellerEmail || !order) return;

  const orderNum = order.orderNumber || String(order._id).slice(-8).toUpperCase();
  const subject = `Order #${orderNum} Cancelled: Do Not Dispatch | ${COMPANY_NAME}`;

  const itemsRows = (order.items || []).map(it => {
    const productUrl = it.product ? `${FRONTEND_URL}/products/${it.product}` : `${FRONTEND_URL}/business/products`;
    return `
      <tr>
        <td style="padding:8px 0; border-bottom:1px solid #f1f5f9; font-size:13px; font-weight:600; color:#0f172a;">
          <a href="${productUrl}" target="_blank" style="color:#0f172a; text-decoration:none; font-weight:700;">${it.name}</a>
        </td>
        <td align="center" style="padding:8px 0; border-bottom:1px solid #f1f5f9; font-size:13px; font-weight:700; color:#991b1b;">
          ${it.quantity}
        </td>
      </tr>
    `;
  }).join("");

  const bodyHtml = `
    <div style="background:#fef2f2; border:1px solid #fecaca; border-left:3px solid #b91c1c; border-radius:12px; padding:18px; margin-bottom:22px;">
      <div style="font-size:13px; font-weight:700; color:#991b1b; margin-bottom:4px;">Dispatch Hold Notice</div>
      <div style="font-size:13px; color:#7f1d1d; line-height:1.55;">
        Order <strong>#${orderNum}</strong> has been cancelled.<br/><br/>
        <strong>Important:</strong> Do not pack or hand over this shipment to the courier executive.
      </div>
      ${reason ? `
        <div style="margin-top:12px; padding-top:12px; border-top:1px solid #fecaca; font-size:12px; color:#991b1b;">
          <strong>Reason:</strong> ${reason}
        </div>
      ` : ""}
    </div>

    <!-- Items List -->
    <div style="background:#ffffff; border:1px solid #e2e8f0; border-radius:12px; padding:18px 20px; margin-bottom:20px;">
      <div style="font-size:10px; font-weight:700; letter-spacing:0.12em; text-transform:uppercase; color:#64748b; margin-bottom:10px;">Cancelled Order Items (Inventory Restored)</div>
      <table width="100%" cellpadding="0" cellspacing="0" border="0">
        ${itemsRows}
      </table>
    </div>

    <div style="background:#f8fafc; border:1px solid #e2e8f0; border-radius:10px; padding:14px 16px; font-size:12px; color:#475569;">
      The stock quantities for the items above have been automatically restored to your inventory.
    </div>
  `;

  const html = buildEmailWrapper({
    previewText: `Order #${orderNum} has been cancelled. Do not dispatch this shipment.`,
    badgeText: "ORDER CANCELLED",
    badgeColor: "#b91c1c",
    badgeBg: "#fef2f2",
    heading: `Order #${orderNum} Cancelled`,
    subheading: `Dear ${sellerName}, please halt fulfillment and dispatch for this order.`,
    bodyHtml,
    ctaText: "Open Seller Orders",
    ctaUrl: `${FRONTEND_URL}/business/orders`
  });

  return sendEmail({ to: sellerEmail, subject, html });
};
