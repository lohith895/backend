const mongoose = require("mongoose");
const Cart = require("../models/cartModel");
const Business = require("../models/businessModel");
const User = require("../models/userModel");

const ObjectId = mongoose.Types.ObjectId;

/* -------------------------- Helpers -------------------------- */
const normalizeRestaurantId = (id) => {
  if (!id) return null;
  if (typeof id === "string") {
    if (id === "[object Object]" || id.trim() === "") return null;
    return id;
  }
  if (typeof id === "object") {
    if (id._id) return String(id._id);
    // If it's a Mongoose ObjectId or similar
    if (id.toString && typeof id.toString === 'function') {
      const s = id.toString();
      return s === "[object Object]" ? null : s;
    }
  }
  return String(id);
};

const getUserIdFromReq = async (req) => {
  if (req.user?.id) return req.user.id;
  if (req.user?.email) {
    const user = await User.findOne({ email: req.user.email }).select("_id");
    return user?._id;
  }
  return null;
};

const US_COUNTRIES = [
  "usa",
  "us",
  "u.s.",
  "u.s.a",
  "america",
  "american",
  "united states",
  "united states of america",
];

const normalizeCountry = (rawCountry) => {
  const normalized = String(rawCountry || "india").trim().toLowerCase();
  return US_COUNTRIES.includes(normalized) ? "USA" : "India";
};

const toNum = (v, d = 0) =>
  v === undefined || v === null || v === "" ? d : Number(v);

const isOfferLine = (it) =>
  it?.pricingType === "bulk-price" ||
  it?.pricingType === "buy-x-get-y-free" ||
  !!it?.offerId;

/* -------------------------- Variant Helpers -------------------------- */
//  Keep values as-is (do NOT lowercase values)
const normalizeAttrs = (attrs) => {
  if (!attrs || typeof attrs !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(attrs)) {
    const key = String(k).trim().toLowerCase();
    if (!key) continue;
    out[key] = v == null ? "" : String(v).trim();
  }
  return out;
};

// Used for merge comparison when variantId is absent
const buildVariantKey = (hasVariants, variantId, variantAttributes, quantityLabel) => {
  if (!hasVariants) return ""; // non-variant item

  if (variantId) return `vid:${String(variantId)}`;

  const attrs = normalizeAttrs(variantAttributes);
  delete attrs.image; // ignore image
  const keys = Object.keys(attrs).sort();
  const sig = keys.map((k) => `${k}=${attrs[k]}`).join("|");

  return sig ? `sig:${sig}` : `ql:${String(quantityLabel || "")}`;
};

const isPharmacyLine = (it) =>
  it?.sellUnit === "PCS" || it?.sellUnit === "STRP";

const lineTotal = (it) => {
  // Pharmacy: totalPrice already line-total
  if (isPharmacyLine(it)) return toNum(it.totalPrice, 0);

  // Offer: totalPrice already line-total
  if (isOfferLine(it)) return toNum(it.totalPrice, 0);

  // Normal: unit × qty (here totalPrice acts as unit price for cart)
  return toNum(it.totalPrice, 0) * toNum(it.quantity, 1);
};

const computeTotals = (cartDoc) => {
  const items = cartDoc?.items || [];
  const total = items.reduce((sum, it) => sum + lineTotal(it), 0);
  const quantity = items.reduce((sum, it) => sum + toNum(it.quantity, 0), 0);
  return { total, quantity };
};

