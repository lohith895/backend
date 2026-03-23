const mongoose = require("mongoose");
const { buildSearchKeys } = require("../utils/buildSearchKeys");

// ============================================
// PRE-COMPILED CONSTANTS (Moved outside for V8 optimization)
// ============================================
const REGEX_HSN = /^[0-9]{4,8}$/;
const REGEX_RACK = /^[A-Z0-9-]{1,5}$/;

const CLOTH_SIZES = Object.freeze(["s", "m", "l", "xl", "xxl", "xxxl"]);
const CLOTH_SIZES_SET = new Set(CLOTH_SIZES);

const VALID_UNITS = Object.freeze([
  "grams", "ml", "kg", "ltr", "piece", "box", "plate", "bottle", "cup", "packet",
  "GMS", "KG", "KGS", "ML", "MLT", "LTR", "PCS", "QTY", "BOX", "PKT", "BTL", "CUP",
  "STRP", "CPS", "SYRP", "INJ",
]);
const VALID_UNITS_SET = new Set(VALID_UNITS);

const VALID_GST_TYPES = Object.freeze(["none", "exempted", "percentage", "custom"]);
const VALID_FOOD_TYPES = Object.freeze(["veg", "nonveg", "egg"]);
const VALID_DISCOUNT_TYPES = Object.freeze(["percentage", "amount", "none"]);
const VALID_PRODUCT_TAGS = Object.freeze(["hot_deal", "new_arrival", "best_seller", "limited_stock", "clearance"]);
const VALID_PRODUCT_STATUS = Object.freeze(["published", "draft", "archived", "out_of_stock"]);

const KNOWN_BUSINESS_TYPES = new Set(["restaurant", "pharmacy", "grocery", "cloth"]);

const VALID_SPICE_LEVELS = Object.freeze(["none", "mild", "medium", "hot", "extra_hot"]);
const VALID_ALLERGENS = Object.freeze([
  "nuts", "peanuts", "dairy", "gluten", "soy", "egg",
  "shellfish", "fish", "sesame", "mustard", "celery",
  "lupin", "molluscs", "sulphites",
]);

const VALID_SELL_UNITS = Object.freeze(["STRP", "PCS"]);
const VALID_STORAGE_ZONES = Object.freeze(["general", "refrigerated", "controlled", "hazardous"]);

const ALL_DETAIL_KEYS = Object.freeze(["restaurant", "pharmacy", "grocery", "cloth", "general"]);

// ============================================
// PERFORMANCE: In-memory cache for frequently accessed data
// ============================================
const CategoryCache = {
  cache: new Map(),
  ttl: 5 * 60 * 1000, // 5 minutes
  
  getKey(businessId, businessType) {
    return `${businessId}_${businessType}`;
  },
  
  get(businessId, businessType) {
    const key = this.getKey(businessId, businessType);
    const cached = this.cache.get(key);
    if (cached && Date.now() - cached.timestamp < this.ttl) {
      return cached.data;
    }
    this.cache.delete(key);
    return null;
  },
  
  set(businessId, businessType, data) {
    const key = this.getKey(businessId, businessType);
    // Limit cache size
    if (this.cache.size > 1000) {
      const firstKey = this.cache.keys().next().value;
      this.cache.delete(firstKey);
    }
    this.cache.set(key, { data, timestamp: Date.now() });
  },
  
  invalidate(businessId, businessType) {
    if (businessType) {
      this.cache.delete(this.getKey(businessId, businessType));
    } else {
      // Invalidate all for this business
      for (const key of this.cache.keys()) {
        if (key.startsWith(`${businessId}_`)) {
          this.cache.delete(key);
        }
      }
    }
  },
  
  clear() {
    this.cache.clear();
  }
};

// ============================================
// REUSABLE VALIDATORS (Optimized with early returns)
// ============================================
const validators = {
  hsnCode: {
    validator: (v) => !v || REGEX_HSN.test(v),
    message: "HSN code must be 4–8 digits",
  },
  rack: {
    validator: (v) => !v || REGEX_RACK.test(v),
    message: (props) => `${props.value} is not a valid rack identifier!`,
  },
  clothSize: {
    validator: (v) => {
      if (!v) return true;
      if (!Array.isArray(v)) return false;
      for (let i = 0; i < v.length; i++) {
        if (!CLOTH_SIZES_SET.has(String(v[i]).toLowerCase())) return false;
      }
      return true;
    },
    message: "Invalid cloth size in size[]",
  },
  salePrice: {
    validator: function (v) {
      if (v == null) return true;
      return this.totalPrice === undefined || v <= this.totalPrice;
    },
    message: "salePrice cannot exceed totalPrice",
  },
  customQuantityOptions: {
    validator: (v) => {
      if (!v) return true;
      if (!Array.isArray(v) || v.length === 0) return false;
      for (let i = 0; i < v.length; i++) {
        if (v[i] <= 0) return false;
      }
      return true;
    },
    message: "Custom quantity options must be an array of positive numbers",
  },
  saleDateRange: {
    validator: function (v) {
      if (!this.saleStartDate || !this.saleEndDate) return true;
      return this.saleEndDate >= this.saleStartDate;
    },
    message: "Sale end date must be after start date",
  },
  purchaseQtyRange: {
    validator: function (v) {
      if (!this.maxPurchaseQty) return true;
      return this.maxPurchaseQty >= this.minPurchaseQty;
    },
    message: "Max purchase quantity must be >= min purchase quantity",
  },
};

// ============================================
// OPTIMIZED HELPERS
// ============================================
const normalizeSizeArray = (arr) => {
  if (!Array.isArray(arr)) return arr;
  const result = [];
  for (let i = 0; i < arr.length; i++) {
    const val = arr[i];
    if (val != null) {
      const trimmed = String(val).trim().toLowerCase();
      if (trimmed) result.push(trimmed);
    }
  }
  return result;
};

// Optimized transform with early exit
const detailsTransform = (doc, ret) => {
  if (!ret.details) return ret;
  
  let hasDetails = false;
  for (const key of ALL_DETAIL_KEYS) {
    if (ret.details[key] == null) {
      delete ret.details[key];
    } else {
      hasDetails = true;
    }
  }
  
  if (!hasDetails) {
    delete ret.details;
  }
  
  return ret;
};

// Pre-compute search keys efficiently
const generateSearchKeys = (name, brand, category, subcategory, barcode, sku) => {
  const keys = new Set();
  
  const addTerms = (str) => {
    if (!str) return;
    const normalized = String(str).toLowerCase().trim();
    if (normalized) {
      keys.add(normalized);
      // Add individual words
      const words = normalized.split(/\s+/);
      for (const word of words) {
        if (word.length >= 2) keys.add(word);
      }
    }
  };
  
  addTerms(name);
  addTerms(brand);
  addTerms(category);
  addTerms(subcategory);
  if (barcode) keys.add(barcode.toLowerCase());
  if (sku) keys.add(sku.toLowerCase());
  
  return Array.from(keys);
};

// ============================================
// SHARED SUB-SCHEMAS (Optimized with _id: false)
// ============================================

const gstRateSchema = new mongoose.Schema(
  {
    type: { type: String, enum: VALID_GST_TYPES, default: "none" },
    rate: { type: Number, default: 0, min: 0 },
    cgst: { type: Number, default: 0, min: 0 },
    sgst: { type: Number, default: 0, min: 0 },
    igst: { type: Number, default: 0, min: 0 },
    cess: { type: Number, default: 0, min: 0 },
    vat: { type: Number, default: 0, min: 0 },
    cessRate: { type: Number, default: 0, min: 0 },
    note: { type: String, trim: true, default: "" },
  },
  { _id: false, minimize: true }
);

const variantOptionSchema = new mongoose.Schema(
  {
    optionId: { type: String, trim: true },
    name: { type: String, required: true, trim: true },
    price: { type: Number, default: 0, min: 0 },
    isDefault: { type: Boolean, default: false },
  },
  { _id: false, minimize: true }
);

