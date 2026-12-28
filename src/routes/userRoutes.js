import express from "express";
import { auth, requireRole } from "../middleware/auth.js";
import Customer from "../models/Customer.js";

const router = express.Router();

router.get("/me", auth, async (req, res) => {
  if (req.user.role === "admin") {
    const Admin = (await import("../models/Admin.js")).default;
    const admin = await Admin.findById(req.user.id).select("name email");
    if (!admin) return res.status(404).json({ error: "not found" });
    return res.json({
      id: admin._id.toString(),
      name: admin.name,
      email: admin.email,
      role: "admin"
    });
  }

  const user = await Customer.findById(req.user.id).select("name email phone address avatar isKycComplete kyc savedAddresses");
  if (!user) return res.status(404).json({ error: "not found" });
  res.json({
    id: user._id.toString(),
    name: user.name,
    email: user.email || "",
    phone: user.phone,
    address: user.address || "",
    avatar: user.avatar || "",
    isKycComplete: !!user.isKycComplete,
    kyc: user.kyc || {},
    savedAddresses: user.savedAddresses || [],
    role: "customer"
  });
});

router.put("/profile", auth, requireRole("customer"), async (req, res) => {
  const payload = req.body || {};
  const user = await Customer.findById(req.user.id);
  if (!user) return res.status(404).json({ error: "not found" });

  if (typeof payload.name === "string" && payload.name.trim()) {
    user.name = payload.name.trim();
  }
  if (typeof payload.avatar === "string") {
    user.avatar = payload.avatar.trim();
  }
  
  await user.save();

  res.json({
    name: user.name,
    avatar: user.avatar
  });
});

const sanitizeAndValidateAddress = (body = {}) => {
  const fullName = String(body.fullName || "").trim();
  const rawPhone = String(body.phone || "").replace(/\D/g, "");
  const phone = rawPhone.length > 10 ? rawPhone.slice(-10) : rawPhone;
  const addressLine1 = String(body.addressLine1 || "").trim();
  const addressLine2 = String(body.addressLine2 || "").trim();
  const city = String(body.city || "").trim();
  const district = String(body.district || "").trim();
  const state = String(body.state || "").trim();
  const pincode = String(body.pincode || "").replace(/\D/g, "").slice(0, 6);
  const isDefault = Boolean(body.isDefault);

  if (!fullName) return { error: "Full name is required" };
  if (phone.length !== 10) return { error: "Phone number must be 10 digits" };
  if (!addressLine1) return { error: "Address Line 1 is required" };
  if (!city) return { error: "City is required" };
  if (!state) return { error: "State is required" };
  if (pincode.length !== 6) return { error: "Pincode must be 6 digits" };

  return {
    data: {
      fullName,
      phone,
      addressLine1,
      addressLine2,
      city,
      district: district || city,
      state,
      pincode,
      isDefault
    }
  };
};

// Saved Addresses endpoints
router.get("/addresses", auth, requireRole("customer"), async (req, res) => {
  try {
    const user = await Customer.findById(req.user.id).select("savedAddresses");
    if (!user) return res.status(404).json({ error: "not found" });
    res.json(user.savedAddresses || []);
  } catch (err) {
    console.error("Get addresses error:", err);
    res.status(500).json({ error: "Failed to load addresses" });
  }
});

router.post("/addresses", auth, requireRole("customer"), async (req, res) => {
  try {
    const user = await Customer.findById(req.user.id);
    if (!user) return res.status(404).json({ error: "not found" });

    const { data: address, error } = sanitizeAndValidateAddress(req.body);
    if (error) return res.status(400).json({ error });

    const isFirstAddress = user.savedAddresses.length === 0;
    if (isFirstAddress) {
      address.isDefault = true;
    } else if (address.isDefault) {
      user.savedAddresses.forEach(addr => { addr.isDefault = false; });
    }

    user.savedAddresses.push(address);
    await user.save();
    res.status(201).json(user.savedAddresses[user.savedAddresses.length - 1]);
  } catch (err) {
    console.error("Create address error:", err);
    res.status(400).json({ error: err?.message || "Failed to save address" });
  }
});

