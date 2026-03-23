const mongoose = require("mongoose");

// ============================================
// CONSTANTS
// ============================================
const VALID_STATUSES = Object.freeze(["public", "private"]);
const VALID_SALE_STATUSES = Object.freeze(["active", "expired", "upcoming", "draft"]);

// ============================================
// FLASH SALE PRODUCT SUB-SCHEMA
// Stores a snapshot of the product at the time it was added to the sale.
// This prevents price drift if the product's base price changes later.
// ============================================
const flashSaleProductSchema = new mongoose.Schema(
  {
    // Reference to the Menu item
    menuItemId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Menu",
      required: true,
    },
    name: { type: String, required: true, trim: true },

    // Snapshot of the product's MRP at time of adding to sale
    originalPrice: { type: Number, required: true, min: 0.01 },

    // The overriding sale price for this product during the flash sale.
    // If null, the minimumDiscount from the parent sale is applied to originalPrice.
    salePrice: { type: Number, default: null, min: 0 },

    // Explicit discount percentage for this product (overrides sale-level minimumDiscount)
    discountPercentage: { type: Number, default: null, min: 0, max: 100 },

    // Stock cap for this flash sale (null = no cap, use product's own stock)
    stockLimit: { type: Number, default: null, min: 1 },

    // How many have been sold through this flash sale
    soldCount: { type: Number, default: 0, min: 0 },

    // Per-user purchase limit for this product during the sale
    maxPerUser: { type: Number, default: null, min: 1 },

    // Whether this product is actively shown in the sale
    isActive: { type: Boolean, default: true },

    photos: { type: [String], default: [] },

    // Variant-level flash sale support (optional)
    variantId: { type: String, default: null },
  },
  { _id: false }
);

// ============================================
// MAIN FLASH SALE SCHEMA
// ============================================
const flashSaleSchema = new mongoose.Schema(
  {
    // Owner business
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Business",
      required: true,
      index: true,
    },

    // ── Identity ──
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    description: {
      type: String,
      trim: true,
      default: "",
      maxlength: 500,
    },

    // ── Image ──
    // Banner/thumbnail image for the flash sale (3:1 aspect ratio recommended)
    image: {
      type: String,
      default: "",
      trim: true,
    },

    // ── Discount floor ──
    // All products in this sale must be discounted by at least this percentage.
    // Individual product entries can override with a higher discount.
    minimumDiscount: {
      type: Number,
      required: true,
      min: 1,
      max: 100,
    },

    // ── Schedule ──
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },

    // ── Visibility ──
    status: {
      type: String,
      enum: VALID_STATUSES,
      default: "public",
      index: true,
    },

    // Is this sale live and visible to customers?
    isPublished: { type: Boolean, default: false, index: true },

    // ── Products ──
    products: {
      type: [flashSaleProductSchema],
      default: [],
    },

    // ── Analytics ──
    totalOrdersFromSale: { type: Number, default: 0 },
    totalRevenueFromSale: { type: Number, default: 0 },

    // Computed/cached field: sale lifecycle state
    saleStatus: {
      type: String,
      enum: VALID_SALE_STATUSES,
      default: "upcoming",
      index: true,
    },
  },
  { timestamps: true }
);

// ============================================
// INDEXES
// ============================================
flashSaleSchema.index({ businessId: 1, status: 1, isPublished: 1 });
flashSaleSchema.index({ startDate: 1, endDate: 1 });
flashSaleSchema.index({ businessId: 1, saleStatus: 1 });
flashSaleSchema.index({ "products.menuItemId": 1 });

// ============================================
// PRE-SAVE HOOK — Auto-compute saleStatus
// ============================================
flashSaleSchema.pre("save", function (next) {
  const now = new Date();
  if (!this.isPublished) {
    this.saleStatus = "draft";
  } else if (now < this.startDate) {
    this.saleStatus = "upcoming";
  } else if (now >= this.startDate && now <= this.endDate) {
    this.saleStatus = "active";
  } else {
    this.saleStatus = "expired";
  }

  // Auto-compute per-product salePrice using minimumDiscount if not explicitly set
  for (const product of this.products) {
    if (product.salePrice === null && product.discountPercentage === null) {
      product.discountPercentage = this.minimumDiscount;
      const saved = (product.originalPrice * this.minimumDiscount) / 100;
      product.salePrice = Math.round((product.originalPrice - saved) * 100) / 100;
    } else if (product.discountPercentage !== null && product.salePrice === null) {
      const saved = (product.originalPrice * product.discountPercentage) / 100;
      product.salePrice = Math.round((product.originalPrice - saved) * 100) / 100;
    }
  }

  next();
});

// ============================================
// VIRTUALS
// ============================================
flashSaleSchema.virtual("isActive").get(function () {
  const now = new Date();
  return this.isPublished && now >= this.startDate && now <= this.endDate;
});

flashSaleSchema.virtual("activeProductCount").get(function () {
  return this.products.filter((p) => p.isActive).length;
});

flashSaleSchema.virtual("durationHours").get(function () {
  return Math.round((this.endDate - this.startDate) / 36e5);
});

// ============================================
// STATICS
// ============================================
flashSaleSchema.statics.findActive = async function (businessId) {
  const now = new Date();
  const filter = {
    isPublished: true,
    startDate: { $lte: now },
    endDate: { $gte: now },
  };
  if (businessId) filter.businessId = businessId;

  const sales = await this.find(filter)
    .populate({
      path: "businessId",
      match: { status: "published" },
      select: "name type imageUrl logo status"
    })
    .lean();

  return sales.filter((sale) => sale.businessId != null);
};

flashSaleSchema.statics.findUpcoming = function (businessId) {
  const now = new Date();
  return this.find({
    businessId,
    isPublished: true,
    startDate: { $gt: now },
  })
    .sort({ startDate: 1 })
    .lean();
};

flashSaleSchema.statics.findByProduct = function (menuItemId) {
  return this.find({ "products.menuItemId": menuItemId }).lean();
};

// ============================================
// INSTANCE METHODS
// ============================================
flashSaleSchema.methods.addProduct = function (productData) {
  const exists = this.products.some(
    (p) => p.menuItemId.toString() === productData.menuItemId.toString()
  );
  if (exists) throw new Error("Product already exists in this flash sale");
  this.products.push(productData);
  return this;
};

flashSaleSchema.methods.removeProduct = function (menuItemId) {
  this.products = this.products.filter(
    (p) => p.menuItemId.toString() !== menuItemId.toString()
  );
  return this;
};

flashSaleSchema.methods.recordSale = function (menuItemId, qty, revenue) {
  const product = this.products.find(
    (p) => p.menuItemId.toString() === menuItemId.toString()
  );
  if (product) {
    product.soldCount += qty;
  }
  this.totalOrdersFromSale += 1;
  this.totalRevenueFromSale += revenue;
  return this;
};

// ============================================
// EXPORT
// ============================================
const FlashSale =
  mongoose.models.FlashSale || mongoose.model("FlashSale", flashSaleSchema);
module.exports = FlashSale;