/* -------------------------- Normalize Incoming Item -------------------------- */
const normalizeIncomingItem = (i) => {
  const hasVariants = !!i.hasVariants;
  const variantId = i.variantId || null;
  const variantAttributes = i.variantAttributes ? normalizeAttrs(i.variantAttributes) : null;

  // MPORTANT FIX:
  // Do NOT infer sellUnit from unit, because cloth items also use unit="PCS".
  // sellUnit should ONLY come from pharmacy flow.
  const sellUnit = i.sellUnit || undefined;

  const out = {
    itemId: i.itemId,
    name: i.name,

    photos: Array.isArray(i.photos)
      ? i.photos.filter((p) => typeof p === "string")
      : [],

    foodType: i.foodType,
    unit: i.unit,
    unitValue: toNum(i.unitValue || i.quantityValue || i.looseQuantity, 1),
    loose: !!i.loose || !!i.looseQuantity || !!i.quantityValue,

    quantity: Math.max(1, toNum(i.quantity, 1)),
    totalPrice: toNum(i.totalPrice, 0),

    quantityLabel: i.quantityLabel || (i.loose || i.looseQuantity || i.quantityValue ? `${toNum(i.unitValue || i.quantityValue || i.looseQuantity, 1)} ${i.unit || 'g'}` : ""),

    pricingType: i.pricingType || "regular",
    offerId: i.offerId || undefined,

    selectedPortion: i.selectedPortion || null,
    spiceLevel: i.spiceLevel || null,
    addons: Array.isArray(i.addons) ? i.addons : [],
    restaurantChoices: i.restaurantChoices || null,
    customizations: i.customizations || null,

    // Pharmacy fields only if provided
    sellUnit,
    tabletsSold: toNum(i.tabletsSold, undefined),
    stripsUsed: toNum(i.stripsUsed, undefined),
    unitsPerStrip: toNum(i.unitsPerStrip, undefined),

    lineIsFixedPrice: isOfferLine(i),

    packSize: toNum(i.packSize, undefined),
    discountedPrice: toNum(i.discountedPrice, undefined),
    buyQuantity: toNum(i.buyQuantity, undefined),
    freeQuantity: toNum(i.freeQuantity, undefined),
    deliveredUnits: toNum(i.deliveredUnits, undefined),
    chargedUnits: toNum(i.chargedUnits, undefined),

    unitPrice:
      i.unitPrice !== undefined
        ? toNum(i.unitPrice)
        : isPharmacyLine({ sellUnit })
          ? toNum(i.totalPrice) / Math.max(toNum(i.tabletsSold, 1), 1)
          : toNum(i.totalPrice),

    //  variant support
    hasVariants,
    variantId,
    variantAttributes,
    variantKey: buildVariantKey(hasVariants, variantId, variantAttributes, i.quantityLabel),

    // ✅ Flash Sale fields
    flashSaleId: i.flashSaleId || null,
    flashSalePrice: i.flashSalePrice != null ? toNum(i.flashSalePrice) : null,
    isFlashSale: !!i.flashSaleId,
  };

  // Strong validation: variant products must include variantId or attributes
  if (
    hasVariants &&
    !out.variantId &&
    (!out.variantAttributes || Object.keys(out.variantAttributes).length === 0)
  ) {
    throw new Error("Variant item requires variantId or variantAttributes");
  }

  // Offer safety logic
  if (out.pricingType === "buy-x-get-y-free") {
    const buy = toNum(out.buyQuantity, 0);
    const free = toNum(out.freeQuantity, 0);
    out.lineIsFixedPrice = true;
    out.deliveredUnits = buy + free;
    out.chargedUnits = buy;
  } else if (out.pricingType === "bulk-price") {
    out.lineIsFixedPrice = true;
  }

  return out;
};

/* -------------------------- Merge Logic -------------------------- */
const canMerge = (existing, incoming) => {
  if (String(existing.itemId) !== String(incoming.itemId)) return false;

  // Offers merge only if EXACT same offerId + pricingType
  if (isOfferLine(existing) || isOfferLine(incoming)) {
    return (
      existing.pricingType === incoming.pricingType &&
      String(existing.offerId || "") === String(incoming.offerId || "")
    );
  }

  //  Variant-safe merge: must match variantKey
  const exVarKey =
    existing.variantKey ||
    buildVariantKey(existing.hasVariants, existing.variantId, existing.variantAttributes, existing.quantityLabel);
  const inVarKey =
    incoming.variantKey ||
    buildVariantKey(incoming.hasVariants, incoming.variantId, incoming.variantAttributes, incoming.quantityLabel);

  if (existing.hasVariants || incoming.hasVariants) {
    return exVarKey === inVarKey;
  }

  // Non-variant merge by quantityLabel
  // Restaurant-safe comparison
  const samePortion =
    JSON.stringify(existing.selectedPortion || null) ===
    JSON.stringify(incoming.selectedPortion || null);

  const sameSpice =
    String(existing.spiceLevel || "") ===
    String(incoming.spiceLevel || "");

  const sameAddons =
    JSON.stringify(existing.addons || []) ===
    JSON.stringify(incoming.addons || []);

  return (
    (existing.quantityLabel || "") === (incoming.quantityLabel || "") &&
    samePortion &&
    sameSpice &&
    sameAddons
  );

};

