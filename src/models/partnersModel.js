const mongoose = require('mongoose');

const partnersSchema = new mongoose.Schema(
  {
    // Business/tenant reference
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Business',
      index: true,
      unique: true,
      required: true,
    },

    // Razorpay OAuth tokens
    access_token: {
      type: String,
      required: false,
    },
    refresh_token: {
      type: String,
      required: false,
    },
    public_token: {
      type: String,
      required: false,
    },
    razorpay_account_id: {
      type: String,
      index: true,
      required: false,
    },

    // OAuth metadata
    scope: {
      type: String,
    },
    token_type: {
      type: String,
      default: 'Bearer',
    },
    expires_at: {
      type: Date,
    },

    // Application details
    app_name: {
      type: String,
    },
    app_id: {
      type: String,
    },

    // Raw response from Razorpay
    raw: {
      type: Object,
    },

    // Connection status
    isConnected: {
      type: Boolean,
      default: false,
    },
    connectedAt: {
      type: Date,
    },

    // Request and approval flow
    status: {
      type: String,
      enum: ['requested', 'approved', 'connected', 'rejected'],
      default: 'requested',
      index: true,
    },
    subdomain: {
      type: String,
      required: false,
      index: true,
    },
    client_id: {
      type: String,
      required: false,
    },
    client_secret: {
      type: String,
      required: false,
    },
    requestedAt: {
      type: Date,
      default: Date.now,
    },
    approvedAt: {
      type: Date,
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    rejectionReason: {
      type: String,
    },
  },
  { timestamps: true }
);

// Check if token is expiring soon (within buffer time)
partnersSchema.methods.isExpiringSoon = function (bufferMs = 60_000) {
  if (!this.expires_at) return true;
  return this.expires_at.getTime() - Date.now() <= bufferMs;
};

// Compound index for faster lookups
partnersSchema.index(
  { businessId: 1, razorpay_account_id: 1 },
  { unique: true, sparse: true }
);

module.exports = mongoose.model('Partners', partnersSchema);

