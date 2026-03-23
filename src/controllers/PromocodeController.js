const PromoCode = require("../models/PromocodeModel");
const Order = require("../models/orderModel");

// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────
const ok = (res, data, status = 200) => res.status(status).json({ success: true, ...data });
const err = (res, message, status = 400) => res.status(status).json({ success: false, message });

// ─────────────────────────────────────────────────────────────
// CREATE  POST /api/promo-codes
// ─────────────────────────────────────────────────────────────
exports.createPromoCode = async (req, res) => {
  try {
    const businessId = req.user?.businessId ?? null;
    const {
      couponCode, discountType, discount, minimumOrderAmount, maximumDiscountAmount,
      limitForSingleUser, totalUsageLimit, startDate, expiredDate,
      couponType, customerTargeting, allowedUsers, status,
      applicableBusinessIds,
    } = req.body;

    // Basic required fields
    if (!couponCode || !discountType || !startDate || !expiredDate || !couponType) {
      return err(res, "couponCode, discountType, startDate, expiredDate and couponType are required");
    }

    if (discountType !== "free_delivery" && (discount === undefined || discount === null)) {
      return err(res, "discount is required for amount and percentage types");
    }

    const start = new Date(startDate);
    const expiry = new Date(expiredDate);
    if (expiry <= start) return err(res, "expiredDate must be after startDate");

    // Validate coupon code uniqueness per business
    const existing = await PromoCode.findOne({
      couponCode: couponCode.toUpperCase(),
      businessId: businessId,
    });
    if (existing) return err(res, "Coupon code already exists for this business");

    const promo = await PromoCode.create({
      businessId,
      couponCode,
      discountType,
      discount: discountType === "free_delivery" ? 0 : discount,
      minimumOrderAmount: minimumOrderAmount ?? 0,
      maximumDiscountAmount: maximumDiscountAmount ?? null,
      limitForSingleUser: limitForSingleUser ?? 1,
      totalUsageLimit: totalUsageLimit ?? null,
      startDate: start,
      expiredDate: expiry,
      couponType,
      customerTargeting: customerTargeting ?? "all",
      allowedUsers: allowedUsers ?? [],
      status: status ?? "public",
      applicableBusinessIds: applicableBusinessIds ?? [],
    });

    return ok(res, { promoCode: promo }, 201);
  } catch (e) {
    console.error("[createPromoCode]", e);
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// LIST  GET /api/promo-codes
// ─────────────────────────────────────────────────────────────
exports.listPromoCodes = async (req, res) => {
  try {
    const businessId = req.user?.businessId ?? null;
    const { status, couponType, page = 1, limit = 25 } = req.query;

    const filter = {};
    if (businessId) filter.$or = [{ businessId }, { businessId: null }];
    if (status) filter.status = status;
    if (couponType) filter.couponType = couponType;

    const skip = (Number(page) - 1) * Number(limit);
    const total = await PromoCode.countDocuments(filter);
    const codes = await PromoCode.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit))
      .lean();

    return ok(res, {
      promoCodes: codes,
      pagination: { total, page: Number(page), limit: Number(limit), pages: Math.ceil(total / limit) },
    });
  } catch (e) {
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// GET ONE  GET /api/promo-codes/:id
// ─────────────────────────────────────────────────────────────
exports.getPromoCode = async (req, res) => {
  try {
    const promo = await PromoCode.findById(req.params.id);
    if (!promo) return err(res, "Promo code not found", 404);
    return ok(res, { promoCode: promo });
  } catch (e) {
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// UPDATE  PUT /api/promo-codes/:id
// ─────────────────────────────────────────────────────────────
exports.updatePromoCode = async (req, res) => {
  try {
    const EDITABLE = [
      "discount", "minimumOrderAmount", "maximumDiscountAmount",
      "limitForSingleUser", "totalUsageLimit", "startDate", "expiredDate",
      "customerTargeting", "allowedUsers", "status", "couponType",
      "applicableBusinessIds", "discountType",
    ];
    const updates = {};
    for (const key of EDITABLE) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }
    if (updates.startDate) updates.startDate = new Date(updates.startDate);
    if (updates.expiredDate) updates.expiredDate = new Date(updates.expiredDate);

    const promo = await PromoCode.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!promo) return err(res, "Promo code not found", 404);
    return ok(res, { promoCode: promo });
  } catch (e) {
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// DELETE  DELETE /api/promo-codes/:id
// ─────────────────────────────────────────────────────────────
exports.deletePromoCode = async (req, res) => {
  try {
    const promo = await PromoCode.findByIdAndDelete(req.params.id);
    if (!promo) return err(res, "Promo code not found", 404);
    return ok(res, { message: "Promo code deleted" });
  } catch (e) {
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// VALIDATE  POST /api/promo-codes/validate
// Called at checkout; does NOT mark the code as used.
// Body: { couponCode, orderTotal, deliveryCharge?, businessId? }
// ─────────────────────────────────────────────────────────────
exports.validatePromoCode = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { couponCode, orderTotal, deliveryCharge = 0, businessId } = req.body;

    if (!couponCode || orderTotal === undefined) {
      return err(res, "couponCode and orderTotal are required");
    }

    const promo = await PromoCode.findByCode(couponCode, businessId).select("+usageLog");
    if (!promo) return err(res, "Invalid coupon code", 404);

    // Count user's previous orders for eligibility checks
    const userOrderCount = await Order.countDocuments({ user: userId });

    const { eligible, errors } = promo.checkEligibility(userId, userOrderCount);
    if (!eligible) return err(res, errors.join(", "), 422);

    const result = promo.computeDiscount(Number(orderTotal), Number(deliveryCharge));

    return ok(res, {
      valid: true,
      couponCode: promo.couponCode,
      discountType: promo.discountType,
      ...result,
      promoCodeId: promo._id,
    });
  } catch (e) {
    return err(res, e.message, e.message.includes("Minimum") ? 422 : 500);
  }
};

// ─────────────────────────────────────────────────────────────
// APPLY  POST /api/promo-codes/apply
// Called when the order is confirmed. Marks the code as used.
// Body: { promoCodeId, orderId, discountApplied }
// ─────────────────────────────────────────────────────────────
exports.applyPromoCode = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { promoCodeId, orderId, discountApplied } = req.body;

    if (!promoCodeId || !orderId || discountApplied === undefined) {
      return err(res, "promoCodeId, orderId and discountApplied are required");
    }

    const promo = await PromoCode.findById(promoCodeId).select("+usageLog");
    if (!promo) return err(res, "Promo code not found", 404);

    promo.recordUsage(userId, orderId, discountApplied);
    await promo.save();

    return ok(res, { message: "Promo code applied", usedCount: promo.usedCount });
  } catch (e) {
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// GET ACTIVE FOR USER  GET /api/promo-codes/active?businessId=...
// Shows customer-facing available coupons
// ─────────────────────────────────────────────────────────────
exports.getActiveForUser = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const businessId = req.query.businessId ?? null;
    const codes = await PromoCode.findForUser(userId, businessId);
    return ok(res, { promoCodes: codes });
  } catch (e) {
    return err(res, e.message, 500);
  }
};