const mergeItemsIntoCart = (cart, incomingItems) => {
  for (const raw of incomingItems) {
    const incoming = normalizeIncomingItem(raw);
    const idx = cart.items.findIndex((ex) => canMerge(ex, incoming));

    if (idx >= 0) {
      const ex = cart.items[idx];

      ex.quantity = toNum(ex.quantity, 0) + toNum(incoming.quantity, 0);

      // ✅ Recalculate price for NON-offer, NON-pharmacy
      if (!isOfferLine(ex) && !isPharmacyLine(ex)) {
        ex.totalPrice = toNum(ex.unitPrice, 0) * toNum(ex.quantity, 1);
      }


      // If fixed-price offer lines OR pharmacy lines, add totalPrice (line totals)
      if (isOfferLine(ex) || isPharmacyLine(ex)) {
        ex.totalPrice = toNum(ex.totalPrice, 0) + toNum(incoming.totalPrice, 0);
      }

      if ((!ex.photos || ex.photos.length === 0) && incoming.photos?.length) {
        ex.photos = incoming.photos;
      }
    } else {
      cart.items.push(incoming);
    }
  }
};

/* -------------------------- Add To Cart -------------------------- */
const addToCart = async (req, res) => {
  const { restaurantId, restaurantName, restaurantDisplayName, items = [] } = req.body;

  try {
    const userId = await getUserIdFromReq(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });

    const restId = normalizeRestaurantId(restaurantId);
    if (!restId) return res.status(400).json({ message: "Invalid restaurantId" });

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ message: "items array is required" });
    }

    for (const it of items) {
      if (!it?.itemId) return res.status(400).json({ message: "Each item must include itemId" });
      if (!it?.name) return res.status(400).json({ message: "Each item must include name" });
    }

    const restaurant = await Business.findById(restId).lean();
    if (!restaurant) return res.status(404).json({ message: "Restaurant not found" });

    const safeRestaurantName =
      restaurantName || restaurant.name || restaurant.businessName || "Store";

    const restaurantCountry = normalizeCountry(
      restaurant.address?.country || restaurant.country || "india"
    );
    const restaurantPincode = restaurant.address?.pinCode || null;

    // Create or find carts for each businessId
    const groupedItems = items.reduce((acc, item) => {
      const bId = item.businessId || item.restaurantId || restId;
      if (!acc[bId]) {
        acc[bId] = [];
      }
      acc[bId].push(item);
      return acc;
    }, {});

    const processedCarts = [];

    for (const [bId, bItems] of Object.entries(groupedItems)) {
      const business = await Business.findById(bId).lean();
      if (!business) continue;

      const bName = bItems[0]?.businessName || business.name || business.businessName;
      const bCountry = normalizeCountry(business.address?.country || business.country || "india");
      const bPincode = business.address?.pinCode || null;

      let cart = await Cart.findOne({ userId, restaurantId: bId });

      if (!cart) {
        cart = new Cart({
          userId,
          restaurantId: new mongoose.Types.ObjectId(bId),
          restaurantName: bName,
          restaurantDisplayName: restaurantDisplayName || business.displayName || {},
          restaurantCountry: bCountry,
          restaurantPincode: bPincode,
          serviceType: business.serviceType,
          paymentModesAccepted: business.paymentModesAccepted,
          category: business.category || business.type,
          items: [],
        });
      }

      mergeItemsIntoCart(cart, bItems);

      processedCarts.push(cart);
    }

    // ─── FLASH SALE SERVER RE-VERIFICATION ───────────────────────────
    const FlashSale = require('../models/FlashsaleModel');
    const nowFS = new Date();

    for (const cart of Object.values(processedCarts)) {
      const activeSale = await FlashSale.findOne({
        businessId: new mongoose.Types.ObjectId(cart.restaurantId),
        isPublished: true,
        startDate: { $lte: nowFS },
        endDate: { $gte: nowFS },
      }).lean();

      if (activeSale) {
        const fsMap = new Map(
          (activeSale.products || []).map(p => [String(p.menuItemId), p])
        );
        for (const cartItem of cart.items) {
          const flash = fsMap.get(String(cartItem.itemId));
          if (flash?.isActive && flash.salePrice != null) {
            cartItem.flashSaleId = activeSale._id;
            cartItem.flashSalePrice = flash.salePrice;
            cartItem.isFlashSale = true;
            // Re-price: unitPrice becomes flash price
            cartItem.unitPrice = flash.salePrice;
            cartItem.totalPrice = flash.salePrice * toNum(cartItem.quantity, 1);
          }
        }
      }

      await cart.save();
    }
    // ─── END FLASH SALE VERIFICATION ─────────────────────────────────

    const updatedCarts = await Cart.find({ userId }).lean();

    // Return the updated carts array (frontend expect a single cart, we will just return the full carts state)

    const transformedCarts = updatedCarts.map(cart => ({
      ...cart,
      restaurantId: String(cart.restaurantId),
      items: cart.items.map((i) => ({
        ...i,
        cartItemId: String(i._id),
      })),
      totals: computeTotals(cart),
    }));

    return res.status(201).json(transformedCarts);
  } catch (error) {
    console.error("[cartController][addToCart]", error);
    return res.status(500).json({ message: error.message || "Error adding to cart" });
  }
};