router.put("/addresses/:id", auth, requireRole("customer"), async (req, res) => {
  try {
    const user = await Customer.findById(req.user.id);
    if (!user) return res.status(404).json({ error: "not found" });

    const addressId = req.params.id;
    const address = user.savedAddresses.id(addressId);
    if (!address) return res.status(404).json({ error: "address not found" });

    const { data: updates, error } = sanitizeAndValidateAddress({
      fullName: req.body?.fullName ?? address.fullName,
      phone: req.body?.phone ?? address.phone,
      addressLine1: req.body?.addressLine1 ?? address.addressLine1,
      addressLine2: req.body?.addressLine2 ?? address.addressLine2,
      city: req.body?.city ?? address.city,
      district: req.body?.district ?? address.district,
      state: req.body?.state ?? address.state,
      pincode: req.body?.pincode ?? address.pincode,
      isDefault: req.body?.isDefault ?? address.isDefault
    });
    if (error) return res.status(400).json({ error });

    if (updates.isDefault) {
      user.savedAddresses.forEach(addr => { addr.isDefault = false; });
    }

    address.fullName = updates.fullName;
    address.phone = updates.phone;
    address.addressLine1 = updates.addressLine1;
    address.addressLine2 = updates.addressLine2;
    address.city = updates.city;
    address.district = updates.district;
    address.state = updates.state;
    address.pincode = updates.pincode;
    address.isDefault = updates.isDefault;

    if (user.savedAddresses.length === 1) {
      address.isDefault = true;
    }

    await user.save();
    res.json(address);
  } catch (err) {
    console.error("Update address error:", err);
    res.status(400).json({ error: err?.message || "Failed to update address" });
  }
});

router.delete("/addresses/:id", auth, requireRole("customer"), async (req, res) => {
  try {
    const user = await Customer.findById(req.user.id);
    if (!user) return res.status(404).json({ error: "not found" });

    const addressId = req.params.id;
    const target = user.savedAddresses.id(addressId);
    if (!target) return res.status(404).json({ error: "address not found" });
    const wasDefault = Boolean(target.isDefault);

    user.savedAddresses.pull(addressId);
    if (wasDefault && user.savedAddresses.length > 0 && !user.savedAddresses.some(a => a.isDefault)) {
      user.savedAddresses[0].isDefault = true;
    }

    await user.save();
    res.json({ message: "address deleted" });
  } catch (err) {
    console.error("Delete address error:", err);
    res.status(500).json({ error: "Failed to delete address" });
  }
});

router.post("/addresses/:id/set-default", auth, requireRole("customer"), async (req, res) => {
  try {
    const user = await Customer.findById(req.user.id);
    if (!user) return res.status(404).json({ error: "not found" });

    const addressId = req.params.id;
    if (!user.savedAddresses.id(addressId)) {
      return res.status(404).json({ error: "address not found" });
    }

    user.savedAddresses.forEach(addr => {
      addr.isDefault = addr._id.toString() === addressId;
    });

    await user.save();
    res.json(user.savedAddresses);
  } catch (err) {
    console.error("Set default address error:", err);
    res.status(500).json({ error: "Failed to set default address" });
  }
});

router.put("/change-password", auth, requireRole("customer"), async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: "missing_fields" });
    }

    const user = await Customer.findById(req.user.id);
    if (!user) return res.status(404).json({ error: "not found" });

    const isPasswordValid = await user.comparePassword(currentPassword);
    if (!isPasswordValid) {
      return res.status(401).json({ error: "invalid_current_password" });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ error: "password_too_short" });
    }

    user.password = newPassword;
    await user.save();

    res.json({ message: "password_updated" });
  } catch (err) {
    console.error("Change password error:", err);
    res.status(500).json({ error: "server_error" });
  }
});

router.put("/kyc", auth, requireRole("customer"), async (req, res) => {
  try {
    const payload = req.body || {};
    const user = await Customer.findById(req.user.id);
    if (!user) return res.status(404).json({ error: "not found" });

    const allowed = ["fullName", "addressLine1", "addressLine2", "city", "district", "state", "pincode"];
    const existingKyc = user.kyc && typeof user.kyc.toObject === "function" ? user.kyc.toObject() : { ...(user.kyc || {}) };
    const kyc = { ...existingKyc };

    for (const k of allowed) {
      if (typeof payload[k] === "string") {
        let value = payload[k].trim();
        if (k === "pincode") value = value.replace(/\D/g, "").slice(0, 6);
        kyc[k] = value;
      }
    }

    if (kyc.pincode && kyc.pincode.length !== 6) {
      return res.status(400).json({ error: "Pincode must be 6 digits" });
    }

    const requiredFilled = Boolean(kyc.fullName && kyc.addressLine1 && kyc.city && kyc.district && kyc.state && kyc.pincode);
    user.kyc = kyc;
    user.isKycComplete = requiredFilled;

    if (requiredFilled) {
      user.address = `${kyc.addressLine1}${kyc.addressLine2 ? `, ${kyc.addressLine2}` : ''}, ${kyc.city}, ${kyc.district}, ${kyc.state} - ${kyc.pincode}`;
    }

    await user.save();
    res.json({ isKycComplete: user.isKycComplete, kyc: user.kyc, address: user.address });
  } catch (err) {
    console.error("Update KYC error:", err);
    res.status(500).json({ error: "Failed to update KYC details" });
  }
});

export default router;