const variantSchema = new mongoose.Schema(
  {
    // CHANGED: removed index:true here — covered by compound index below
    variantId: { type: String, trim: true },
    name: { type: String, trim: true, default: "" },
    description: { type: String, trim: true, default: "" },
    isDefault: { type: Boolean, default: false },
    attributes: { type: Map, of: mongoose.Schema.Types.Mixed, default: () => new Map() },
    image: { type: String, default: "", trim: true },
    barcode: { type: String, trim: true },
    quantity: { type: Number, min: 0, default: 0 },
    inStock: { type: Boolean, default: true },
    price: { type: Number, required: true, min: 0.01 },
    discountPercentage: { type: Number, default: 0, min: 0, max: 100 },
    discountAmountSaved: { type: Number, default: 0, min: 0 },
    hasAddons: { type: Boolean, default: false },
    options: { type: [variantOptionSchema], default: [] },
  },
  { _id: false, minimize: true }
);

// ============================================
// BUSINESS-TYPE-SPECIFIC DETAILS SUB-SCHEMAS
// ============================================

const nutritionSchema = new mongoose.Schema(
  {
    calories: { type: Number, default: null, min: 0 },
    protein: { type: Number, default: null, min: 0 },
    carbohydrates: { type: Number, default: null, min: 0 },
    fat: { type: Number, default: null, min: 0 },
    fiber: { type: Number, default: null, min: 0 },
    sugar: { type: Number, default: null, min: 0 },
    sodium: { type: Number, default: null, min: 0 },
    servingSize: { type: String, default: "", trim: true },
    servingUnit: { type: String, default: "", trim: true },
  },
  { _id: false, minimize: true }
);

const restaurantDetailsSchema = new mongoose.Schema(
  {
    foodType: { type: String, enum: VALID_FOOD_TYPES, default: "veg" },
    spiceLevel: { type: String, enum: VALID_SPICE_LEVELS, default: "none" },
    prepTime: { type: Number, default: null, min: 0, max: 300 },
    allergens: { type: [String], enum: VALID_ALLERGENS, default: [] },
    allergenNote: { type: String, default: "", trim: true, maxlength: 300 },
    nutritionInfo: { type: nutritionSchema, default: null },
  },
  { _id: false, minimize: true }
);

const pharmacyDetailsSchema = new mongoose.Schema(
  {
    hsnCode: { type: String, trim: true, default: null, validate: validators.hsnCode },
    requiresPrescription: { type: Boolean, default: false },
    batchNumber: { type: String, uppercase: true, trim: true },
    manufacturedDate: { type: Date, default: null },
    expiryDate: { type: Date, default: null },
    sellUnit: { type: [String], enum: VALID_SELL_UNITS, default: ["STRP"] },
    unitsPerStrip: {
      type: Number, min: 1, default: null,
      required: function () {
        return Array.isArray(this.sellUnit) && this.sellUnit.includes("PCS");
      },
    },
    looseQty: { type: Number, default: 0, min: 0 },
    storageZone: { type: String, enum: VALID_STORAGE_ZONES, default: "general" },
    rack: { type: String, uppercase: true, trim: true, validate: validators.rack },
    shelf: { type: String, uppercase: true, trim: true },
    bin: { type: String, uppercase: true, trim: true },
  },
  { _id: false, minimize: true }
);

const groceryDetailsSchema = new mongoose.Schema(
  {
    hsnCode: { type: String, trim: true, default: null, validate: validators.hsnCode },
    batchNumber: { type: String, uppercase: true, trim: true },
    manufacturedDate: { type: Date, default: null },
    expiryDate: { type: Date, default: null },
    loose: { type: Boolean, default: false },
    looseQuantity: { type: Number, default: 0, min: 0 },
    customQuantityOptions: {
      type: [Number],
      default: () => [250, 500, 750, 1000],
      validate: validators.customQuantityOptions,
    },
    storageZone: { type: String, enum: VALID_STORAGE_ZONES, default: "general" },
    rack: { type: String, uppercase: true, trim: true, validate: validators.rack },
    shelf: { type: String, uppercase: true, trim: true },
  },
  { _id: false, minimize: true }
);

const clothDetailsSchema = new mongoose.Schema(
  {
    size: {
      type: [String],
      default: [],
      set: normalizeSizeArray,
      validate: validators.clothSize,
    },
    fabric: { type: String, trim: true, default: "" },
    color: { type: [String], default: [] },
    gender: { type: String, enum: ["men", "women", "kids", "unisex"], default: "unisex" },
    fitType: { type: String, trim: true, default: "" },
    careInstructions: { type: String, trim: true, default: "" },
  },
  { _id: false, minimize: true }
);

const generalDetailsSchema = new mongoose.Schema(
  {
    hsnCode: { type: String, trim: true, default: null, validate: validators.hsnCode },
    storageZone: { type: String, enum: VALID_STORAGE_ZONES, default: "general" },
    rack: { type: String, uppercase: true, trim: true, validate: validators.rack },
    shelf: { type: String, uppercase: true, trim: true },
    batchNumber: { type: String, uppercase: true, trim: true },
    manufacturedDate: { type: Date, default: null },
    expiryDate: { type: Date, default: null },
  },
  { _id: false, minimize: true }
);

const detailsSchema = new mongoose.Schema(
  {
    restaurant: { type: restaurantDetailsSchema, default: null },
    pharmacy: { type: pharmacyDetailsSchema, default: null },
    grocery: { type: groceryDetailsSchema, default: null },
    cloth: { type: clothDetailsSchema, default: null },
    general: { type: generalDetailsSchema, default: null },
  },
  { _id: false, minimize: true }
);

