const mongoose = require("mongoose");
const { Schema } = mongoose;
const ObjectId = Schema.Types.ObjectId;

/* ---------------------------------------------------
   CART ITEM SCHEMA  ✅ UPDATED
--------------------------------------------------- */
const cartItemSchema = new Schema(
  {
    itemId: { type: ObjectId, ref: "Menu", required: true, index: true },
    name: { type: String, required: true },

    quantity: { type: Number, required: true, default: 1, min: 1 },
    totalPrice: { type: Number, required: true, min: 0 },

    quantityLabel: { type: String },
    unit: { type: String },
    unitValue: { type: Number, default: 1 },
    loose: { type: Boolean, default: false },

    foodType: { type: String },
    photos: { type: [String], default: [] },

    /* ---------- Pharmacy ---------- */
    sellUnit: {
      type: String,
      enum: ["PCS", "STRP"],
    },
    tabletsSold: { type: Number },
    stripsUsed: { type: Number },
    unitsPerStrip: { type: Number },

    /* ---------- Offer persistence ---------- */
    pricingType: {
      type: String,
      enum: ["regular", "bulk-price", "buy-x-get-y-free", "loose"],
      default: "regular",
      index: true,
    },
    offerId: { type: ObjectId, ref: "Offer" },
    lineIsFixedPrice: { type: Boolean, default: false },

    packSize: { type: Number },
    discountedPrice: { type: Number },
    buyQuantity: { type: Number },
    freeQuantity: { type: Number },
    deliveredUnits: { type: Number },
    chargedUnits: { type: Number },
    unitPrice: { type: Number },

    /* ---------- ✅ VARIANTS ---------- */
    hasVariants: { type: Boolean, default: false },
    variantId: { type: ObjectId, required: false },
    variantAttributes: { type: Object, default: null },
    variantKey: { type: String, default: "" },

    /* ---------- ✅ FLASH SALE ---------- */
    flashSaleId: {
      type: ObjectId,
      ref: 'FlashSale',
      default: null,
    },
    flashSalePrice: {
      type: Number,
      default: null,
      min: 0,
    },
    isFlashSale: {
      type: Boolean,
      default: false,
    },

    /* ---------- ✅ RESTAURANT SELECTIONS ---------- */
    selectedPortion: { type: String, default: null },
    spiceLevel: { type: String, default: null },
    addons: { type: Array, default: [] },
    restaurantChoices: { type: Object, default: null },
    customizations: { type: Object, default: null },
  },
  {
    _id: true, // ✅ allow per-line updates/deletes
    timestamps: false,
  }
);

/* ---------------------------------------------------
   CART SCHEMA
--------------------------------------------------- */
const cartSchema = new Schema(
  {
    userId: { type: ObjectId, ref: "User", required: true, index: true },

    restaurantId: {
      type: ObjectId,
      ref: "Business",
      required: true,
      index: true,
    },

    restaurantName: { type: String, required: true },
    restaurantDisplayName: {
      te: { type: String },
      en: { type: String },
    },

    restaurantCountry: { type: String, default: "India" },
    restaurantPincode: { type: String, default: null },

    serviceType: { type: String, default: null },
    paymentModesAccepted: { type: [String], default: [] },
    category: { type: String, default: null },

    items: {
      type: [cartItemSchema],
      required: true,
      default: [],
    },
  },
  { timestamps: true }
);

/* ---------------------------------------------------
   INDEXES
--------------------------------------------------- */

// Unique cart per user per restaurant
cartSchema.index({ userId: 1, restaurantId: 1 }, { unique: true });

// Helpful lookup indexes
cartSchema.index({ userId: 1, "items._id": 1 });
cartSchema.index({ userId: 1, "items.itemId": 1, "items.variantKey": 1 });

module.exports = mongoose.model("Cart", cartSchema);