/* -------------------------- Get Cart Items -------------------------- */
const getCartItems = async (req, res) => {
  try {
    const userId = await getUserIdFromReq(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });

    const carts = await Cart.find({ userId }).populate({
      path: "restaurantId",
      model: "Business",
      select: "name displayName serviceType paymentModesAccepted type category address country deliveryCharge",

    });

    const transformedCarts = carts.map((cart) => {
      const cartObj = cart.toObject();
      const restaurant = cartObj.restaurantId || {};

      const country = normalizeCountry(
        restaurant.address?.country || restaurant.country || "india"
      );

      const serviceType = restaurant.serviceType || null;
      const categoryFromRestaurant = restaurant.category || restaurant.type || null;
      const restaurantPincode = restaurant.address?.pinCode || null;

      const restaurantIdStr = restaurant._id
        ? String(restaurant._id)
        : String(cartObj.restaurantId);

      const items = cart.items.map((i) => ({
        ...i.toObject(),
        cartItemId: String(i._id),

        selectedPortion: i.selectedPortion,
        spiceLevel: i.spiceLevel,
        addons: i.addons,
        restaurantChoices: i.restaurantChoices,
        customizations: i.customizations,

        currency: country === "USA" ? "USD" : "INR",
        displayPrice: i.isFlashSale
          ? i.flashSalePrice
          : isPharmacyLine(i) ? i.unitPrice : i.totalPrice,
        unitPrice: i.unitPrice,
        originalPrice: i.isFlashSale ? i.totalPrice : i.totalPrice,
        flashSaleId: i.flashSaleId ?? null,
        flashSalePrice: i.flashSalePrice ?? null,
        isFlashSale: i.isFlashSale ?? false,
      }));


      return {
        ...cartObj,
        restaurantId: restaurantIdStr,
        serviceType,
        paymentModesAccepted: restaurant.paymentModesAccepted,
        category: categoryFromRestaurant,
        restaurantPincode,
        totals: computeTotals(cart),
        restaurantCountry: country,
        restaurantDisplayName: cartObj.restaurantDisplayName || restaurant.displayName || {},
        restaurant: { ...restaurant, country },
        items,
      };
    });

    return res.json(transformedCarts);
  } catch (error) {
    console.error("[cartController][getCartItems]", error);
    return res.status(500).json({ message: "Error fetching cart items" });
  }
};

/* -------------------------- Update Cart -------------------------- */
/**
 * Supports BOTH routes:
 * - PATCH /api/cart/item/:cartItemId   (new)
 * - PATCH /api/cart/:itemId            (old)
 *
 * If you hit the old route with variants, it is NOT safe.
 * Prefer /item/:cartItemId everywhere in FE.
 */
