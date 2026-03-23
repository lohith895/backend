// models/razorpayLinkedAccountModel.js
const mongoose = require('mongoose');

const { Schema, Types } = mongoose;

// --- Helpers ---------------------------------------------------------------
const isObjectId = (v) => Types.ObjectId.isValid(String(v));

/** Extract a 24-hex id from plain string or from a stringified {"$oid":"..."} */
function extractHex24(value) {
  if (value == null) return null;
  const s = String(value);
  const m = s.match(/[a-f\d]{24}/i);
  return m ? m[0] : null;
}

/** Convert a variety of inputs to ObjectId if possible */
function toObjectIdLoose(v) {
  if (v == null) return v;
  if (isObjectId(v)) return new Types.ObjectId(String(v));
  const hex = extractHex24(v);
  return hex ? new Types.ObjectId(hex) : v;
}

/** Coerce “true”/“1”/true to boolean true (else false) */
function toBoolLoose(v) {
  if (v === true) return true;
  const s = String(v).toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

/** Coerce to non-negative number with default */
function toNonNegNum(v, def = 0) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

// Allow overriding the collection name if you already have data under a different name.
const COLLECTION_NAME =
  process.env.RZP_LINKED_ACCOUNTS_COLLECTION || 'razorpaylinkedaccount';

// --- Schema ----------------------------------------------------------------
const LinkedAccountSchema = new Schema(
  {
    /* ---------------- Core mapping ---------------- */
    storeId: {
      type: Schema.Types.ObjectId,
      ref: 'Restaurant',
      required: true,
      index: true,
      // unique is enforced on (storeId, mode) below
    },

    // Razorpay Linked Account ID (acc_...)
    account_id: { type: String, index: true, sparse: true },

    /**
     * Razorpay onboarding status:
     * created | under_review | needs_clarification | activated | suspended | disabled
     */
    status: {
      type: String,
      enum: [
        'created',
        'under_review',
        'needs_clarification',
        'activated',
        'suspended',
        'disabled',
      ],
      default: 'created',
      index: true,
    },

    // (Optional) Stakeholder you created for KYC
    stakeholder_id: { type: String },

    // Onboarding flags (from Razorpay responses)
    payouts_enabled: { type: Boolean, default: false },
    settlements_enabled: { type: Boolean, default: false },

    /* --------------- Contact sent at creation --------------- */
    contact: {
      name: String,
      email: String,
      contact: String, // phone
      type: {
        type: String,
        enum: ['vendor', 'customer', 'self', 'employee', 'supplier', 'other'],
      },
      reference_id: String,
      notes: Schema.Types.Mixed,
    },

    /* --------------- Business details (Razorpay) --------------- */
    business: {
      legal_business_name: String,
      business_type: {
        type: String,
        enum: [
          'proprietorship',
          'partnership',
          'private_limited',
          'public_limited',
          'llp',
          'trust',
          'society',
          'huf',
          'individual',
          'ngo',
          'other',
        ],
      },
      pan: String,
      gst: String,
      address: {
        line1: String,
        line2: String,
        city: String,
        state: String,
        postal_code: String,
        country: { type: String, default: 'IN' },
      },
    },

    /* --------------- Settlement bank (for your reference) --------------- */
    bank_account: {
      ifsc: String,
      account_number: String,
      beneficiary_name: String,
    },

    /* --------------- Split configuration (per store) --------------- */
    /**
     * Percentage share of the store (0–100).
     * Defaults to 90 (your original behavior).
     */
    splitRatio: { type: Number, min: 0, max: 100, default: 90 },

    /**
     * Optional fixed deduction in RUPEES (not paise).
     * Applied BEFORE percentage split.
     */
    fixedDeduction: { type: Number, min: 0, default: 0 },

    /* --------------- Audits --------------- */
    last_request: Schema.Types.Mixed,
    last_response: Schema.Types.Mixed,
    notes: Schema.Types.Mixed,

    /* --------------- Mode guard (test/live) --------------- */
    mode: {
      type: String,
      enum: ['test', 'live'],
      default: function () {
        const key = process.env.RAZORPAY_KEY_ID || '';
        return key.startsWith('rzp_live_') ? 'live' : 'test';
      },
      index: true,
    },
  },
  {
    timestamps: true,
    collection: COLLECTION_NAME,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
    strict: true,
  }
);

// --- Virtuals --------------------------------------------------------------
LinkedAccountSchema.virtual('isActivated').get(function () {
  return this.status === 'activated' && !!this.account_id;
});

// --- Validators ------------------------------------------------------------
LinkedAccountSchema.path('account_id').validate(function (v) {
  if (!v) return true;
  return typeof v === 'string' && v.startsWith('acc_') && v.length >= 10;
}, 'Invalid Razorpay account_id');

LinkedAccountSchema.path('splitRatio').validate(function (v) {
  return Number.isFinite(v) && v >= 0 && v <= 100;
}, 'splitRatio must be between 0 and 100');

// --- Indexes ---------------------------------------------------------------
// Unique per (store, mode) so you can keep both test and live configs.
LinkedAccountSchema.index({ storeId: 1, mode: 1 }, { unique: true });

// Helpful query patterns
LinkedAccountSchema.index({ storeId: 1, status: 1 });
LinkedAccountSchema.index({ status: 1, account_id: 1 });

// --- Hooks ----------------------------------------------------------------
LinkedAccountSchema.pre('validate', function (next) {
  // Harden bad inputs before validation
  if (this.storeId && !isObjectId(this.storeId)) {
    this.storeId = toObjectIdLoose(this.storeId);
  }
  // Coerce loose types coming from UI/imports
  this.splitRatio = toNonNegNum(this.splitRatio, 90);
  if (this.splitRatio > 100) this.splitRatio = 100;
  this.fixedDeduction = toNonNegNum(this.fixedDeduction, 0);
  this.payouts_enabled = toBoolLoose(this.payouts_enabled);
  this.settlements_enabled = toBoolLoose(this.settlements_enabled);
  next();
});

LinkedAccountSchema.pre('save', function (next) {
  // Secondary guard
  if (this.storeId && !isObjectId(this.storeId)) {
    this.storeId = toObjectIdLoose(this.storeId);
  }
  if (this.fixedDeduction == null) this.fixedDeduction = 0;
  next();
});

// --- Methods ---------------------------------------------------------------
/** Compute the store’s share (in PAISE) from total PAISE */
LinkedAccountSchema.methods.computeStoreSharePaise = function (totalPaise) {
  const ratio = Number.isFinite(this.splitRatio) ? this.splitRatio : 90;
  const deductionInPaise = Math.max(0, Math.round((this.fixedDeduction || 0) * 100));
  const net = Math.max(0, Number(totalPaise || 0) - deductionInPaise);
  return Math.floor(net * (Math.min(Math.max(ratio, 0), 100) / 100));
};

/** Convenience: ensure the account looks usable for Route in current mode */
LinkedAccountSchema.methods.isRouteReady = function (opts = {}) {
  if (!this.isActivated) return false;
  if (opts.mode && this.mode && opts.mode !== this.mode) return false; // test vs live mismatch
  // If you want to require payout/settlement toggles, uncomment:
  // if (!this.payouts_enabled || !this.settlements_enabled) return false;
  return true;
};

// --- Statics ---------------------------------------------------------------
/** One store */
LinkedAccountSchema.statics.findActivatedByStore = function (storeId, opts = {}) {
  const id = toObjectIdLoose(storeId);
  const base = {
    storeId: id,
    status: 'activated',
    account_id: { $exists: true, $ne: null },
  };
  // tolerate missing mode in older docs
  const query = opts.mode
    ? { $and: [base, { $or: [{ mode: opts.mode }, { mode: { $exists: false } }] }] }
    : base;

  return this.findOne(query, null, opts);
};

/** Many stores */
LinkedAccountSchema.statics.findAllActivatedByStores = function (storeIds = [], opts = {}) {
  // Tolerate mixed types (string/ObjectId/"{\"$oid\":\"...\"}")
  const ids = (Array.isArray(storeIds) ? storeIds : [storeIds])
    .filter(Boolean)
    .map(toObjectIdLoose);

  const base = {
    storeId: { $in: ids },
    status: 'activated',
    account_id: { $exists: true, $ne: null },
  };
  const query = opts.mode
    ? { $and: [base, { $or: [{ mode: opts.mode }, { mode: { $exists: false } }] }] }
    : base;

  return this.find(query, null, opts).lean();
};

/** Safe upsert by (storeId, mode) without nuking other fields */
LinkedAccountSchema.statics.upsertAccount = async function (storeId, payload = {}) {
  const id = toObjectIdLoose(storeId);
  const mode =
    payload.mode ||
    ((process.env.RAZORPAY_KEY_ID || '').startsWith('rzp_live_') ? 'live' : 'test');
  const now = new Date();

  const toSet = {
    ...payload,
    storeId: id,
    mode,
    updatedAt: now,
  };
  const toSetOnInsert = { createdAt: now };

  return this.findOneAndUpdate(
    { storeId: id, mode },
    { $set: toSet, $setOnInsert: toSetOnInsert },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
};

module.exports =
  mongoose.models.LinkedAccount ||
  mongoose.model('LinkedAccount', LinkedAccountSchema);