// ============================================
// MAIN SCHEMA
// ============================================
const menuItemSchema = new mongoose.Schema(
  {
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Business",
      required: true,
      index: true,
    },

    masterId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Menu",
      index: true,
    },

    businessType: {
      type: String,
      required: true,
      default: "",
      lowercase: true,
      trim: true,
      index: true,
    },

    // Core identity
    name: {
      type: String,
      required: true,
      trim: true,
    },
    name_te: {
      type: String,
      trim: true,
      default: "",
    },
    
    // PERFORMANCE: Pre-computed search keys for faster text search
    // CHANGED: removed index:true — covered by compound { businessId, searchKeys } index below
    searchKeys: {
      type: [String],
      default: [],
    },
    
    // PERFORMANCE: Normalized name for case-insensitive sorting
    // CHANGED: removed index:true — covered by compound { businessId, nameLower } index below
    nameLower: {
      type: String,
      lowercase: true,
      trim: true,
    },
    
    brand: {
      type: String,
      trim: true,
      index: true,
      default: "",
    },
    barcode: {
      type: String,
      index: true,
      trim: true,
      sparse: true,
    },
    sku: {
      type: String,
      trim: true,
      uppercase: true,
      index: true,
      sparse: true,
    },
    productCode: {
      type: String,
      trim: true,
      uppercase: true,
      index: true,
      sparse: true,
    },

    // Taxonomy
    category: {
      type: String,
      default: "uncategorized",
      lowercase: true,
      trim: true,
      index: true,
    },
    subcategory: {
      type: String,
      default: "general",
      lowercase: true,
      trim: true,
      index: true,
    },

    description: { type: String, default: "" },
    photos: { type: [String], default: [] },

    // Pricing
    priceIncludesTax: { type: Boolean, default: true },
    gstRate: gstRateSchema,

    totalPrice: {
      type: Number,
      required: function () {
        return !this.hasVariants;
      },
      min: 0.01,
      index: true,
    },
    salePrice: {
      type: Number,
      min: 0,
      validate: validators.salePrice,
      // CHANGED: removed index:true — covered by compound { businessId, salePrice, inStock } below
    },
    discountType: { type: String, enum: VALID_DISCOUNT_TYPES, default: "none" },
    discountValue: { type: Number, default: 0, min: 0 },
    discountPercentage: { type: Number, default: 0, min: 0, max: 100 },
    discountAmountSaved: { type: Number, default: 0, min: 0 },

    saleStartDate: { type: Date, validate: validators.saleDateRange },
    saleEndDate: { type: Date, index: true, sparse: true },

    // Unit
    unit: {
      type: String,
      required: true,
      trim: true,
      enum: VALID_UNITS,
      default: "piece",
    },

    // Stock
    // CHANGED: removed index:true on inStock — covered by all compound indexes below
    inStock: { type: Boolean, default: true },
    quantity: {
      type: Number,
      min: 0,
      default: 0,
      required: function () { return !this.hasVariants; },
    },
    loose: {
      type: Boolean,
      default: false,
    },
    looseQuantity: {
      type: Number,
      min: 0,
      default: 0,
    },

    // Variants
    // CHANGED: removed index:true on hasVariants — covered by compound partial index below
    hasVariants: { type: Boolean, default: false },
    variants: [variantSchema],
    
    // PERFORMANCE: Pre-computed variant count for filtering
    variantCount: { type: Number, default: 0, min: 0 },

    // Purchase limits
    minPurchaseQty: { type: Number, min: 1, default: 1 },
    maxPurchaseQty: { type: Number, min: 1, default: null, validate: validators.purchaseQtyRange },

    // Return Policy
    returnPolicy: {
      isReturnable: { type: Boolean, default: false },
      returnWindowDays: { type: Number, default: 0, min: 0, max: 30 },
      returnCondition: { type: String, trim: true, default: "", maxlength: 500 },
    },

    // Discovery / status
    // CHANGED: removed index:true on productTags — covered by compound { businessId, productTags, inStock } below
    productTags: { type: [String], enum: VALID_PRODUCT_TAGS, default: [] },
    // CHANGED: removed index:true on productStatus — covered by compound { businessId, businessType, productStatus, inStock } below
    productStatus: { type: String, enum: VALID_PRODUCT_STATUS, default: "published" },
    sellTarget: { type: String, trim: true, default: "" },

    // SEO
    metaTitle: { type: String, trim: true, default: "", maxlength: 160 },
    metaDescription: { type: String, trim: true, default: "", maxlength: 320 },
    metaImage: { type: String, default: "" },

    // Business-type-specific metadata
    details: {
      type: detailsSchema,
      default: () => ({}),
    },
    
    // PERFORMANCE: Analytics counters (updated via $inc for performance)
    // CHANGED: removed index:true on totalSold — covered by compound { businessId, totalSold, inStock } below
    totalSold: { type: Number, default: 0, min: 0 },
    viewCount: { type: Number, default: 0, min: 0 },
    
    // PERFORMANCE: Last stock update timestamp for cache invalidation
    stockUpdatedAt: { type: Date, default: Date.now },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      getters: true,
      transform: detailsTransform,
    },
    toObject: {
      virtuals: true,
      getters: true,
      transform: detailsTransform,
    },
    strict: true,
    minimize: true,
    autoIndex: process.env.NODE_ENV !== "production",
    
    // PERFORMANCE: Read preference for read-heavy workloads
    read: 'secondaryPreferred',
  }
);

// ============================================
// TEXT INDEX FOR FULL-TEXT SEARCH
// ============================================
menuItemSchema.index(
  {
    name: 'text',
    brand: 'text',
    category: 'text',
    subcategory: 'text',
    description: 'text',
  },
  {
    weights: {
      name: 10,
      brand: 5,
      category: 3,
      subcategory: 2,
      description: 1,
    },
    name: 'menu_text_search',
    default_language: 'english',
  }
);

// ============================================
// PRE-VALIDATE HOOK (Optimized)
// ============================================
menuItemSchema.pre("validate", function (next) {
  // Normalize businessType
  if (this.businessType != null) {
    this.businessType = String(this.businessType).trim().toLowerCase();
  }
  const type = this.businessType || "";

  // Auto-generate variantId & optionId; enforce single default variant
  if (this.hasVariants && Array.isArray(this.variants) && this.variants.length > 0) {
    let defaultFound = false;
    
    for (let i = 0; i < this.variants.length; i++) {
      const v = this.variants[i];
      
      // Auto-generate variantId if missing
      if (!v.variantId?.trim()) {
        v.variantId = new mongoose.Types.ObjectId().toString();
      }

      // Auto-generate optionId for each addon option
      if (Array.isArray(v.options)) {
        for (let j = 0; j < v.options.length; j++) {
          if (!v.options[j].optionId) {
            v.options[j].optionId = new mongoose.Types.ObjectId().toString();
          }
        }
      }
      
      // Handle default variant
      if (v.isDefault) {
        if (defaultFound) {
          v.isDefault = false;
        } else {
          defaultFound = true;
        }
      }
    }
    
    // Ensure at least one default
    if (!defaultFound && this.variants.length > 0) {
      this.variants[0].isDefault = true;
    }
    
    // Update variant count
    this.variantCount = this.variants.length;
  } else {
    this.variantCount = 0;
  }

  // Business-type-specific validations
  if (type === "pharmacy") {
    const ph = this.details?.pharmacy;
    if (ph && Array.isArray(ph.sellUnit) && ph.sellUnit.includes("PCS")) {
      if (!ph.unitsPerStrip || ph.unitsPerStrip < 1) {
        return next(new Error("details.pharmacy.unitsPerStrip is required when PCS selling is enabled"));
      }
    }
  }

  if (type === "cloth") {
    const cl = this.details?.cloth;
    if (cl && Array.isArray(cl.size)) {
      cl.size = normalizeSizeArray(cl.size);
    }
  }

  // Auto-fill meta fields
  if (!this.metaTitle && this.name) this.metaTitle = this.name;
  if (!this.metaDescription && this.description) {
    this.metaDescription = this.description.substring(0, 320);
  }

  next();
});

