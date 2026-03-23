// src/controllers/cartoffersController.js
const CartOffer = require("../models/cartoffersModel");
const { CART_OFFER_TYPES } = require("../models/cartoffersModel");
const { uploadBase64ImageToS3, getS3ObjectUrl } = require("../utils/awsS3");

// Create (no upsert) — allows multiple offers of the same type by threshold
exports.createOffer = async (req, res) => {
  try {
    const { businessId, type, threshold, percentOff, isActive, title, description } = req.body;

    if (!businessId) {
      return res.status(400).json({ success: false, message: "businessId required" });
    }
    if (!type || !CART_OFFER_TYPES.includes(type)) {
      return res.status(400).json({ success: false, message: "invalid type" });
    }
    if (threshold == null) {
      return res.status(400).json({ success: false, message: "threshold required" });
    }

    const body = {
      businessId,
      type,
      threshold: Number(threshold) || 0,
      isActive: !!isActive,
    };

    // Add optional fields
    if (title) body.title = title;
    if (description) body.description = description;

    // Handle image upload if provided
    console.log("DEBUG: req.files:", req.files);
    console.log("DEBUG: req.file:", req.file);
    console.log("DEBUG: req.body:", req.body);
    
    if (req.file) {
      try {
        console.log("DEBUG: Processing file:", req.file.originalname, req.file.mimetype, req.file.size);
        const file = req.file; // Use req.file for single file upload
        const base64Data = `data:${file.mimetype};base64,${file.buffer.toString("base64")}`;
        const s3Key = await uploadBase64ImageToS3(base64Data);
        const s3Url = getS3ObjectUrl(s3Key);
        body.bannerImage = s3Url;
        console.log("DEBUG: Uploaded to S3:", s3Url);
      } catch (uploadError) {
        console.error("Error uploading banner image to S3:", uploadError);
        return res.status(500).json({ 
          success: false, 
          message: "Failed to upload banner image" 
        });
      }
    } else {
      console.log("DEBUG: No file uploaded");
    }

    if (type === "PERCENT_OFF_THRESHOLD") {
      if (percentOff == null) {
        return res.status(400).json({
          success: false,
          message: "percentOff required for percent offer",
        });
      }
      body.percentOff = Number(percentOff);
      if (Number.isNaN(body.percentOff) || body.percentOff < 0 || body.percentOff > 100) {
        return res.status(400).json({
          success: false,
          message: "percentOff must be 0–100",
        });
      }
    }

    const doc = await CartOffer.create(body);
    return res.json({ success: true, data: doc });
  } catch (e) {
    // Handle duplicates from unique index (businessId, type, threshold)
    if (e && e.code === 11000) {
      return res.status(409).json({
        success: false,
        message:
          "An offer with the same type and threshold already exists for this business.",
      });
    }
    return res.status(500).json({ success: false, message: e.message });
  }
};