const updateCartQuantity = async (req, res) => {
  const cartItemId = req.params.cartItemId || req.params.itemId;
  const { quantity, totalPrice, unitValue } = req.body;

  try {
    const userId = await getUserIdFromReq(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });

    if (!cartItemId || !mongoose.Types.ObjectId.isValid(cartItemId)) {
      return res.status(400).json({ message: "cartItemId is required" });
    }

    if (quantity !== undefined && Number(quantity) < 1) {
      return res.status(400).json({ message: "Quantity cannot be less than 1" });
    }

    const found = await Cart.findOne(
      { userId, "items._id": cartItemId },
      { "items.$": 1 }
    );

    if (!found || !found.items?.length) {
      return res.status(404).json({ message: "Cart item not found" });
    }

    const current = found.items[0];
    if (isOfferLine(current)) {
      return res.status(400).json({
        message: "Offer items cannot be updated. Remove and re-add the offer pack.",
      });
    }

    const setObj = {};
    if (quantity !== undefined) setObj["items.$.quantity"] = Number(quantity);
    if (totalPrice !== undefined) setObj["items.$.totalPrice"] = Number(totalPrice);
    if (unitValue !== undefined) setObj["items.$.unitValue"] = Number(unitValue);

    const updated = await Cart.findOneAndUpdate(
      { userId, "items._id": cartItemId },
      { $set: setObj },
      { new: true }
    );

    return res.json(updated);
  } catch (error) {
    console.error("[cartController][updateCartQuantity]", error);
    return res.status(500).json({
      message: "Error updating cart quantity",
      error: error.message,
    });
  }
};

/* -------------------------- Delete Cart Item -------------------------- */
const deleteCartItem = async (req, res) => {
  const cartItemId = req.params.cartItemId || req.params.itemId;

  try {
    const userId = await getUserIdFromReq(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });

    if (!cartItemId || !mongoose.Types.ObjectId.isValid(cartItemId)) {
      return res.status(400).json({ message: "cartItemId is required" });
    }

    // ✅ FIXED: Find the cart that CONTAINS this item
    const updated = await Cart.findOneAndUpdate(
      { userId, "items._id": new ObjectId(cartItemId) }, // ✅ Match cart containing the item
      { $pull: { items: { _id: new ObjectId(cartItemId) } } },
      { new: true }
    );

    if (!updated) {
      return res.status(404).json({ message: "Cart item not found" });
    }

    // ✅ OPTIONAL: If cart is now empty, delete it entirely
    if (updated.items.length === 0) {
      await Cart.findByIdAndDelete(updated._id);
      // Return remaining carts
      const remainingCarts = await Cart.find({ userId }).lean();
      return res.json({
        message: "Item removed and empty cart deleted",
        carts: remainingCarts.map(cart => ({
          ...cart,
          restaurantId: String(cart.restaurantId),
          items: cart.items.map((i) => ({
            ...i,
            cartItemId: String(i._id),
          })),
          totals: computeTotals(cart),
        })),
      });
    }

    // Return the updated cart
    return res.json({
      ...updated.toObject(),
      restaurantId: String(updated.restaurantId),
      items: updated.items.map((i) => ({
        ...i.toObject(),
        cartItemId: String(i._id),
      })),
      totals: computeTotals(updated),
    });
  } catch (error) {
    console.error("[cartController][deleteCartItem]", error);
    return res.status(500).json({
      message: "Error deleting cart item",
      error: error.message,
    });
  }
};

/* -------------------------- Clear Cart -------------------------- */
const clearCart = async (req, res) => {
  try {
    const userId = await getUserIdFromReq(req);
    if (!userId) return res.status(401).json({ message: "Unauthorized" });

    await Cart.deleteMany({ userId });
    return res.json({ message: "Cart cleared successfully" });
  } catch (error) {
    console.error("[cartController][clearCart]", error);
    return res.status(500).json({
      message: "Error clearing cart",
      error: error.message,
    });
  }
};

module.exports = {
  addToCart,
  getCartItems,
  updateCartQuantity,
  deleteCartItem,
  clearCart,
};
