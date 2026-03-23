const mongoose = require('mongoose');

const TransferSchema = new mongoose.Schema(
  {
    account: String,
    amount: Number,
    currency: { type: String, default: 'INR' },
    notes: {},
    on_hold: Boolean,
    on_hold_until: Number,
    transfer_id: { type: String, index: true },
    status: String,
  },
  { _id: false }
);

const CardSnapshotSchema = new mongoose.Schema(
  {
    network: String,
    last4: String,
    type: String,
    issuer: String,
  },
  { _id: false }
);

const SplitRowSchema = new mongoose.Schema(
  {
    storeId: String,
    baseAllocatedPaise: Number,
    fixedDeductionPaise: Number,
    ratio: Number,
    storeAmountPaise: Number,
    linkedAccountId: String,
  },
  { _id: false }
);

const SplitTotalsSchema = new mongoose.Schema(
  {
    inputAmountPaise: Number,
    sumStorePaise: Number,
    platformSharePaise: Number,
  },
  { _id: false }
);

const SplitBreakdownSchema = new mongoose.Schema(
  {
    rows: [SplitRowSchema],
    totals: SplitTotalsSchema,
  },
  { _id: false }
);

// ── Surcharge (2% fee + 18% GST on that fee)
const SurchargeSchema = new mongoose.Schema(
  {
    applied: { type: Boolean, default: false },
    percent: { type: Number, default: 2 },
    paise: { type: Number, default: 0 },
    rupees: { type: Number, default: 0 },
    gst_percent_on_surcharge: { type: Number, default: 18 },
    gst_paise_on_surcharge: { type: Number, default: 0 },
    gst_rupees_on_surcharge: { type: Number, default: 0 },
    basePaise: { type: Number, default: 0 },
    chargedPaise: { type: Number, default: 0 },
  },
  { _id: false }
);

// ── Per-store allocation (one entry per store in multi-store order)
const StoreAllocationSchema = new mongoose.Schema(
  {
    storeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Business' },
    businessId: { type: mongoose.Schema.Types.ObjectId, ref: 'Business' }, // same as storeId
    storeName: String,
    subtotalRupees: Number,
    deliveryChargeRupees: Number,
    discountRupees: { type: Number, default: 0 },
    totalRupees: Number,
    allocatedPaise: Number,       // proportional share sent to Razorpay
    transferId: String,       // Razorpay transfer ID after capture
    transferStatus: { type: String, default: 'pending' }, // pending/processed/failed
    linkedAccountId: String,       // Razorpay linked account ID
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },
  },
  { _id: false }
);

const PaymentSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    appOrderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },  // first order (backward compat)
    appOrderIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Order' }], // ALL orders (multi-store)
    businessId: { type: mongoose.Schema.Types.ObjectId, ref: 'Business' }, // primary store
    storeIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Business' }], // all stores

    amount: { type: Number, required: true },
    currency: { type: String, default: 'INR' },
    receipt: { type: String, index: true },

    razorpay_order_id: { type: String, index: true, unique: true, sparse: true },
    razorpay_payment_id: { type: String, index: true, unique: true, sparse: true },
    razorpay_signature: String,

    paymentLinkId: { type: String, index: true },
    paymentLinkStatus: String,
    paymentIds: [String],

    status: {
      type: String,
      enum: ['created', 'paid', 'failed', 'refunded', 'partially_refunded', 'pending', 'settled'],
      default: 'created',
    },

    net: { type: Number, default: 0 },
    netAmount: { type: Number, default: 0 },
    tax: { type: Number, default: 0 },
    taxAmount: { type: Number, default: 0 },
    fee: { type: Number, default: 0 },
    feeAmount: { type: Number, default: 0 },

    settlementStatus: {
      type: String,
      enum: ['pending', 'settled', 'failed'],
      default: 'pending',
    },
    settlementId: String,
    settledAt: Date,

    paymentMode: {
      type: String,
      enum: ['oauth', 'legacy'],
      default: 'legacy',
    },

    paymentMethod: {
      type: String,
      enum: ['PICKUP_COD', 'PICKUP_ONLINE', 'DELIVERY_COD', 'DELIVERY_ONLINE'],
    },

    method: String,
    email: String,
    contact: String,
    vpa: String,
    card: CardSnapshotSchema,

    transfers: [TransferSchema],
    surcharge: { type: SurchargeSchema, default: undefined },
    split_breakdown: { type: SplitBreakdownSchema, default: undefined },

    // ── Multi-store split tracking
    multiStoreSplit: {
      isSplit: { type: Boolean, default: false },
      batchId: String,
      totalStores: { type: Number, default: 1 },
      stores: [StoreAllocationSchema],
    },

    checkoutSnapshot: { type: mongoose.Schema.Types.Mixed, default: {} },
    notes: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Payment', PaymentSchema);