// ============================================
// PRE-SAVE HOOK (Optimized with batched operations)
// ============================================
menuItemSchema.pre("save", function (next) {
  const type = (this.businessType || "").toLowerCase();
  const isNew = this.isNew;
  const modifiedPaths = this.modifiedPaths();

  // masterId fallback
  if (!this.masterId) this.masterId = this._id;

  // Generate nameLower for sorting
  if (this.isModified('name') || isNew) {
    this.nameLower = (this.name || '').toLowerCase().trim();
  }

  // Generate search keys only if relevant fields changed
  if (isNew || modifiedPaths.some(p => ['name', 'brand', 'category', 'subcategory', 'barcode', 'sku'].includes(p))) {
    this.searchKeys = generateSearchKeys(
      this.name,
      this.brand,
      this.category,
      this.subcategory,
      this.barcode,
      this.sku
    );
  }

  // Normalize photos
  if (typeof this.photos === "string") {
    const s = this.photos.trim();
    this.photos = s ? [s] : [];
  } else if (!Array.isArray(this.photos)) {
    this.photos = [];
  } else if (this.isModified('photos')) {
    this.photos = this.photos.map((p) => String(p).trim()).filter(Boolean);
  }

  // Variants roll-up
  if (this.hasVariants && Array.isArray(this.variants) && this.variants.length) {
    let minPrice = Infinity;
    let totalQty = 0;
    let hasStock = false;

    for (let i = 0; i < this.variants.length; i++) {
      const v = this.variants[i];
      
      // Compute per-variant hasAddons flag
      v.hasAddons = Array.isArray(v.options) && v.options.length > 0;

      const price = v.price || 0;
      const qty = v.quantity || 0;

      if (price > 0 && price < minPrice) minPrice = price;
      totalQty += qty;
      if (!hasStock && v.inStock && qty > 0) hasStock = true;
    }

    if (minPrice !== Infinity) this.totalPrice = minPrice;
    this.quantity = totalQty;
    
    if (this.productStatus !== "draft") {
      this.inStock = hasStock;
    }

    // Clear item-level discount for variant items
    this.discountType = "none";
    this.discountValue = 0;
    this.discountPercentage = 0;
    this.discountAmountSaved = 0;
    this.salePrice = this.totalPrice || 0;
  } else {
    // Discount calculation for flat items
    const resolvedPrice = Number(this.totalPrice || 0);
    
    if (this.discountType === "percentage" && this.discountValue > 0) {
      const amt = (resolvedPrice * this.discountValue) / 100;
      this.discountPercentage = this.discountValue;
      this.discountAmountSaved = Math.round(amt * 100) / 100;
      this.salePrice = Math.round((resolvedPrice - amt) * 100) / 100;
    } else if (this.discountType === "amount" && this.discountValue > 0) {
      this.discountAmountSaved = this.discountValue;
      this.discountPercentage = resolvedPrice > 0
        ? Math.round((this.discountValue / resolvedPrice) * 10000) / 100
        : 0;
      this.salePrice = Math.round(Math.max(0, resolvedPrice - this.discountValue) * 100) / 100;
    } else {
      this.discountType = "none";
      this.discountValue = 0;
      this.discountPercentage = 0;
      this.discountAmountSaved = 0;
      this.salePrice = resolvedPrice;
    }
  }

  const topLooseQty = Number(this.looseQuantity || 0);

  // Pharmacy-specific stock logic
  if (type === "pharmacy") {
    const ph = this.details?.pharmacy;
    if (ph) {
      this.inStock = this.quantity > 0 || (ph.looseQty || 0) > 0;
    }
  } else if (this.loose) {
    this.inStock = this.quantity > 0 || topLooseQty > 0;
  }

  // Auto-status when out of stock
  if (
    this.quantity === 0 &&
    !(this.loose && topLooseQty > 0) &&
    !(type === "pharmacy" && (this.details?.pharmacy?.looseQty || 0) > 0) &&
    this.productStatus !== "archived"
  ) {
    if (this.productStatus === "published") this.productStatus = "out_of_stock";
  }

  // Strip irrelevant details sub-docs
  if (this.details) {
    const relevantKey = KNOWN_BUSINESS_TYPES.has(type) ? type : "general";
    for (const key of ALL_DETAIL_KEYS) {
      if (key !== relevantKey) {
        this.details[key] = undefined;
      }
    }
  }

  // Update stock timestamp if quantity changed
  if (this.isModified('quantity') || this.isModified('inStock')) {
    this.stockUpdatedAt = new Date();
  }

  // Invalidate category cache
  if (isNew || this.isModified('category') || this.isModified('subcategory')) {
    CategoryCache.invalidate(this.businessId?.toString(), this.businessType);
  }

  next();
});

// ============================================
// POST-SAVE HOOK (Cache invalidation)
// ============================================
menuItemSchema.post("save", function (doc) {
  // Invalidate caches after save
  CategoryCache.invalidate(doc.businessId?.toString(), doc.businessType);
});

// ============================================
// PRE-FINDONEANDUPDATE HOOK (Optimized)
// ============================================
menuItemSchema.pre("findOneAndUpdate", async function (next) {
  const update = this.getUpdate();
  if (!update) return next();

  const updateData = update.$set || update;

  // Skip if no price-related updates
  if (updateData.salePrice === undefined && 
      updateData.totalPrice === undefined &&
      updateData.discountType === undefined &&
      updateData.discountValue === undefined) {
    return next();
  }

  try {
    const docToUpdate = await this.model.findOne(this.getFilter()).select('totalPrice salePrice discountType discountValue').lean();
    if (!docToUpdate) return next();

    const effectiveTotalPrice = updateData.totalPrice !== undefined
      ? Number(updateData.totalPrice)
      : Number(docToUpdate.totalPrice || 0);

    const effectiveSalePrice = updateData.salePrice !== undefined
      ? Number(updateData.salePrice)
      : Number(docToUpdate.salePrice || 0);

    // Auto-adjust salePrice if it exceeds totalPrice
    if (effectiveSalePrice > 0 && effectiveSalePrice > effectiveTotalPrice) {
      const target = update.$set ? update.$set : update;
      target.salePrice = effectiveTotalPrice;
    }

    // Recalculate discount fields when totalPrice changes
    if (updateData.totalPrice !== undefined) {
      const newTotalPrice = Number(updateData.totalPrice);
      const discountType = updateData.discountType || docToUpdate.discountType || "none";
      const discountValue = updateData.discountValue !== undefined
        ? Number(updateData.discountValue)
        : Number(docToUpdate.discountValue || 0);

      let newSalePrice = newTotalPrice;
      let newDiscountAmountSaved = 0;
      let newDiscountPercentage = 0;

      if (discountType === "percentage" && discountValue > 0) {
        const discountAmt = (newTotalPrice * discountValue) / 100;
        newDiscountAmountSaved = Math.round(discountAmt * 100) / 100;
        newDiscountPercentage = discountValue;
        newSalePrice = Math.round((newTotalPrice - discountAmt) * 100) / 100;
      } else if (discountType === "amount" && discountValue > 0) {
        newDiscountAmountSaved = discountValue;
        newDiscountPercentage = newTotalPrice > 0
          ? Math.round((discountValue / newTotalPrice) * 10000) / 100
          : 0;
        newSalePrice = Math.round(Math.max(0, newTotalPrice - discountValue) * 100) / 100;
      }

      const target = update.$set ? update.$set : update;
      target.salePrice = newSalePrice;
      target.discountAmountSaved = newDiscountAmountSaved;
      target.discountPercentage = newDiscountPercentage;
    }

    next();
  } catch (error) {
    console.error("[menuModel] pre-findOneAndUpdate error:", error);
    next(error);
  }
});

// ============================================
// VIRTUALS
// ============================================
menuItemSchema.virtual("currentPrice").get(function () {
  if (this.salePrice != null && !Number.isNaN(this.salePrice)) return Number(this.salePrice);
  if (!this.totalPrice) return 0;
  return Math.round(this.totalPrice * (1 - (this.discountPercentage || 0) / 100) * 100) / 100;
});

menuItemSchema.virtual("isOnDiscount").get(function () {
  if (this.discountValue > 0 && this.discountType !== "none") return true;
  if (this.salePrice != null && this.totalPrice != null) return this.salePrice < this.totalPrice;
  return (this.discountPercentage || 0) > 0;
});

menuItemSchema.virtual("discountLabel").get(function () {
  if (!this.discountValue || this.discountType === "none") return null;
  return this.discountType === "percentage"
    ? `${this.discountValue}% OFF`
    : `₹${this.discountValue} OFF`;
});

menuItemSchema.virtual("isSaleActive").get(function () {
  if (!this.saleStartDate || !this.saleEndDate) return false;
  const now = new Date();
  return now >= this.saleStartDate && now <= this.saleEndDate;
});

menuItemSchema.virtual("defaultVariant").get(function () {
  if (!this.hasVariants || !Array.isArray(this.variants) || !this.variants.length) return null;
  return this.variants.find((v) => v.isDefault) || this.variants[0];
});

menuItemSchema.virtual("pricePerTablet").get(function () {
  const ph = this.details?.pharmacy;
  if (!ph) return null;
  if (Array.isArray(ph.sellUnit) && ph.sellUnit.includes("PCS") && ph.unitsPerStrip > 0) {
    const base = this.salePrice ?? this.totalPrice ?? 0;
    return Math.round((base / ph.unitsPerStrip) * 100) / 100;
  }
  return null;
});

menuItemSchema.virtual("availableTablets").get(function () {
  const ph = this.details?.pharmacy;
  if (!ph) return null;
  const ups = ph.unitsPerStrip || 0;
  return (this.quantity || 0) * ups + (ph.looseQty || 0);
});

