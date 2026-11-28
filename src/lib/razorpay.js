import Razorpay from "razorpay";
import axios from "axios";

export const isRazorpayConfigured = () => {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
};

export const getRazorpayInstance = () => {
  const keyId = process.env.RAZORPAY_KEY_ID || "";
  const keySecret = process.env.RAZORPAY_KEY_SECRET || "";
  if (!keyId || !keySecret) {
    throw new Error("razorpay_not_configured");
  }
  return new Razorpay({
    key_id: keyId,
    key_secret: keySecret
  });
};

// Axios client for Razorpay v2 Accounts / Route APIs
export const razorpayApi = axios.create({
  baseURL: "https://api.razorpay.com"
});

razorpayApi.interceptors.request.use((config) => {
  const keyId = process.env.RAZORPAY_KEY_ID || "";
  const keySecret = process.env.RAZORPAY_KEY_SECRET || "";
  const authToken = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  config.headers.Authorization = `Basic ${authToken}`;
  config.headers["Content-Type"] = "application/json";
  return config;
});

export default {
  isRazorpayConfigured,
  getRazorpayInstance,
  razorpayApi
};