// List all offers for a business
exports.listOffers = async (req, res) => {
  try {
    const { businessId } = req.query;
    if (!businessId) {
      return res.status(400).json({ success: false, message: "businessId required" });
    }

    const rows = await CartOffer.find({ businessId }).sort({
      type: 1,
      threshold: 1,
      createdAt: 1,
    });
    return res.json({ success: true, data: rows });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
};

// Update by id (change threshold/percentOff/isActive)
exports.updateOffer = async (req, res) => {
  try {
    const { id } = req.params;
    const { threshold, percentOff, isActive, title, description } = req.body;

    const body = {};
    if (threshold != null) body.threshold = Number(threshold);
    if (isActive != null) body.isActive = !!isActive;
    if (title != null) body.title = title;
    if (description != null) body.description = description;
    
    // Handle image upload if provided
    console.log("DEBUG UPDATE: req.files:", req.files);
    console.log("DEBUG UPDATE: req.file:", req.file);
    console.log("DEBUG UPDATE: req.body:", req.body);
    
    if (req.file) {
      try {
        console.log("DEBUG UPDATE: Processing file:", req.file.originalname, req.file.mimetype, req.file.size);
        const file = req.file; // Use req.file for single file upload
        const base64Data = `data:${file.mimetype};base64,${file.buffer.toString("base64")}`;
        const s3Key = await uploadBase64ImageToS3(base64Data);
        const s3Url = getS3ObjectUrl(s3Key);
        body.bannerImage = s3Url;
        console.log("DEBUG UPDATE: Uploaded to S3:", s3Url);
      } catch (uploadError) {
        console.error("Error uploading banner image to S3:", uploadError);
        return res.status(500).json({ 
          success: false, 
          message: "Failed to upload banner image" 
        });
      }
    } else {
      console.log("DEBUG UPDATE: No file uploaded");
    }
    
    if (percentOff != null) {
      const p = Number(percentOff);
      if (Number.isNaN(p) || p < 0 || p > 100) {
        return res.status(400).json({ success: false, message: "percentOff must be 0–100" });
      }
      body.percentOff = p;
    }

    const doc = await CartOffer.findByIdAndUpdate(id, body, { new: true, runValidators: true });
    if (!doc) {
      return res.status(404).json({ success: false, message: "Offer not found" });
    }
    return res.json({ success: true, data: doc });
  } catch (e) {
    if (e && e.code === 11000) {
      // If threshold changed and now conflicts with another doc of same (businessId,type,threshold)
      return res.status(409).json({
        success: false,
        message:
          "An offer with the same type and threshold already exists for this business.",
      });
    }
    return res.status(500).json({ success: false, message: e.message });
  }
};

// Toggle active by id
exports.toggleOffer = async (req, res) => {
  try {
    const { id } = req.params;
    const { isActive } = req.body;

    const doc = await CartOffer.findByIdAndUpdate(
      id,
      { isActive: !!isActive },
      { new: true }
    );
    if (!doc) {
      return res.status(404).json({ success: false, message: "Offer not found" });
    }
    return res.json({ success: true, data: doc });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
};

// Delete
exports.deleteOffer = async (req, res) => {
  try {
    const { id } = req.params;
    const doc = await CartOffer.findByIdAndDelete(id);
    if (!doc) {
      return res.status(404).json({ success: false, message: "Offer not found" });
    }
    return res.json({ success: true, data: doc });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
};

// Evaluate: choose best eligible percent tier + free delivery if any threshold met
exports.evaluateOffers = async (req, res) => {
  try {
    const { businessId, subtotal = 0, deliveryCharge = 0 } = req.body;
    if (!businessId) {
      return res.status(400).json({ success: false, message: "businessId required" });
    }

    const rows = await CartOffer.find({ businessId, isActive: true });

    // Percent tiers: among eligible ones (subtotal >= threshold), pick the best:
    // 1) Highest percentOff; tie-breaker 2) highest threshold.
    const percentOffers = rows.filter((r) => r.type === "PERCENT_OFF_THRESHOLD");
    const eligiblePercents = percentOffers
      .filter((r) => subtotal >= (r.threshold || 0))
      .sort((a, b) => {
        const pDiff = (b.percentOff || 0) - (a.percentOff || 0);
        if (pDiff !== 0) return pDiff;
        return (b.threshold || 0) - (a.threshold || 0);
      });
    const bestPercent = eligiblePercents[0] || null;

    // Free delivery: if any eligible, apply (choose the one with the highest threshold for display)
    const freeOffers = rows.filter((r) => r.type === "FREE_DELIVERY_THRESHOLD");
    const eligibleFree = freeOffers
      .filter((r) => subtotal >= (r.threshold || 0))
      .sort((a, b) => (b.threshold || 0) - (a.threshold || 0));
    const bestFree = eligibleFree[0] || null;

    const discountAmount = bestPercent ? (subtotal * (bestPercent.percentOff || 0)) / 100 : 0;
    const deliveryAfterOffer = bestFree ? 0 : Number(deliveryCharge || 0);
    const totalAfterOffer = Math.max(0, subtotal - discountAmount) + deliveryAfterOffer;

    const appliedOffers = [];
    if (bestPercent) {
      appliedOffers.push({
        id: String(bestPercent._id),
        type: bestPercent.type,
        threshold: bestPercent.threshold,
        percentOff: bestPercent.percentOff,
        eligible: true,
      });
    }
    if (bestFree) {
      appliedOffers.push({
        id: String(bestFree._id),
        type: bestFree.type,
        threshold: bestFree.threshold,
        eligible: true,
      });
    }

    return res.json({
      success: true,
      data: {
        subtotal: Number(subtotal) || 0,
        discountAmount,
        deliveryAfterOffer,
        totalAfterOffer,
        appliedOffers,
      },
    });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
};

// Get active banners for display (public endpoint)
exports.getActiveBanners = async (req, res) => {
  try {
    const { businessId } = req.query;
    if (!businessId) {
      return res.status(400).json({ success: false, message: "businessId required" });
    }

    const banners = await CartOffer.find({ 
      businessId, 
      isActive: true,
      bannerImage: { $exists: true, $ne: null }
    }).select('bannerImage title description type threshold percentOff').sort({
      createdAt: -1
    });

    return res.json({ success: true, data: banners });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
};

// Admin: List all offers for a business by ownerId
exports.listOffersByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId) {
      return res.status(400).json({ success: false, message: "ownerId required" });
    }

    const Business = require("../models/businessModel");
    const business = await Business.findOne({ owner: ownerId });
    if (!business) {
      return res.status(404).json({ success: false, message: "Business not found for this owner" });
    }

    const rows = await CartOffer.find({ businessId: business._id }).sort({
      type: 1,
      threshold: 1,
      createdAt: 1,
    });
    return res.json({ success: true, data: rows });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
};

// Admin: Create offer for a business by ownerId
exports.createOfferByAdmin = async (req, res) => {
  try {
    const { ownerId, type, threshold, percentOff, isActive, title, description } = req.body;

    if (!ownerId) {
      return res.status(400).json({ success: false, message: "ownerId required" });
    }

    const Business = require("../models/businessModel");
    const business = await Business.findOne({ owner: ownerId });
    if (!business) {
      return res.status(404).json({ success: false, message: "Business not found for this owner" });
    }

    if (!type || !CART_OFFER_TYPES.includes(type)) {
      return res.status(400).json({ success: false, message: "invalid type" });
    }
    if (threshold == null) {
      return res.status(400).json({ success: false, message: "threshold required" });
    }

    const body = {
      businessId: business._id,
      type,
      threshold: Number(threshold) || 0,
      isActive: !!isActive,
    };

    // Add optional fields
    if (title) body.title = title;
    if (description) body.description = description;

    // Handle image upload if provided
    if (req.file) {
      try {
        const file = req.file;
        const base64Data = `data:${file.mimetype};base64,${file.buffer.toString("base64")}`;
        const s3Key = await uploadBase64ImageToS3(base64Data);
        const s3Url = getS3ObjectUrl(s3Key);
        body.bannerImage = s3Url;
      } catch (uploadError) {
        console.error("Error uploading banner image to S3:", uploadError);
        return res.status(500).json({ 
          success: false, 
          message: "Failed to upload banner image" 
        });
      }
    }

    if (type === "PERCENT_OFF_THRESHOLD") {
      if (percentOff == null) {
        return res.status(400).json({
          success: false,
          message: "percentOff required for percent offer",
        });
      }
      body.percentOff = Number(percentOff);
      if (Number.isNaN(body.percentOff) || body.percentOff < 0 || body.percentOff > 100) {
        return res.status(400).json({
          success: false,
          message: "percentOff must be 0–100",
        });
      }
    }

    const doc = await CartOffer.create(body);
    return res.json({ success: true, data: doc });
  } catch (e) {
    if (e && e.code === 11000) {
      return res.status(409).json({
        success: false,
        message: "An offer with the same type and threshold already exists for this business.",
      });
    }
    return res.status(500).json({ success: false, message: e.message });
  }
};