// ============================================
// INSTANCE METHODS (Optimized)
// ============================================
menuItemSchema.methods.deductStock = function (unit, qty) {
  const type = this.businessType;

  if (type === "pharmacy") {
    const ph = this.details.pharmacy;
    const sellsPCS = Array.isArray(ph.sellUnit) && ph.sellUnit.includes("PCS");

    if (unit === "PCS" && !sellsPCS) throw new Error("Tablet selling is not enabled for this item");
    if (unit === "PCS" && (!ph.unitsPerStrip || ph.unitsPerStrip < 1))
      throw new Error("unitsPerStrip is missing");

    if (unit === "STRP") {
      if (qty > this.quantity) throw new Error("Not enough strips");
      this.quantity -= qty;
    } else if (unit === "PCS") {
      let remaining = qty;
      if (ph.looseQty >= remaining) {
        ph.looseQty -= remaining;
        remaining = 0;
      } else {
        remaining -= ph.looseQty;
        ph.looseQty = 0;
      }
      if (remaining > 0) {
        const stripsToBreak = Math.ceil(remaining / ph.unitsPerStrip);
        if (stripsToBreak > this.quantity) throw new Error("Not enough stock");
        this.quantity -= stripsToBreak;
        ph.looseQty += stripsToBreak * ph.unitsPerStrip - remaining;
      }
    }
    this.inStock = this.quantity > 0 || ph.looseQty > 0;
    this.stockUpdatedAt = new Date();
    return;
  }

  if (qty > this.quantity) throw new Error("Insufficient stock");
  this.quantity -= qty;
  this.inStock = this.quantity > 0;
  this.stockUpdatedAt = new Date();
};

menuItemSchema.methods.applyDiscount = function (percentage) {
  if (percentage < 0 || percentage > 100) throw new Error("Discount percentage must be 0–100");
  if (this.hasVariants) {
    throw new Error("Cannot apply item-level discount when item has variants.");
  }

  this.discountType = "percentage";
  this.discountValue = percentage;
  this.discountPercentage = percentage;
  if (this.totalPrice) {
    this.discountAmountSaved = Math.round((this.totalPrice * percentage) / 100 * 100) / 100;
    this.salePrice = Math.round(this.totalPrice * (1 - percentage / 100) * 100) / 100;
  }
  return this;
};

menuItemSchema.methods.applyFixedDiscount = function (amount) {
  if (amount < 0) throw new Error("Discount amount cannot be negative");
  if (amount >= this.totalPrice) throw new Error("Discount amount cannot exceed or equal price");
  if (this.hasVariants) {
    throw new Error("Cannot apply item-level discount when item has variants.");
  }

  this.discountType = "amount";
  this.discountValue = amount;
  this.discountAmountSaved = amount;
  if (this.totalPrice) {
    this.discountPercentage = Math.round((amount / this.totalPrice) * 10000) / 100;
    this.salePrice = Math.round((this.totalPrice - amount) * 100) / 100;
  }
  return this;
};

menuItemSchema.methods.removeDiscount = function () {
  this.discountType = "none";
  this.discountValue = 0;
  this.discountPercentage = 0;
  this.discountAmountSaved = 0;
  if (!this.hasVariants && this.totalPrice) this.salePrice = this.totalPrice;
  return this;
};

menuItemSchema.methods.findVariant = function (variantId) {
  if (!Array.isArray(this.variants)) return null;
  return this.variants.find((v) => v.variantId === variantId) || null;
};

menuItemSchema.methods.getDetails = function () {
  return this.details?.[this.businessType] ?? null;
};

// ============================================
// STATIC METHODS (Optimized with projections and caching)
// ============================================

// Essential fields projection for list views
const ESSENTIAL_FIELDS = {
  name: 1,
  nameLower: 1,
  businessType: 1,
  totalPrice: 1,
  salePrice: 1,
  discountPercentage: 1,
  inStock: 1,
  quantity: 1,
  category: 1,
  subcategory: 1,
  photos: 1,
  productTags: 1,
  productStatus: 1,
  totalSold: 1,
  createdAt: 1,
};

const CARD_FIELDS = {
  ...ESSENTIAL_FIELDS,
  brand: 1,
  unit: 1,
  hasVariants: 1,
  variantCount: 1,
};

// Basic finders with lean()
menuItemSchema.statics.findByBusinessId = function (businessId, projection = ESSENTIAL_FIELDS) {
  return this.find({ businessId }, projection).lean();
};

menuItemSchema.statics.findInStock = function (businessId, projection = ESSENTIAL_FIELDS) {
  return this.find({ businessId, inStock: true }, projection).lean();
};

menuItemSchema.statics.findByCategory = function (businessId, category, projection = ESSENTIAL_FIELDS) {
  return this.find({ businessId, category: category.toLowerCase() }, projection).lean();
};

menuItemSchema.statics.findByBarcode = function (businessId, barcode) {
  return this.findOne({ businessId, barcode }).lean();
};

menuItemSchema.statics.findByVariantBarcode = function (businessId, barcode) {
  return this.findOne({ businessId, "variants.barcode": barcode }).lean();
};

// PERFORMANCE: Optimized search using text index
menuItemSchema.statics.textSearch = function (businessId, searchTerm, options = {}) {
  const { limit = 20, skip = 0, inStockOnly = false, businessType = null } = options;
  
  const query = {
    businessId,
    $text: { $search: searchTerm },
  };
  
  if (inStockOnly) query.inStock = true;
  if (businessType) query.businessType = businessType;
  
  return this.find(query, { score: { $meta: 'textScore' }, ...CARD_FIELDS })
    .sort({ score: { $meta: 'textScore' } })
    .skip(skip)
    .limit(limit)
    .lean();
};

// Fallback search using searchKeys (for partial matching)
menuItemSchema.statics.searchByKeys = function (businessId, searchTerm, limit = 20) {
  const terms = searchTerm.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return Promise.resolve([]);
  
  return this.find({ 
    businessId, 
    searchKeys: { $all: terms } 
  }, CARD_FIELDS)
    .limit(limit)
    .lean();
};

// PERFORMANCE: Regex search with index hint
menuItemSchema.statics.searchByRegex = function (businessId, searchTerm, options = {}) {
  const { limit = 20, businessType = null } = options;
  const escapedTerm = searchTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(escapedTerm, 'i');
  
  const query = {
    businessId,
    $or: [
      { name: regex },
      { brand: regex },
      { searchKeys: regex },
    ],
  };
  
  if (businessType) query.businessType = businessType;
  
  return this.find(query, CARD_FIELDS)
    .limit(limit)
    .lean();
};

menuItemSchema.statics.findExpiringSoon = function (businessId, daysAhead = 30) {
  const future = new Date();
  future.setDate(future.getDate() + daysAhead);
  const now = new Date();
  
  return this.find({
    businessId,
    $or: [
      { "details.pharmacy.expiryDate": { $lte: future, $gte: now } },
      { "details.grocery.expiryDate": { $lte: future, $gte: now } },
    ],
  }, { ...ESSENTIAL_FIELDS, details: 1 })
    .sort({ "details.pharmacy.expiryDate": 1 })
    .lean();
};

menuItemSchema.statics.findLowStock = function (businessId, threshold = 10) {
  return this.find({
    businessId, 
    hasVariants: false, 
    quantity: { $lte: threshold, $gt: 0 },
  }, ESSENTIAL_FIELDS)
    .sort({ quantity: 1 })
    .lean();
};

menuItemSchema.statics.findByProductTag = function (businessId, tag, projection = ESSENTIAL_FIELDS) {
  return this.find({ businessId, productTags: tag }, projection).lean();
};

menuItemSchema.statics.findActiveSales = function (businessId, projection = ESSENTIAL_FIELDS) {
  const now = new Date();
  return this.find({ 
    businessId, 
    saleStartDate: { $lte: now }, 
    saleEndDate: { $gte: now } 
  }, projection).lean();
};

