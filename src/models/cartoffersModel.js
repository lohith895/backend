const mongoose = require("mongoose");

const CART_OFFER_TYPES = ["FREE_DELIVERY_THRESHOLD", "PERCENT_OFF_THRESHOLD"];

const CartOfferSchema = new mongoose.Schema(
  {
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Business",
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: CART_OFFER_TYPES,
      required: true,
      index: true,
    },
    threshold: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
      index: true,
    },
    // Only used when type === "PERCENT_OFF_THRESHOLD"
    percentOff: {
      type: Number,
      min: 0,
      max: 100,
      default: 25,
    },
    isActive: {
      type: Boolean,
      default: false,
      index: true,
    },
    // Optional banner image for the offer
    bannerImage: {
      type: String,
      default: null,
    },
    // Optional title for the offer banner
    title: {
      type: String,
      default: null,
    },
    // Optional description for the offer banner
    description: {
      type: String,
      default: null,
    },
  },
  { timestamps: true }
);


CartOfferSchema.index(
  { businessId: 1, type: 1, threshold: 1 },
  { unique: true }
);

// Helpful for evaluating active offers quickly
CartOfferSchema.index({ businessId: 1, isActive: 1, type: 1, threshold: 1 });

module.exports = mongoose.model("CartOffer", CartOfferSchema);
module.exports.CART_OFFER_TYPES = CART_OFFER_TYPES;
