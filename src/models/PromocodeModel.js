const mongoose = require("mongoose");

// ============================================
// CONSTANTS
// ============================================
const VALID_DISCOUNT_TYPES = Object.freeze(["amount", "percentage", "free_delivery"]);
const VALID_COUPON_TYPES   = Object.freeze(["default", "first_order", "free_delivery", "customer_wise"]);
const VALID_STATUSES       = Object.freeze(["public", "private"]);
const VALID_CUSTOMER_TYPES = Object.freeze(["all", "new_customers", "return_customers", "specific"]);

// ============================================
// USAGE LOG SUB-SCHEMA
// Tracks each redemption so we can enforce per-user limits and audit usage.
// ============================================
const usageLogSchema = new mongoose.Schema(
  {
    userId:    { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    orderId:   { type: mongoose.Schema.Types.ObjectId, ref: "Order", required: true },
    usedAt:    { type: Date, default: Date.now },
    discountApplied: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

// ============================================
// MAIN PROMO CODE SCHEMA
// ============================================
const promoCodeSchema = new mongoose.Schema(
  {
    // Owner business (null = platform-wide coupon)
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Business",
      required: false,
      index: true,
      default: null,
    },

    // ── Code ──
    // The code customers type at checkout (stored uppercase)
    couponCode: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      index: true,
    },

    // ── Discount definition ──
    discountType: {
      type: String,
      required: true,
      enum: VALID_DISCOUNT_TYPES,
    },

    // Flat amount (₹) or percentage depending on discountType.
    // Ignored when discountType = "free_delivery".
    discount: {
      type: Number,
      required: function () {
        return this.discountType !== "free_delivery";
      },
      min: 0,
    },

    // ── Order constraints ──
    // Minimum cart value required to apply this code
    minimumOrderAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Maximum discount to give when discountType = "percentage"
    // Prevents excessive savings on very large orders
    maximumDiscountAmount: {
      type: Number,
      default: null,
      min: 0,
    },

    // ── Usage limits ──
    // Max times this code can be used across all users (null = unlimited)
    totalUsageLimit: {
      type: Number,
      default: null,
      min: 1,
    },

    // Max times a single user can use this code
    limitForSingleUser: {
      type: Number,
      default: 1,
      min: 1,
    },

    // How many times has it been used so far (across all users)
    usedCount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // ── Schedule ──
    startDate: { type: Date, required: true },
    expiredDate: { type: Date, required: true, index: true },

    // ── Coupon type & targeting ──
    // couponType controls the intent of the coupon:
    //   "default"       → general coupon, works for all
    //   "first_order"   → only usable on a user's first order
    //   "free_delivery" → waives delivery charge
    //   "customer_wise" → targeted to specific customers or customer segments
    couponType: {
      type: String,
      required: true,
      enum: VALID_COUPON_TYPES,
      default: "default",
    },

    // customerTargeting controls WHO can use this code:
    //   "all"              → anyone
    //   "new_customers"    → users who have never ordered before
    //   "return_customers" → users with at least one prior order
    //   "specific"         → only users in the allowedUsers list
    customerTargeting: {
      type: String,
      enum: VALID_CUSTOMER_TYPES,
      default: "all",
    },

    // Specific user IDs who may use this code (only used when customerTargeting = "specific")
    allowedUsers: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: "User",
      default: [],
    },

    // ── Visibility ──
    status: {
      type: String,
      enum: VALID_STATUSES,
      default: "public",
      index: true,
    },

    // ── Shop/business scope ──
    // If set, coupon only applies to these business IDs
    applicableBusinessIds: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: "Business",
      default: [],
    },

    // ── Audit trail ──
    usageLog: {
      type: [usageLogSchema],
      default: [],
      select: false, // excluded by default — fetch explicitly when needed
    },
  },
  { timestamps: true }
);

// ============================================
// INDEXES
// ============================================
promoCodeSchema.index({ couponCode: 1, businessId: 1 }, { unique: true });
promoCodeSchema.index({ couponType: 1, status: 1 });
promoCodeSchema.index({ expiredDate: 1, status: 1 });
promoCodeSchema.index({ allowedUsers: 1 });

// ============================================
// VIRTUALS
// ============================================
promoCodeSchema.virtual("isExpired").get(function () {
  return new Date() > this.expiredDate;
});

promoCodeSchema.virtual("isActive").get(function () {
  const now = new Date();
  return (
    this.status === "public" &&
    now >= this.startDate &&
    now <= this.expiredDate &&
    (this.totalUsageLimit === null || this.usedCount < this.totalUsageLimit)
  );
});