menuItemSchema.statics.findByStatus = function (businessId, status, projection = ESSENTIAL_FIELDS) {
  return this.find({ businessId, productStatus: status }, projection).lean();
};

menuItemSchema.statics.findBySKU = function (businessId, sku) {
  return this.findOne({ businessId, sku: sku.toUpperCase() }).lean();
};

menuItemSchema.statics.findByProductCode = function (businessId, productCode) {
  return this.findOne({ businessId, productCode: productCode.toUpperCase() }).lean();
};

// Restaurant statics
menuItemSchema.statics.findByAllergen = function (businessId, allergen, projection = ESSENTIAL_FIELDS) {
  return this.find({ 
    businessId, 
    businessType: "restaurant", 
    "details.restaurant.allergens": allergen 
  }, projection).lean();
};

menuItemSchema.statics.findBySpiceLevel = function (businessId, level, projection = ESSENTIAL_FIELDS) {
  return this.find({ 
    businessId, 
    businessType: "restaurant", 
    "details.restaurant.spiceLevel": level 
  }, projection).lean();
};

menuItemSchema.statics.findWithAddons = function (businessId, projection = ESSENTIAL_FIELDS) {
  return this.find({ businessId, "variants.hasAddons": true }, projection).lean();
};

menuItemSchema.statics.findByPrepTimeRange = function (businessId, maxMinutes, projection = ESSENTIAL_FIELDS) {
  return this.find({
    businessId, 
    businessType: "restaurant", 
    "details.restaurant.prepTime": { $lte: maxMinutes, $gt: 0 } 
  }, projection).lean();
};

// Pharmacy statics
menuItemSchema.statics.findByPrescription = function (businessId, projection = ESSENTIAL_FIELDS) {
  return this.find({ 
    businessId, 
    businessType: "pharmacy", 
    "details.pharmacy.requiresPrescription": true 
  }, projection).lean();
};

// ============================================
// PERFORMANCE: AGGREGATION METHODS
// ============================================

// Get categories with product counts (cached)
menuItemSchema.statics.getCategoriesWithCounts = async function (businessId, businessType = null) {
  const cacheKey = businessType || 'all';
  const cached = CategoryCache.get(businessId.toString(), cacheKey);
  if (cached) return cached;

  const match = { businessId: new mongoose.Types.ObjectId(businessId) };
  if (businessType) match.businessType = businessType;

  const result = await this.aggregate([
    { $match: match },
    {
      $group: {
        _id: { category: '$category', subcategory: '$subcategory' },
        count: { $sum: 1 },
        inStockCount: { $sum: { $cond: ['$inStock', 1, 0] } },
      },
    },
    {
      $group: {
        _id: '$_id.category',
        totalItems: { $sum: '$count' },
        inStockItems: { $sum: '$inStockCount' },
        subcategories: {
          $push: {
            name: '$_id.subcategory',
            count: '$count',
            inStockCount: '$inStockCount',
          },
        },
      },
    },
    { $sort: { totalItems: -1 } },
  ]);

  const formatted = result.map((r) => ({
    category: r._id,
    totalItems: r.totalItems,
    inStockItems: r.inStockItems,
    subcategories: r.subcategories.sort((a, b) => b.count - a.count),
  }));

  CategoryCache.set(businessId.toString(), cacheKey, formatted);
  return formatted;
};

// Get price range for filters
menuItemSchema.statics.getPriceRange = async function (businessId, businessType = null) {
  const match = { businessId: new mongoose.Types.ObjectId(businessId), inStock: true };
  if (businessType) match.businessType = businessType;

  const result = await this.aggregate([
    { $match: match },
    {
      $group: {
        _id: null,
        minPrice: { $min: '$salePrice' },
        maxPrice: { $max: '$salePrice' },
        avgPrice: { $avg: '$salePrice' },
      },
    },
  ]);

  return result[0] || { minPrice: 0, maxPrice: 0, avgPrice: 0 };
};

// Get hot selling products
menuItemSchema.statics.getHotSelling = function (businessId, options = {}) {
  const { limit = 20, businessType = null, daysBack = 30 } = options;
  
  const match = { 
    businessId: new mongoose.Types.ObjectId(businessId),
    inStock: true,
    productStatus: 'published',
  };
  if (businessType) match.businessType = businessType;

  return this.find(match, CARD_FIELDS)
    .sort({ totalSold: -1, createdAt: -1 })
    .limit(limit)
    .lean();
};

// Get new arrivals
menuItemSchema.statics.getNewArrivals = function (businessId, options = {}) {
  const { limit = 20, businessType = null, daysBack = 30 } = options;
  
  const dateThreshold = new Date();
  dateThreshold.setDate(dateThreshold.getDate() - daysBack);
  
  const match = { 
    businessId: new mongoose.Types.ObjectId(businessId),
    inStock: true,
    productStatus: 'published',
    createdAt: { $gte: dateThreshold },
  };
  if (businessType) match.businessType = businessType;

  return this.find(match, CARD_FIELDS)
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();
};

// Get products on discount
menuItemSchema.statics.getDiscountedProducts = function (businessId, options = {}) {
  const { limit = 20, businessType = null, minDiscount = 1 } = options;
  
  const match = { 
    businessId: new mongoose.Types.ObjectId(businessId),
    inStock: true,
    productStatus: 'published',
    discountPercentage: { $gte: minDiscount },
  };
  if (businessType) match.businessType = businessType;

  return this.find(match, CARD_FIELDS)
    .sort({ discountPercentage: -1 })
    .limit(limit)
    .lean();
};

// Dashboard stats aggregation
menuItemSchema.statics.getDashboardStats = async function (businessId) {
  const result = await this.aggregate([
    { $match: { businessId: new mongoose.Types.ObjectId(businessId) } },
    {
      $group: {
        _id: null,
        totalProducts: { $sum: 1 },
        inStockProducts: { $sum: { $cond: ['$inStock', 1, 0] } },
        outOfStockProducts: { $sum: { $cond: ['$inStock', 0, 1] } },
        publishedProducts: { $sum: { $cond: [{ $eq: ['$productStatus', 'published'] }, 1, 0] } },
        draftProducts: { $sum: { $cond: [{ $eq: ['$productStatus', 'draft'] }, 1, 0] } },
        archivedProducts: { $sum: { $cond: [{ $eq: ['$productStatus', 'archived'] }, 1, 0] } },
        totalValue: { $sum: { $multiply: ['$quantity', '$salePrice'] } },
        avgPrice: { $avg: '$salePrice' },
        productsWithDiscount: { $sum: { $cond: [{ $gt: ['$discountPercentage', 0] }, 1, 0] } },
        productsWithVariants: { $sum: { $cond: ['$hasVariants', 1, 0] } },
      },
    },
  ]);

  return result[0] || {
    totalProducts: 0,
    inStockProducts: 0,
    outOfStockProducts: 0,
    publishedProducts: 0,
    draftProducts: 0,
    archivedProducts: 0,
    totalValue: 0,
    avgPrice: 0,
    productsWithDiscount: 0,
    productsWithVariants: 0,
  };
};

// ============================================
// PERFORMANCE: BULK OPERATIONS
// ============================================

// Bulk stock update
menuItemSchema.statics.bulkUpdateStock = async function (updates) {
  // updates = [{ _id, quantity, inStock }, ...]
  const bulkOps = updates.map((u) => ({
    updateOne: {
      filter: { _id: u._id },
      update: { 
        $set: { 
          quantity: u.quantity, 
          inStock: u.inStock !== undefined ? u.inStock : u.quantity > 0,
          stockUpdatedAt: new Date(),
        },
      },
    },
  }));

  return this.bulkWrite(bulkOps, { ordered: false });
};

