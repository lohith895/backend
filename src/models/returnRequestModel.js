const mongoose = require("mongoose");

const returnRequestSchema = new mongoose.Schema(
  {
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: "Order", required: true, index: true },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
    businessId: { type: mongoose.Schema.Types.ObjectId, ref: "Business", required: true, index: true },

    // Which items are being returned
    items: [
      {
        itemId: { type: mongoose.Schema.Types.ObjectId },
        name: { type: String },
        quantity: { type: Number, default: 1 },
        totalPrice: { type: Number, default: 0 },
      },
    ],

    reason: {
      type: String,
      enum: ["damaged", "wrong_item", "not_as_described", "missing_parts", "other"],
      required: true,
    },
    reasonNote: { type: String, default: "", maxlength: 500 },
    photos: { type: [String], default: [] }, // base64 or URLs

    refundMethod: {
      type: String,
      enum: ["original_payment", "wallet_credit", "cash", "card", "points", "deposit", "cheque", "gift_card", "scan", "pay_later", "external", "split_bill"],
      default: "original_payment",
    },

    status: {
      type: String,
      enum: [
        "requested",
        "approved",
        "rejected",
        "pickup_scheduled",
        "picked_up",
        "completed",
        "refunded",
      ],
      default: "requested",
      index: true,
    },

    refundAmount: { type: Number, default: 0 },
    rejectionNote: { type: String, default: "" },

    // Timestamps for each stage
    approvedAt: { type: Date },
    pickupScheduledAt: { type: Date },
    pickedUpAt: { type: Date },
    refundedAt: { type: Date },
  },
  { timestamps: true }
);

const ReturnRequest = mongoose.models.ReturnRequest ||
  mongoose.model("ReturnRequest", returnRequestSchema);

module.exports = ReturnRequest;