promoCodeSchema.virtual("remainingUses").get(function () {
  if (this.totalUsageLimit === null) return null; // unlimited
  return Math.max(0, this.totalUsageLimit - this.usedCount);
});

// ============================================
// INSTANCE METHODS
// ============================================

/**
 * Compute the discount amount for a given order.
 * Returns { discountAmount, finalTotal, isFreeDelivery }
 */
promoCodeSchema.methods.computeDiscount = function (orderTotal, deliveryCharge = 0) {
  if (orderTotal < this.minimumOrderAmount) {
    throw new Error(
      `Minimum order amount of ₹${this.minimumOrderAmount} required to use this code`
    );
  }

  if (this.discountType === "free_delivery") {
    return {
      discountAmount: deliveryCharge,
      finalTotal: orderTotal,
      isFreeDelivery: true,
    };
  }

  let discountAmount = 0;

  if (this.discountType === "percentage") {
    discountAmount = (orderTotal * this.discount) / 100;
    if (this.maximumDiscountAmount !== null) {
      discountAmount = Math.min(discountAmount, this.maximumDiscountAmount);
    }
  } else if (this.discountType === "amount") {
    discountAmount = Math.min(this.discount, orderTotal);
  }

  discountAmount = Math.round(discountAmount * 100) / 100;
  const finalTotal = Math.max(0, orderTotal - discountAmount);

  return { discountAmount, finalTotal, isFreeDelivery: false };
};

/**
 * Check if a given user is eligible to use this code.
 * Pass the user's order history count so we can enforce first-order rules.
 */
promoCodeSchema.methods.checkEligibility = function (userId, userOrderCount = 0) {
  const errors = [];

  // 1. Active check
  if (!this.isActive) {
    errors.push("This coupon is no longer active or has expired");
  }

  // 2. Customer targeting
  if (this.customerTargeting === "new_customers" && userOrderCount > 0) {
    errors.push("This coupon is only for new customers");
  }
  if (this.customerTargeting === "return_customers" && userOrderCount === 0) {
    errors.push("This coupon is only for returning customers");
  }
  if (this.customerTargeting === "specific") {
    const allowed = this.allowedUsers.map((id) => id.toString());
    if (!allowed.includes(userId.toString())) {
      errors.push("You are not eligible for this coupon");
    }
  }

  // 3. First-order type
  if (this.couponType === "first_order" && userOrderCount > 0) {
    errors.push("This coupon is only valid on your first order");
  }

  // 4. Per-user limit
  const userUsages = (this.usageLog || []).filter(
    (log) => log.userId.toString() === userId.toString()
  ).length;
  if (userUsages >= this.limitForSingleUser) {
    errors.push(
      `You have already used this coupon the maximum number of times (${this.limitForSingleUser})`
    );
  }

  return { eligible: errors.length === 0, errors };
};

/**
 * Record a successful redemption.
 */
promoCodeSchema.methods.recordUsage = function (userId, orderId, discountApplied) {
  this.usedCount += 1;
  if (!this.usageLog) this.usageLog = [];
  this.usageLog.push({ userId, orderId, discountApplied, usedAt: new Date() });
  return this;
};

// ============================================
// STATICS
// ============================================
promoCodeSchema.statics.findByCode = function (couponCode, businessId = null) {
  const query = { couponCode: couponCode.toUpperCase() };
  if (businessId) {
    query.$or = [{ businessId }, { businessId: null }];
  }
  return this.findOne(query);
};

promoCodeSchema.statics.findActive = function (businessId = null) {
  const now = new Date();
  const query = {
    status: "public",
    startDate: { $lte: now },
    expiredDate: { $gte: now },
  };
  if (businessId) {
    query.$or = [{ businessId }, { businessId: null }];
  }
  return this.find(query).lean();
};

promoCodeSchema.statics.findForUser = function (userId, businessId = null) {
  const now = new Date();
  const query = {
    status: "public",
    startDate: { $lte: now },
    expiredDate: { $gte: now },
    $or: [
      { customerTargeting: { $in: ["all", "new_customers", "return_customers"] } },
      { customerTargeting: "specific", allowedUsers: userId },
    ],
  };
  if (businessId) {
    query.$and = [{ $or: [{ businessId }, { businessId: null }] }];
  }
  return this.find(query).lean();
};

// ============================================
// EXPORT
// ============================================
const PromoCode =
  mongoose.models.PromoCode || mongoose.model("PromoCode", promoCodeSchema);
module.exports = PromoCode;