// Bulk price update
menuItemSchema.statics.bulkUpdatePrices = async function (updates) {
  // updates = [{ _id, totalPrice, salePrice?, discountPercentage? }, ...]
  const bulkOps = updates.map((u) => {
    const setFields = { totalPrice: u.totalPrice };
    
    if (u.salePrice !== undefined) {
      setFields.salePrice = u.salePrice;
    } else {
      setFields.salePrice = u.totalPrice;
    }
    
    if (u.discountPercentage !== undefined) {
      setFields.discountPercentage = u.discountPercentage;
      setFields.discountType = u.discountPercentage > 0 ? 'percentage' : 'none';
      setFields.discountValue = u.discountPercentage;
      setFields.discountAmountSaved = Math.round((u.totalPrice * u.discountPercentage) / 100 * 100) / 100;
      setFields.salePrice = Math.round(u.totalPrice * (1 - u.discountPercentage / 100) * 100) / 100;
    }

    return {
      updateOne: {
        filter: { _id: u._id },
        update: { $set: setFields },
      },
    };
  });

  return this.bulkWrite(bulkOps, { ordered: false });
};

// Bulk status update
menuItemSchema.statics.bulkUpdateStatus = async function (ids, status) {
  return this.updateMany(
    { _id: { $in: ids } },
    { $set: { productStatus: status } }
  );
};

// Increment sold count (atomic operation)
menuItemSchema.statics.incrementSoldCount = function (productId, quantity = 1) {
  return this.updateOne(
    { _id: productId },
    { $inc: { totalSold: quantity } }
  );
};

// Bulk increment sold counts
menuItemSchema.statics.bulkIncrementSoldCounts = function (updates) {
  // updates = [{ productId, quantity }, ...]
  const bulkOps = updates.map((u) => ({
    updateOne: {
      filter: { _id: u.productId },
      update: { $inc: { totalSold: u.quantity } },
    },
  }));

  return this.bulkWrite(bulkOps, { ordered: false });
};

// ============================================
// PERFORMANCE: PAGINATION HELPER
// ============================================
menuItemSchema.statics.paginate = async function (query, options = {}) {
  const {
    page = 1,
    limit = 20,
    sort = { createdAt: -1 },
    projection = CARD_FIELDS,
    populate = null,
  } = options;

  const skip = (page - 1) * limit;

  // Run count and find in parallel
  const [total, items] = await Promise.all([
    this.countDocuments(query),
    this.find(query, projection)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean()
      .then((docs) => populate ? this.populate(docs, populate) : docs),
  ]);

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      hasNextPage: page * limit < total,
      hasPrevPage: page > 1,
    },
  };
};

// ============================================
// QUERY HELPERS (Optimized)
// ============================================
menuItemSchema.query.byBusiness = function (businessId) { 
  return this.where({ businessId }); 
};

menuItemSchema.query.inStockOnly = function () { 
  return this.where({ inStock: true }); 
};

menuItemSchema.query.byCategory = function (category) { 
  return this.where({ category: category.toLowerCase() }); 
};

menuItemSchema.query.byBusinessType = function (type) { 
  return this.where({ businessType: type }); 
};

menuItemSchema.query.publishedOnly = function () { 
  return this.where({ productStatus: "published" }); 
};

menuItemSchema.query.byTag = function (tag) { 
  return this.where({ productTags: tag }); 
};

menuItemSchema.query.byStatus = function (status) { 
  return this.where({ productStatus: status }); 
};

menuItemSchema.query.onDiscount = function () {
  return this.where({ discountType: { $ne: "none" }, discountValue: { $gt: 0 } });
};

menuItemSchema.query.priceRange = function (min, max) {
  const condition = {};
  if (min != null) condition.$gte = min;
  if (max != null) condition.$lte = max;
  return this.where({ salePrice: condition });
};

menuItemSchema.query.activeSales = function () {
  const now = new Date();
  return this.where({ saleStartDate: { $lte: now }, saleEndDate: { $gte: now } });
};

menuItemSchema.query.selectEssentials = function () {
  return this.select(ESSENTIAL_FIELDS);
};

menuItemSchema.query.selectCard = function () {
  return this.select(CARD_FIELDS);
};

// Restaurant query helpers
menuItemSchema.query.bySpiceLevel = function (level) {
  return this.where({ "details.restaurant.spiceLevel": level });
};

menuItemSchema.query.allergenFree = function (allergenList) {
  return this.where({ "details.restaurant.allergens": { $nin: allergenList } });
};

menuItemSchema.query.withAddons = function () {
  return this.where({ "variants.hasAddons": true });
};

menuItemSchema.query.maxPrepTime = function (minutes) {
  return this.where({ "details.restaurant.prepTime": { $lte: minutes } });
};

// ============================================
// OPTIMIZED COMPOUND INDEXES
// All single-field indexes that are made redundant by these compounds
// have had index:true removed from the schema field definitions above.
// ============================================

// ── Core lookup ──────────────────────────────────────────────────────────────

// Status + stock lookup (admin dashboards, published product listings)
menuItemSchema.index({ businessId: 1, businessType: 1, productStatus: 1, inStock: 1 });

// MERGED: was two separate indexes:
//   { businessId, businessType, category, inStock }
//   { businessId, category, subcategory, inStock }
// Single wider index covers both query shapes as prefix subsets
menuItemSchema.index({ businessId: 1, businessType: 1, category: 1, subcategory: 1, inStock: 1 });

// ── Sorting / ranking ────────────────────────────────────────────────────────

// Price-range filtering + sort
menuItemSchema.index({ businessId: 1, salePrice: 1, inStock: 1 });

// Hot-selling sort
menuItemSchema.index({ businessId: 1, totalSold: -1, inStock: 1 });

// New-arrivals sort
menuItemSchema.index({ businessId: 1, createdAt: -1, inStock: 1 });

// Name sort / autocomplete
// menuItemSchema.index({ businessId: 1, nameLower: 1 });

// ── Discount filtering ───────────────────────────────────────────────────────

menuItemSchema.index(
  { businessId: 1, discountPercentage: -1, inStock: 1 },
  { partialFilterExpression: { discountPercentage: { $gt: 0 } } }
);

// ── Search ───────────────────────────────────────────────────────────────────

menuItemSchema.index({ businessId: 1, searchKeys: 1 });

// ── Unique lookup indexes ────────────────────────────────────────────────────

// Per-business barcode uniqueness (top-level product)
menuItemSchema.index({ businessId: 1, barcode: 1 }, { unique: true, sparse: true });

// MERGED: variant sub-document indexes combined into one compound
//   was: { businessId, "variants.barcode" }  sparse
//        { businessId, "variants.variantId" }
//        { businessId, "variants.hasAddons" }  sparse + partial
// Single index covers all three variant lookup patterns
menuItemSchema.index(
  { businessId: 1, "variants.variantId": 1, "variants.barcode": 1, "variants.hasAddons": 1 },
  {
    sparse: true,
    partialFilterExpression: { hasVariants: true },
  }
);

// Master reference
menuItemSchema.index({ masterId: 1, businessId: 1 });

// ── Stock management ─────────────────────────────────────────────────────────

menuItemSchema.index(
  { businessId: 1, quantity: 1, stockUpdatedAt: -1 },
  { partialFilterExpression: { hasVariants: false } }
);

// ── Tags ─────────────────────────────────────────────────────────────────────

menuItemSchema.index({ businessId: 1, productTags: 1, inStock: 1 });

// ── Sale period ──────────────────────────────────────────────────────────────

menuItemSchema.index({ businessId: 1, saleStartDate: 1, saleEndDate: 1 }, { sparse: true });

// ── Unique identifiers ───────────────────────────────────────────────────────

// menuItemSchema.index(
//   { businessId: 1, sku: 1 },
//   { unique: true, sparse: true, partialFilterExpression: { sku: { $exists: true, $ne: null } } }
// );

menuItemSchema.index(
  { businessId: 1, productCode: 1 },
  { unique: true, sparse: true, partialFilterExpression: { productCode: { $exists: true, $ne: null } } }
);

// ── Business-type-specific ───────────────────────────────────────────────────

// MERGED: pharmacy + grocery expiry into one index covering both business types
menuItemSchema.index(
  { businessId: 1, "details.pharmacy.expiryDate": 1, "details.grocery.expiryDate": 1 },
  {
    partialFilterExpression: {
      businessType: { $in: ["pharmacy", "grocery"] },
    },
  }
);

// Prescription flag (pharmacy only)
menuItemSchema.index(
  { businessId: 1, "details.pharmacy.requiresPrescription": 1 },
  { partialFilterExpression: { businessType: "pharmacy" } }
);

// MERGED: restaurant spiceLevel + prepTime into one compound partial index
//   was: { businessId, "details.restaurant.spiceLevel" }  partial restaurant
//        { businessId, "details.restaurant.prepTime" }    partial restaurant
menuItemSchema.index(
  { businessId: 1, "details.restaurant.spiceLevel": 1, "details.restaurant.prepTime": 1 },
  { partialFilterExpression: { businessType: "restaurant" } }
);

// ============================================
// CACHE UTILITIES (Exported for external use)
// ============================================
menuItemSchema.statics.clearCategoryCache = function (businessId, businessType = null) {
  CategoryCache.invalidate(businessId?.toString(), businessType);
};

menuItemSchema.statics.clearAllCache = function () {
  CategoryCache.clear();
};

// ============================================
// PERFORMANCE: NEW ENDPOINTS FOR DASHBOARD STATS & PAGINATION
// ============================================

/**
 * Get lightweight stats for dashboard (no documents loaded)
 * Returns counts only - used for dashboard cards
 */
menuItemSchema.statics.getQuickStats = async function (businessId) {
  const stats = await this.aggregate([
    { $match: { businessId: new mongoose.Types.ObjectId(businessId) } },
    {
      $facet: {
        total: [{ $count: "count" }],
        inStock: [
          { 
            $match: { 
              $or: [
                { inStock: true, quantity: { $gt: 10 } },
                { hasVariants: true, "variants.0": { $exists: true }, "variants.quantity": { $gt: 10 } }
              ]
            } 
          },
          { $count: "count" }
        ],
        lowStock: [
          { 
            $match: { 
              $or: [
                { hasVariants: false, quantity: { $gt: 0, $lte: 10 } },
                { hasVariants: true, "variants.quantity": { $gt: 0, $lte: 10 } }
              ]
            } 
          },
          { $count: "count" }
        ],
        outOfStock: [
          { 
            $match: { 
              $or: [
                { hasVariants: false, quantity: { $lte: 0 } },
                { hasVariants: true, "variants.quantity": { $lte: 0 } },
                { inStock: false }
              ]
            } 
          },
          { $count: "count" }
        ],
        expiring: [
          {
            $match: {
              $or: [
                {
                  "details.pharmacy.expiryDate": {
                    $exists: true,
                    $ne: null,
                    $gte: new Date(),
                    $lte: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000)
                  }
                },
                {
                  "details.grocery.expiryDate": {
                    $exists: true,
                    $ne: null,
                    $gte: new Date(),
                    $lte: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000)
                  }
                },
              ]
            }
          },
          { $count: "count" }
        ],
        categories: [
          { 
            $group: { 
              _id: "$category", 
              count: { $sum: 1 },
              subcategories: { $addToSet: "$subcategory" }
            } 
          },
          { $project: { name: "$_id", count: 1, subcategories: 1, _id: 0 } },
          { $sort: { count: -1 } },
          { $limit: 20 }
        ]
      }
    }
  ]).allowDiskUse(true);

  const result = stats[0];
  
  return {
    totalProducts: result.total[0]?.count || 0,
    inStock: result.inStock[0]?.count || 0,
    lowStock: result.lowStock[0]?.count || 0,
    outOfStock: result.outOfStock[0]?.count || 0,
    expiring: result.expiring[0]?.count || 0,
    categories: result.categories || [],
  };
};

/**
 * Paginated query with server-side filtering
 * Optimized for large datasets (lakhs of products)
 */
menuItemSchema.statics.paginatedQuery = async function (options = {}) {
  const {
    businessId,
    page = 1,
    limit = 50,
    category,
    subcategory,
    search,
    filter, // inventory, inStock, lowStock, outOfStock, expiringStock, bestSeller
    sort = { createdAt: -1 },
  } = options;

  const pageNum = Math.max(parseInt(page) || 1, 1);
  const limitNum = Math.min(Math.max(parseInt(limit) || 50, 1), 100);
  const skip = (pageNum - 1) * limitNum;

  // Build query
  const query = { businessId: new mongoose.Types.ObjectId(businessId) };

  // Category filter
  if (category && category !== "All" && !isAllCategory(category)) {
    query.category = category.toLowerCase();
  }
  if (subcategory) {
    query.subcategory = subcategory.toLowerCase();
  }

  // Search (use text index if available, fallback to regex)
  if (search && String(search).trim()) {
    const searchTerm = String(search).trim();
    
    // Try text search first
    query.$text = { $search: searchTerm };
  }

  // Filter conditions
  if (filter && filter !== "inventory") {
    switch (filter) {
      case "inStock":
        query.$or = [
          { hasVariants: false, quantity: { $gt: 10 } },
          { hasVariants: true, "variants.quantity": { $gt: 10 } }
        ];
        break;
      
      case "lowStock":
        query.$or = [
          { hasVariants: false, quantity: { $gt: 0, $lte: 10 } },
          { hasVariants: true, "variants.quantity": { $gt: 0, $lte: 10 } }
        ];
        break;
      
      case "outOfStock":
        query.$or = [
          { hasVariants: false, quantity: { $lte: 0 } },
          { hasVariants: true, "variants.quantity": { $lte: 0 } },
          { inStock: false }
        ];
        break;
      
      case "expiringStock":
        const now = new Date();
        const ninetyDaysLater = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);
        query.$or = [
          { "details.pharmacy.expiryDate": { $gte: now, $lte: ninetyDaysLater } },
          { "details.grocery.expiryDate": { $gte: now, $lte: ninetyDaysLater } },
        ];
        break;
      
      case "bestSeller":
        query.productTags = "best_seller";
        break;
    }
  }

  // PERFORMANCE: Use projection to exclude heavy fields
  const projection = {
    __v: 0,
    searchKeys: 0,
    metaDescription: 0,
    metaImage: 0,
  };

  // Execute with lean() for better performance
  const findQuery = this.find(query, projection)
    .sort(sort)
    .skip(skip)
    .limit(limitNum)
    .lean();

  // If text search, add score sorting
  if (query.$text) {
    findQuery.select({ score: { $meta: 'textScore' } });
    findQuery.sort({ score: { $meta: 'textScore' }, ...sort });
  }

  // PERFORMANCE: Parallel execution
  const [items, totalItems] = await Promise.all([
    findQuery,
    this.countDocuments(query),
  ]);

  const totalPages = Math.ceil(totalItems / limitNum);

  return {
    items,
    page: pageNum,
    limit: limitNum,
    totalItems,
    totalPages,
    hasMore: pageNum < totalPages,
  };
};

// Helper to check if category is "all"
function isAllCategory(val) {
  if (!val) return false;
  const s = String(val).trim().toLowerCase();
  return s === 'all' || s === '*' || s === 'all_categories';
}

// ============================================
// EXPORT
// ============================================
const Menu = mongoose.models.Menu || mongoose.model("Menu", menuItemSchema);
module.exports = Menu;
module.exports.CategoryCache = CategoryCache;
module.exports.ESSENTIAL_FIELDS = ESSENTIAL_FIELDS;
module.exports.CARD_FIELDS = CARD_FIELDS;