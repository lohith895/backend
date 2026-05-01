const Order = require("../models/orderModel");
const User = require("../models/userModel");
const Menu = require("../models/menuModel");
const FlashSale = require("../models/FlashsaleModel");
const CustomerAddress = require("../models/customerAddress");
const Restaurant = require("../models/businessModel");
const CustomerRequest = require("../models/customerRequestModel");
const sendCustomerSMS = require("../utils/sms/sendCustomerSMS");
const sendBusinessSMS = require("../utils/sms/sendBusinessSMS");
const DeliveryPartner = require('../models/deliveryPartnerModel');

const {
  sendOrderConfirmationEmail,
  sendStatusChangeEmail,
  sendOrderNotificationToRestaurant,
  sendStatusChangeToRestaurant,
  sendOrderTrackingEmail,  // ADD THIS
} = require("../utils/emailService");
const {
  sendOrderConfirmationWhatsApp,
  sendOrderStatusUpdateWhatsApp,
} = require("../utils/whatsappService");
const {
  calculateDeliveryCharges,
  calculateGST,
  calculateDistance,
} = require("./settingsController");
const moment = require("moment-timezone");

/* Helpers to mirror FE pricing logic (offers + loose-item conversions) */
const normalizePhotos = (photos) => {
  if (!photos) return [];

  // Already correct
  if (Array.isArray(photos)) {
    return photos.flat().filter((p) => typeof p === "string");
  }

  // Stringified array case: "[[]]" or '["url"]'
  if (typeof photos === "string") {
    try {
      const parsed = JSON.parse(photos);
      if (Array.isArray(parsed)) {
        return parsed.flat().filter((p) => typeof p === "string");
      }
    } catch (e) {
      return [];
    }
  }

  return [];
};

const toNum = (v, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const toLower = (s) => (s || "").toString().trim().toLowerCase();
const normId = (v) => String(v || "").trim();
const variantIdMatches = (variant, variantId) => {
  const wanted = normId(variantId);
  if (!wanted) return false;
  return normId(variant?._id) === wanted || normId(variant?.variantId) === wanted;
};
const findMenuVariant = (menuItem, variantId) =>
  (menuItem?.variants || []).find((v) => variantIdMatches(v, variantId)) || null;

const isOfferCartItem = (it = {}) => {
  const offerType =
    it.pricingType || it.offerType || it?.offer?.type || it?.offerData?.type;
  const hasOfferPrice = it.offerPrice != null || it?.offer?.price != null;
  const hasBulkPack =
    it?.offerData?.discountedPrice != null ||
    it?.offer?.data?.discountedPrice != null;
  return Boolean(
    offerType || hasOfferPrice || hasBulkPack || it.lineIsFixedPrice
  );
};
// price per base unit (₹/kg or ₹/L) × converted qty
const looseLineTotal = (it = {}) => {
  const pricePerBase = toNum(it.totalPrice, 0); // ₹/kg or ₹/L from FE
  const qtyCount = toNum(it.quantity, 1); // number of packs/entries
  const unit = toLower(it.unit); // g/kg/ml/l/liter etc.
  const val = toNum(it.unitValue, NaN); // e.g., 250 or 750

  // weight → kg
  if (unit === "g" || unit === "gram" || unit === "grams") {
    if (!Number.isNaN(val)) return pricePerBase * (val / 1000) * qtyCount;
  }
  if (unit === "kg" || unit === "kilogram" || unit === "kilograms") {
    if (!Number.isNaN(val)) return pricePerBase * val * qtyCount;
  }

  // volume → liters
  if (unit === "ml" || unit === "milliliter" || unit === "milliliters") {
    if (!Number.isNaN(val)) return pricePerBase * (val / 1000) * qtyCount;
  }
  if (unit === "l" || unit === "lt" || unit === "liter" || unit === "liters") {
    if (!Number.isNaN(val)) return pricePerBase * val * qtyCount;
  }

  // fallback: treat like count
  return pricePerBase * qtyCount;
};

// master line total (same as UI)
const lineTotal = (item = {}) => {
  if (isOfferCartItem(item)) {
    const packPrice =
      toNum(item.offerPrice, NaN) ||
      toNum(item?.offer?.price, NaN) ||
      toNum(item.totalPrice, 0);
    return packPrice;
  }
  if (item.loose) return looseLineTotal(item);
  return toNum(item.totalPrice, 0) * toNum(item.quantity, 1);
};

const getLooseFractionalQty = (menuItem) => {
  const top = Number(menuItem?.looseQuantity);
  if (Number.isFinite(top)) return top;
  const topLegacy = Number(menuItem?.looseQty);
  if (Number.isFinite(topLegacy)) return topLegacy;
  const grocery = Number(menuItem?.details?.grocery?.looseQuantity);
  if (Number.isFinite(grocery)) return grocery;
  const groceryLegacy = Number(menuItem?.details?.grocery?.looseQty);
  if (Number.isFinite(groceryLegacy)) return groceryLegacy;
  return 0;
};

const setLooseFractionalQty = (menuItem, value) => {
  const next = Math.max(0, Number(value || 0));
  menuItem.looseQuantity = next;
  if (menuItem?.details?.grocery) {
    menuItem.details.grocery.looseQuantity = next;
  } else if (menuItem?.details) {
    menuItem.details.grocery = { loose: true, looseQuantity: next };
  }
  menuItem.markModified("details");
};

const getTotalStockInBaseUnits = (menuItem, unit) => {
  const qty = Number(menuItem.quantity || 0); // Whole units (kg or L)
  const looseQty = getLooseFractionalQty(menuItem); // Fractional units (g or ml)
  const unitLower = String(unit || "").toLowerCase();

  // For weight-based items (kg/g), return in grams
  if (["kg", "kilogram", "kilograms", "g", "gram", "grams"].includes(unitLower)) {
    return qty * 1000 + looseQty;
  }

  // For volume-based items (l/ml), return in ml
  if (["ltr", "l", "lt", "liter", "liters", "litre", "litres", "ml", "milliliter", "milliliters"].includes(unitLower)) {
    return qty * 1000 + looseQty;
  }

  // For other units, just return quantity
  return qty;
};

const convertToBaseUnits = (item) => {
  const unit = String(item.unit || "").toLowerCase();
  const unitValue =
    item.unitValue != null
      ? Number(item.unitValue)
      : item.quantityValue != null
        ? Number(item.quantityValue)
        : NaN;

  const quantity =
    item.quantity != null ? Number(item.quantity) : NaN;

  if (!Number.isFinite(unitValue) || !Number.isFinite(quantity)) {
    return 0;
  }

  if (item.loose) {
    console.log('\n========== convertToBaseUnits (LOOSE ITEM) ==========');
    console.log('Item:', item.name);
    console.log('  unit:', unit);
    console.log('  unitValue:', unitValue, '(original:', item.unitValue, ')');
    console.log('  quantity:', quantity, '(original:', item.quantity, ')');
  }

  if (!unitValue || !quantity) {
    if (item.loose) {
      console.log('Missing values for loose item');
      console.log('========================================\n');
    }
    return 0;
  }

  let result = 0;
  const isKg = unit === "kg" || unit === "kilogram" || unit === "kilograms";
  const isGram = unit === "g" || unit === "gram" || unit === "grams";
  const isLitre = unit === "l" || unit === "lt" || unit === "ltr" || unit === "liter" || unit === "liters";
  const isMl = unit === "ml" || unit === "milliliter" || unit === "milliliters";

  if (isGram) {
    result = unitValue * quantity;
    if (item.loose) console.log(` GRAMS: ${unitValue}g x ${quantity} = ${result}g`);
  } else if (isKg) {
    // Mixed payload guard: unit="kg" with unitValue 250/500/750 means grams.
    if (unitValue > 10) {
      result = unitValue * quantity;
      if (item.loose) console.log(` KG(normalized as g): ${unitValue}g x ${quantity} = ${result}g`);
    } else {
      result = (unitValue * 1000) * quantity;
      if (item.loose) console.log(` KG: ${unitValue}kg x 1000 x ${quantity} = ${result}g`);
    }
  } else if (isMl) {
    result = unitValue * quantity;
    if (item.loose) console.log(` ML: ${unitValue}ml x ${quantity} = ${result}ml`);
  } else if (isLitre) {
    // Mixed payload guard: unit="l" with unitValue 250/500/750 means ml.
    if (unitValue > 10) {
      result = unitValue * quantity;
      if (item.loose) console.log(` L(normalized as ml): ${unitValue}ml x ${quantity} = ${result}ml`);
    } else {
      result = (unitValue * 1000) * quantity;
      if (item.loose) console.log(` L: ${unitValue}L x 1000 x ${quantity} = ${result}ml`);
    }
  }

  if (item.loose) {
    console.log('RESULT:', result);
    console.log('========================================\n');
  }

  return result;
};
const deductLooseStock = async (menuItem, orderItem) => {
  console.log('\n========== deductLooseStock ==========');
  console.log('Menu Item:', menuItem.name);
  console.log('  Current stock: quantity =', menuItem.quantity, ', looseQuantity =', getLooseFractionalQty(menuItem));
  console.log('Order Item:', orderItem.name);
  console.log('  unit:', orderItem.unit);
  console.log('  unitValue:', orderItem.unitValue);
  console.log('  quantityValue:', orderItem.quantityValue);
  console.log('  quantity:', orderItem.quantity);

  const unit = String(orderItem.unit || "").toLowerCase();

  // Get current stock in base units
  const currentStockInBaseUnits = getTotalStockInBaseUnits(menuItem, unit);
  console.log('Current stock in base units:', currentStockInBaseUnits);

  // Calculate amount to deduct in base units
  const deductAmountInBaseUnits = convertToBaseUnits(orderItem);
  console.log('Amount to deduct in base units:', deductAmountInBaseUnits);

  if (deductAmountInBaseUnits <= 0) {
    console.log(`⚠️ No stock to deduct for ${menuItem.name}`);
    console.log('========================================\n');
    return;
  }

  // Calculate remaining stock
  const remainingInBaseUnits = Math.max(0, currentStockInBaseUnits - deductAmountInBaseUnits);
  console.log('Remaining in base units:', remainingInBaseUnits);

  // Split back into whole units and fractional units
  const { quantity: newQty, looseQuantity: newLooseQty } = splitBaseUnits(remainingInBaseUnits);
  console.log('New stock: quantity =', newQty, ', looseQuantity =', newLooseQty);

  // Update menu item
  menuItem.quantity = newQty;
  setLooseFractionalQty(menuItem, newLooseQty);
  menuItem.inStock = (newQty > 0 || newLooseQty > 0);

  const unitLabel = unit.includes('g') || unit.includes('kg') ? 'kg' : 'L';
  console.log(` Stock updated: ${(currentStockInBaseUnits / 1000).toFixed(3)}${unitLabel} → ${(remainingInBaseUnits / 1000).toFixed(3)}${unitLabel}`);
  console.log('========================================\n');

  await menuItem.save({ validateBeforeSave: false });

};

const splitBaseUnits = (totalInBaseUnits) => {
  return {
    quantity: Math.floor(totalInBaseUnits / 1000),
    looseQuantity: totalInBaseUnits % 1000
  };
};



/**
 * Deduct inventory for an order document (idempotent if your Order schema includes `inventoryDeducted` boolean).
 * You can call this from Payments webhook/verify after online payment succeeds.
 */
async function deductInventoryForOrder(orderDoc) {
  if (!orderDoc?._id) return;

  // Idempotency: if already deducted, skip
  if (orderDoc.inventoryDeducted) {
    console.log(`[deductInventoryForOrder] Order ${orderDoc._id} inventory already deducted`);
    return;
  }

  console.log(`[deductInventoryForOrder] Processing order ${orderDoc._id} with ${orderDoc.items?.length || 0} items`);

  for (const it of orderDoc.items || []) {
    const menuItem = await Menu.findById(it.itemId);
    if (!menuItem) {
      console.log(`[deductInventoryForOrder] Menu item ${it.itemId} not found for ${it.name}`);
      continue;
    }

    //  HANDLE LOOSE ITEMS SEPARATELY
    if (it.loose) {
      console.log(`[deductInventoryForOrder] Processing loose item: ${it.name}`);
      await deductLooseStock(menuItem, it);
      continue;
    }

    //  ORIGINAL LOGIC FOR NON-LOOSE ITEMS
    const deductQty =
      it.deductQty != null
        ? Math.max(0, Number(it.deductQty || 0))
        : it.pricingType === "buy-x-get-y-free"
          ? Math.max(0, Number(it.buyQuantity || 0) + Number(it.freeQuantity || 0))
          : ["PCS", "STRP"].includes(String(it.sellUnit || "").toUpperCase())
            ? Math.max(0, Number(it.stripsUsed ?? it.quantity ?? 0))
            : Math.max(0, Number(it.quantity || 0));

    if (deductQty <= 0) {
      console.log(`[deductInventoryForOrder] No deductQty for ${it.name}`);
      continue;
    }

    console.log(`[deductInventoryForOrder] Deducting ${deductQty} for ${it.name}`);

    // Variant
    if (it.hasVariants && it.variantId) {
      const v = findMenuVariant(menuItem, it.variantId);
      if (!v) {
        console.log(`[deductInventoryForOrder] Variant ${it.variantId} not found for ${it.name}`);
        continue;
      }

      v.quantity = Math.max(0, Number(v.quantity || 0) - deductQty);
      v.inStock = v.quantity > 0;

      const sumQty = (menuItem.variants || []).reduce(
        (acc, vv) => acc + Number(vv.quantity || 0),
        0
      );
      const anyInStock = (menuItem.variants || []).some(
        (vv) => vv.inStock !== false && Number(vv.quantity || 0) > 0
      );
      menuItem.quantity = sumQty;
      menuItem.inStock = anyInStock;

      await menuItem.save({ validateBeforeSave: false }); // ← add this option

      continue;
    }

    // Non-variant atomic decrement
    await Menu.updateOne(
      { _id: it.itemId, quantity: { $gte: deductQty } },
      { $inc: { quantity: -deductQty } }
    );
  }

  orderDoc.inventoryDeducted = true;
  orderDoc.inventoryDeductedAt = new Date();
  await orderDoc.save();

  console.log(`[deductInventoryForOrder] Completed inventory deduction for order ${orderDoc._id}`);
}

exports.deductInventoryForOrder = deductInventoryForOrder;


exports.placeOrder = async (req, res) => {
  try {
    const {
      items,
      paymentMethod,
      orderType,
      addressId,
      customerAddressData,
      restaurantId,
      restaurantName,
      paymentStatus,
      pickupPhoneNumber,
      selectedAddressPhone,
      customerName: providedCustomerName,
      finalSubtotal,
      discountAmount,
      deliveryCharge: clientDeliveryCharge,
      salesTax,
      taxLabel,

      // ─── PROMO CODE FIELDS ───
      promoCodeId,
      promoCode,
      promoDiscountAmt,
      // ─────────────────────────
      batchId,
      batchMeta,
    } = req.body;

    const userId = req.user.id;

    if (!items || items.length === 0) {
      return res.status(400).json({ error: "Order must contain at least one item." });
    }

    // ------------------------- Stock Validation -------------------------
    const validated = [];

    for (const line of items) {
      const menuItem = await Menu.findById(line.itemId);

      if (!menuItem) {
        return res.status(404).json({ error: `Item ${line.name || line.itemId} not found` });
      }

      //  LOOSE ITEM STOCK VALIDATION
      if (line.loose) {
        let unit = String(line.unit || "").toLowerCase();
        const unitValue = Number(line.unitValue || 0);
        const quantity = Number(line.quantity || 0);

        if (unitValue == null || quantity == null) {
          return res.status(400).json({
            error: `Invalid loose quantity for ${line.name}`
          });
        }

        if (line.loose && typeof line.quantityLabel === "string") {
          const label = line.quantityLabel.toLowerCase();

          // Normalize quantity (number of packs)
          line.quantity = Math.max(
            Number(line.quantity || 1),
            Number(line.deductQty || 1)
          );

          // Handle "1 kg", "1.0 kg", "2 kg"
          if (label.includes("kg")) {
            const kg = parseFloat(label);
            if (!isNaN(kg)) {
              line.unit = "g";
              line.unitValue = Math.round(kg * 1000); //  kg → g
            }
          }

          // Handle "250 g", "500 g"
          else if (label.includes("g")) {
            const grams = parseInt(label);
            if (!isNaN(grams)) {
              line.unit = "g";
              line.unitValue = grams;
            }
          }
        }
        unit = String(line.unit || menuItem.unit || unit).toLowerCase();
        const requiredInBaseUnits = convertToBaseUnits(line);
        const availableInBaseUnits = getTotalStockInBaseUnits(menuItem, unit);

        if (availableInBaseUnits < requiredInBaseUnits) {
          const availableDisplay = unit.includes('g') || unit.includes('kg')
            ? `${(availableInBaseUnits / 1000).toFixed(3)} kg`
            : `${(availableInBaseUnits / 1000).toFixed(3)} L`;

          return res.status(400).json({
            error: `Only ${availableDisplay} available for ${line.name}`,
          });
        }

        validated.push({ menuItem, line, kind: "loose" });
        continue;
      }

      //  VARIANT STOCK CHECK
      if (line.hasVariants && line.variantId) {
        const variant = findMenuVariant(menuItem, line.variantId);

        if (!variant) {
          return res.status(400).json({
            error: `Selected variant not found for ${line.name}`,
          });
        }

        const vQty = toNum(variant.quantity, 0);
        const vInStock = variant.inStock !== false;
        const deductQty = Math.max(0, Number(line.deductQty || line.quantity || 0));

        if (!vInStock || vQty <= 0) {
          return res.status(400).json({ error: `${line.name} (variant) is out of stock` });
        }

        if (vQty < deductQty) {
          return res.status(400).json({
            error: `Only ${vQty} available for ${line.name} (selected variant)`,
          });
        }

        validated.push({ menuItem, line, deductQty, kind: "variant" });
        continue;
      }

      //  PHARMACY STOCK CHECK
      const sellUnit = String(line.sellUnit || "").toUpperCase();
      const isPharmacy = ["PCS", "STRP"].includes(sellUnit) ||
        String(menuItem?.category || "").toLowerCase().includes("medicine");

      if (isPharmacy) {
        const deductQty = Math.max(0, Number(line.stripsUsed ?? line.deductQty ?? line.quantity ?? 0));

        if (sellUnit === "STRP") {
          const stripsAvailable = toNum(menuItem.quantity, 0);
          if (stripsAvailable < deductQty) {
            return res.status(400).json({
              error: `Only ${stripsAvailable} strips available for ${line.name}`,
            });
          }
          validated.push({ menuItem, line, deductQty, kind: "pharmacy_strp" });
        } else if (sellUnit === "PCS") {
          const unitsPerStrip = Math.max(1, toNum(menuItem.unitsPerStrip, 1));
          const totalTabletsAvailable =
            toNum(menuItem.quantity, 0) * unitsPerStrip + toNum(menuItem.looseQty, 0);

          const stripsAvailable = toNum(menuItem.quantity, 0);
          if (stripsAvailable < deductQty) {
            return res.status(400).json({
              error: `Only ${stripsAvailable} strip(s) available for ${line.name}`,
            });
          }

          const tabletsSold = toNum(line.tabletsSold, 0);
          if (tabletsSold > 0 && tabletsSold > totalTabletsAvailable) {
            return res.status(400).json({
              error: `Only ${totalTabletsAvailable} tablets available for ${line.name}`,
            });
          }

          validated.push({ menuItem, line, deductQty, kind: "pharmacy_pcs" });
        } else {
          const deductQty = Math.max(0, Number(line.deductQty || line.quantity || 0));
          if (toNum(menuItem.quantity, 0) < deductQty) {
            return res.status(400).json({
              error: `Only ${menuItem.quantity} quantity available for ${line.name}`,
            });
          }
          validated.push({ menuItem, line, deductQty, kind: "pharmacy_unknown" });
        }
      } else {
        //  NORMAL ITEM STOCK CHECK
        if (menuItem.inStock === false) {
          return res.status(400).json({ error: `${line.name} is out of stock` });
        }
        const deductQty = Math.max(0, Number(line.deductQty || line.quantity || 0));
        if (toNum(menuItem.quantity, 0) < deductQty) {
          return res.status(400).json({
            error: `Only ${menuItem.quantity} quantity available for ${line.name}`,
          });
        }
        validated.push({ menuItem, line, deductQty, kind: "normal" });
      }
    }

    // ─── PROMO CODE VALIDATION ──────────────────────────────────────
    let appliedPromo = null;
    let promoDiscount = 0;
    let promoIsFreeDelivery = false;

    // ------------------------- Flash Sale Price Resolution -------------------------
    // Re-resolve flash sale pricing on server so order uses canonical sale price.
    const flashSaleCacheById = new Map();
    const flashSaleCacheByBusiness = new Map();
    const now = new Date();

    const resolveFlashSaleProduct = async (line) => {
      const wantsFlashSale = Boolean(line?.isFlashSale || line?.flashSaleId || line?.flashSalePrice != null);
      if (!wantsFlashSale) return null;

      const isPharmacyLine = ["PCS", "STRP"].includes(String(line?.sellUnit || "").toUpperCase());
      if (line?.loose || isPharmacyLine || isOfferCartItem(line)) return null;

      let sale = null;
      const requestedSaleId = line?.flashSaleId ? String(line.flashSaleId) : null;

      if (requestedSaleId) {
        if (!flashSaleCacheById.has(requestedSaleId)) {
          const saleDoc = await FlashSale.findOne({
            _id: requestedSaleId,
            businessId: restaurantId,
            isPublished: true,
            startDate: { $lte: now },
            endDate: { $gte: now },
          }).lean();
          flashSaleCacheById.set(requestedSaleId, saleDoc || null);
        }
        sale = flashSaleCacheById.get(requestedSaleId);
      }

      if (!sale) {
        const businessKey = String(restaurantId);
        if (!flashSaleCacheByBusiness.has(businessKey)) {
          const saleDoc = await FlashSale.findOne({
            businessId: restaurantId,
            isPublished: true,
            startDate: { $lte: now },
            endDate: { $gte: now },
            "products.menuItemId": line.itemId,
          }).lean();
          flashSaleCacheByBusiness.set(businessKey, saleDoc || null);
        }
        sale = flashSaleCacheByBusiness.get(businessKey);
      }

      if (!sale) return null;

      const saleProduct = (sale.products || []).find((p) => {
        const sameMenuItem = String(p.menuItemId) === String(line.itemId);
        const isActive = p.isActive !== false;
        const variantMatches = !p.variantId || String(p.variantId) === String(line.variantId || "");
        return sameMenuItem && isActive && variantMatches;
      });

      if (!saleProduct || saleProduct.salePrice == null) return null;

      return {
        saleId: sale._id,
        salePrice: Number(saleProduct.salePrice),
      };
    };

    for (const { line, kind } of validated) {
      if (!["normal", "variant"].includes(kind)) continue;

      const resolved = await resolveFlashSaleProduct(line);
      if (!resolved) {
        line.isFlashSale = false;
        line.flashSaleId = null;
        line.flashSalePrice = null;
        continue;
      }

      line.isFlashSale = true;
      line.flashSaleId = resolved.saleId;
      line.flashSalePrice = resolved.salePrice;
      line.totalPrice = resolved.salePrice;
      line.unitPrice = resolved.salePrice;
    }


    if (promoCodeId || promoCode) {
      const PromoCode = require('../models/PromocodeModel');

      const promo = promoCodeId
        ? await PromoCode.findById(promoCodeId).select('+usageLog')
        : await PromoCode.findByCode(promoCode, restaurantId).select('+usageLog');

      if (!promo) {
        return res.status(400).json({ error: 'Invalid or expired promo code' });
      }

      // Count prior orders to validate first-order / new-customer rules
      const orderCount = await Order.countDocuments({ user: userId });
      const { eligible, errors } = promo.checkEligibility(userId, orderCount);
      if (!eligible) {
        return res.status(422).json({ error: errors.join(', ') });
      }

      // Compute discount server-side (don't blindly trust client amount)
      const baseSubtotal = items.reduce((s, it) => s + lineTotal(it), 0);
      const baseDelivery = orderType === 'delivery' ? toNum(clientDeliveryCharge, 0) : 0;
      const result = promo.computeDiscount(baseSubtotal, baseDelivery);

      promoDiscount = result.discountAmount;
      promoIsFreeDelivery = result.isFreeDelivery;
      appliedPromo = promo;
    }
    // ─── END PROMO CODE VALIDATION ───────────────────────────────────

    // ------------------------- Stock Deduction -------------------------
    for (const row of validated) {
      const { menuItem, line, deductQty, kind } = row;

      if (kind === "loose") {
        await deductLooseStock(menuItem, line);
        continue;
      }
      if (kind === "variant") {
        const v = findMenuVariant(menuItem, line.variantId);

        if (!v) {
          return res.status(400).json({ error: `Variant missing while updating for ${line.name}` });
        }

        //  ATOMIC UPDATE — prevents race conditions
        const updateResult = await Menu.findByIdAndUpdate(
          menuItem._id,
          {
            $inc: {
              "variants.$[elem].quantity": -deductQty
            }
          },
          {
            arrayFilters: [{ "elem._id": v._id }],
            new: false,
            runValidators: false
          }
        );
        if (!updateResult) {
          console.error(`[placeOrder] Atomic variant update failed for ${line.name}`);
          return res.status(400).json({
            error: `Failed to deduct stock for ${line.name}`
          });
        }

        // Recalculate parent quantity (fetch fresh)
        const freshMenuItem = await Menu.findById(menuItem._id);
        if (freshMenuItem) {
          const sumQty = (freshMenuItem.variants || []).reduce(
            (s, vv) => s + toNum(vv.quantity, 0),
            0
          );
          const anyInStock = (freshMenuItem.variants || []).some(
            (vv) => (vv.inStock !== false) && toNum(vv.quantity, 0) > 0
          );

          freshMenuItem.quantity = sumQty;
          freshMenuItem.inStock = anyInStock;
          await freshMenuItem.save();

          console.log(`[placeOrder] Parent quantity updated: ${sumQty}, inStock: ${anyInStock}`);
        }
        continue;
      }

      // if (kind === "variant") {
      //   const v = (menuItem.variants || []).find(
      //     (x) => String(x._id) === String(line.variantId)
      //   );
      //   if (!v) {
      //     return res.status(400).json({ error: `Variant missing while updating for ${line.name}` });
      //   }

      //   v.quantity = Math.max(0, toNum(v.quantity, 0) - deductQty);
      //   v.inStock = v.quantity > 0;

      //   const sumQty = (menuItem.variants || []).reduce((s, vv) => s + toNum(vv.quantity, 0), 0);
      //   const anyInStock = (menuItem.variants || []).some((vv) => (vv.inStock !== false) && toNum(vv.quantity, 0) > 0);

      //   menuItem.quantity = sumQty;
      //   menuItem.inStock = anyInStock;

      //   await menuItem.save();
      //   continue;
      // }

      if (kind === "normal" || kind === "pharmacy_unknown") {
        menuItem.quantity = Math.max(0, toNum(menuItem.quantity, 0) - deductQty);
        menuItem.inStock = menuItem.quantity > 0;
        await menuItem.save({ validateBeforeSave: false }); // ← add this option

        continue;
      }

      if (kind === "pharmacy_strp") {
        menuItem.quantity = Math.max(0, toNum(menuItem.quantity, 0) - deductQty);
        menuItem.inStock = menuItem.quantity > 0 || toNum(menuItem.looseQty, 0) > 0;
        await menuItem.save({ validateBeforeSave: false }); // ← add this option

        continue;
      }

      if (kind === "pharmacy_pcs") {
        menuItem.quantity = Math.max(0, toNum(menuItem.quantity, 0) - deductQty);

        const tabletsSold = toNum(line.tabletsSold, 0);
        if (tabletsSold > 0) {
          const unitsPerStrip = Math.max(1, toNum(menuItem.unitsPerStrip, 1));
          const totalTabletsAvailable =
            (toNum(menuItem.quantity, 0) + deductQty) * unitsPerStrip + toNum(menuItem.looseQty, 0);

          const remainingTablets = Math.max(0, totalTabletsAvailable - tabletsSold);
          menuItem.quantity = Math.floor(remainingTablets / unitsPerStrip);
          menuItem.looseQty = remainingTablets % unitsPerStrip;
        }

        menuItem.inStock = menuItem.quantity > 0 || toNum(menuItem.looseQty, 0) > 0;
        await menuItem.save({ validateBeforeSave: false }); // ← add this option

        continue;
      }
    }

    // ------------------------- Address Handling -------------------------
    let customerAddressId;
    let customerName;
    let customerPhone;
    const fallbackAddressPhone =
      String(
        customerAddressData?.phone ||
        selectedAddressPhone ||
        req.user?.phone ||
        pickupPhoneNumber ||
        ""
      ).trim();
    const customerAddressLocation =
      customerAddressData?.latitude != null && customerAddressData?.longitude != null
        ? {
            type: "Point",
            coordinates: [
              Number(customerAddressData.longitude),
              Number(customerAddressData.latitude),
            ],
          }
        : undefined;

    if (orderType === "delivery") {
      if (!addressId && !customerAddressData) {
        return res.status(400).json({ error: "Delivery address is required for delivery orders" });
      }
      if (customerAddressData && !fallbackAddressPhone) {
        return res.status(400).json({ error: "Phone number is required for current location delivery orders" });
      }

      if (addressId) {
        const address = await CustomerAddress.findById(addressId);
        if (!address) return res.status(404).json({ error: "Address not found" });
        customerAddressId = addressId;
        customerName = address.fullName;
        customerPhone = address.phone;
      } else if (customerAddressData) {
        const existingAddresses = await CustomerAddress.find({ userId });
        const isFirstAddress = existingAddresses.length === 0;

        const newAddress = new CustomerAddress({
          userId,
          fullName: customerAddressData.fullName,
          street: customerAddressData.street,
          city: customerAddressData.city,
          state: customerAddressData.state,
          pincode: customerAddressData.pincode,
          country: customerAddressData.country,
          phone: fallbackAddressPhone,
          isDefault: isFirstAddress,
          ...(customerAddressLocation ? { location: customerAddressLocation } : {}),
        });
        await newAddress.save();
        customerAddressId = newAddress._id;
        customerName = newAddress.fullName;
        customerPhone = newAddress.phone;
      }
    } else if (orderType === "pickup") {
      if (addressId) {
        const address = await CustomerAddress.findById(addressId);
        if (address) {
          customerAddressId = addressId;
          customerName = address.fullName;
          customerPhone = address.phone;
        }
      } else if (customerAddressData) {
        const newAddress = new CustomerAddress({
          userId,
          fullName: customerAddressData.fullName,
          street: customerAddressData.street,
          city: customerAddressData.city,
          state: customerAddressData.state,
          pincode: customerAddressData.pincode,
          country: customerAddressData.country,
          phone: fallbackAddressPhone,
          isDefault: false,
          ...(customerAddressLocation ? { location: customerAddressLocation } : {}),
        });
        await newAddress.save();
        customerAddressId = newAddress._id;
        customerName = newAddress.fullName;
        customerPhone = newAddress.phone;
      } else {
        customerName = providedCustomerName || "Customer";
        customerPhone = pickupPhoneNumber ? parseInt(pickupPhoneNumber) || 0 : 0;
      }
    } else {
      return res.status(400).json({ error: "Invalid order type. Must be either 'delivery' or 'pickup'" });
    }

    // ------------------------- Restaurant Validation -------------------------
    const restaurant = await Restaurant.findById(restaurantId);
    if (!restaurant) {
      return res.status(404).json({ error: "Restaurant not found" });
    }

    // ------------------------- Subtotal Calculation -------------------------
    const subtotalAmount =
      finalSubtotal != null
        ? toNum(finalSubtotal, 0)
        : items.reduce((sum, it) => sum + toNum(it.totalPrice, 0), 0);

    // ------------------------- Delivery & Surcharge -------------------------
    let deliveryCharge = 0;
    let address = null;

    if (orderType === "delivery") {
      deliveryCharge = toNum(clientDeliveryCharge, 0);
    }

    const isOnline =
      paymentMethod === "PICKUP_ONLINE" || paymentMethod === "DELIVERY_ONLINE";

    const subtotalBeforeSurcharge = subtotalAmount + deliveryCharge;

    const surchargePaise = isOnline ? Math.round(subtotalBeforeSurcharge * 100 * 0.02) : 0;
    const surcharge = surchargePaise / 100;

    const gstOnSurchargePaise = isOnline ? Math.round(surchargePaise * 0.18) : 0;
    const gstOnSurcharge = gstOnSurchargePaise / 100;

    const effectiveDelivery = promoIsFreeDelivery ? 0 : deliveryCharge;
    const promoAdjSubtotal = subtotalAmount - (promoIsFreeDelivery ? 0 : promoDiscount);
    const finalTotalAmount = promoAdjSubtotal + effectiveDelivery + surcharge + gstOnSurcharge;

    const round2 = (n) => Math.round(n * 100) / 100;

    // Currency
    let rawCountry = restaurant?.address?.country || restaurant?.country || "India";
    rawCountry = rawCountry.toString().trim().toLowerCase();
    const USA_NAMES = ["usa", "us", "u.s.", "u.s.a", "america", "american", "united states", "united states of america"];
    const resolvedCurrency = USA_NAMES.includes(rawCountry) ? "USD" : "INR";

    const policyMap = {};
    for (const { menuItem, line } of validated) {
      const key = String(line.itemId);
      if (!policyMap[key] && menuItem?.returnPolicy) {
        policyMap[key] = {
          isReturnable: menuItem.returnPolicy.isReturnable ?? false,
          returnWindowDays: menuItem.returnPolicy.returnWindowDays ?? 0,
          returnCondition: menuItem.returnPolicy.returnCondition ?? "",
        };
      }
    }

    // ------------------------- Save Order -------------------------
    const newOrder = new Order({
      user: userId,
      items: items.map((it) => {
        const calculatedLineTotal = lineTotal(it);

        return {
          itemId: it.itemId,
          name: it.name,
          quantity: it.loose
            ? Number(it.quantity || it.meta?.quantity || 1)
            : Number(it.quantity || 1),

          deductQty: it.deductQty,
          totalPrice: it.totalPrice,
          photos: normalizePhotos(it.photos),
          foodType: it.foodType || "veg",
          currency: resolvedCurrency,

          hasVariants: !!it.hasVariants,
          variantId: it.variantId || null,
          variantAttributes: it.variantAttributes || null,

          pricingType: it.pricingType || "regular",
          offerId: it.offerId || null,
          isFlashSale: !!(it.isFlashSale && it.flashSaleId),
          flashSaleId: it.flashSaleId || null,
          flashSalePrice:
            it.flashSalePrice != null && Number.isFinite(Number(it.flashSalePrice))
              ? Number(it.flashSalePrice)
              : null,


          sellUnit: it.sellUnit,
          tabletsSold: it.tabletsSold,
          stripsUsed: it.stripsUsed,
          unitsPerStrip: it.unitsPerStrip,

          loose: it.loose || false,
          unit: it.unit || null,
          unitValue: it.unitValue ?? null,
          quantityValue: it.quantityValue ?? null,

          quantityLabel: it.quantityLabel || null,

          meta: {
            loose: it.loose || false,
            unit: it.unit || null,
            unitValue: it.unitValue ?? null,
            quantityValue: it.quantityValue ?? null,
            quantityLabel: it.quantityLabel || null,
          },

          lineTotal: calculatedLineTotal,
          unitPrice: it.totalPrice,
          returnPolicy: policyMap[String(it.itemId)] || {
            isReturnable: false,
            returnWindowDays: 0,
            returnCondition: "",
          },
        };
      }),
      currency: resolvedCurrency,

      subtotalAmount: round2(subtotalAmount),
      deliveryCharge: round2(deliveryCharge),
      paymentGatewaySurcharge: round2(surcharge),
      paymentGatewaySurchargePercent: 2,
      gstOnPaymentSurcharge: round2(gstOnSurcharge),
      gstOnPaymentSurchargePercent: 18,
      totalAmount: round2(finalTotalAmount),

      paymentMethod: paymentMethod || "COD",
      paymentStatus: paymentStatus || "PENDING",
      status: "ORDER_PLACED",

      restaurantId,
      restaurantName: restaurant.name,
      restaurantDisplayName: restaurant.displayName || {},
      orderType,
      customerAddress: customerAddressId,

      customerName,
      customerPhone,

      // deliveryLocation:
      //   orderType === "delivery"
      //     ? {
      //         latitude: address?.location?.coordinates?.[1],
      //         longitude: address?.location?.coordinates?.[0],
      //       }
      //     : undefined,

      salesTax: toNum(salesTax, 0),
      taxLabel: taxLabel || "",

      // ─── PROMO CODE FIELDS ───
      promoCodeId: appliedPromo?._id || null,
      promoCode: appliedPromo?.couponCode || null,
      promoDiscount: promoDiscount,
      promoDescription: appliedPromo
        ? `${appliedPromo.couponCode} — ${appliedPromo.discountType} — ₹${promoDiscount} saved`
        : null,
    });

    newOrder.inventoryDeducted = true;
    newOrder.inventoryDeductedAt = new Date();

    const rCoords = restaurant.location?.coordinates;
    if (Array.isArray(rCoords) && rCoords.length === 2 && rCoords[0] !== 0 && rCoords[1] !== 0) {
      newOrder.restaurantLocation = {
        type: 'Point',
        coordinates: [rCoords[0], rCoords[1]],
        name: restaurant.name,
        address: restaurant.address || null
      };
    } else {
      newOrder.restaurantLocation = undefined; // omit entirely — no valid coords
    }

    // Set customer delivery location for delivery orders
    if (
      orderType === "delivery" &&
      customerAddressLocation?.coordinates?.length === 2 &&
      customerAddressLocation.coordinates[0] !== 0 &&
      customerAddressLocation.coordinates[1] !== 0
    ) {
      newOrder.deliveryLocation = {
        type: "Point",
        coordinates: [
          customerAddressLocation.coordinates[0],
          customerAddressLocation.coordinates[1],
        ],
        address: [
          customerAddressData?.street,
          customerAddressData?.city,
          customerAddressData?.state,
          customerAddressData?.pincode,
        ].filter(Boolean).join(", "),
      };
    } else if (orderType === "delivery" && customerAddressId) {
      try {
        const deliveryAddr = await CustomerAddress.findById(customerAddressId);
        const dCoords = deliveryAddr?.location?.coordinates;
        if (Array.isArray(dCoords) && dCoords.length === 2 && dCoords[0] !== 0 && dCoords[1] !== 0) {
          newOrder.deliveryLocation = {
            type: 'Point',
            coordinates: [dCoords[0], dCoords[1]],
            address: [
              deliveryAddr.street,
              deliveryAddr.city,
              deliveryAddr.state,
              deliveryAddr.pincode
            ].filter(Boolean).join(', ')
          };
        } else {
          newOrder.deliveryLocation = undefined; // omit — no valid coords
        }
      } catch (locErr) {
        console.log('[placeOrder] Could not set delivery location:', locErr.message);
        newOrder.deliveryLocation = undefined;
      }
    }
    // Initialize empty tracking history
    newOrder.deliveryTrackingHistory = [];

    // ═══════════════════════════════════════════════════════════════════════
    // END OF LOCATION CODE
    // ═══════════════════════════════════════════════════════════════════════

    newOrder.inventoryDeducted = true;
    newOrder.inventoryDeductedAt = new Date();
    await newOrder.save();

    // ─── RECORD PROMO USAGE (atomic, race-safe) ────────────────────
    if (appliedPromo) {
      try {
        const PromoCode = require('../models/PromocodeModel');
        const updated = await PromoCode.findOneAndUpdate(
          {
            _id: appliedPromo._id,
            $or: [
              { totalUsageLimit: null },
              { $expr: { $lt: ['$usedCount', '$totalUsageLimit'] } },
            ],
          },
          {
            $inc: { usedCount: 1 },
            $push: {
              usageLog: {
                userId,
                orderId: newOrder._id,
                discountApplied: promoDiscount,
                usedAt: new Date(),
              },
            },
          },
          { new: true }
        );
        if (!updated) {
          console.warn('[placeOrder] Promo code limit hit concurrently');
        }
      } catch (promoErr) {
        console.error('[placeOrder] promo usage recording failed:', promoErr);
      }
    }
    // ─── END PROMO USAGE ────────────────────────────────────────────
    // ─── RECORD FLASH SALE ANALYTICS ───────────────────────────────
    try {
      const fsMap = new Map();

      // Group items by flashSaleId to only count totalOrdersFromSale once per sale
      for (const it of newOrder.items) {
        if (it.isFlashSale && it.flashSaleId) {
          const fsIdStr = String(it.flashSaleId);
          if (!fsMap.has(fsIdStr)) fsMap.set(fsIdStr, { items: [], revenue: 0 });
          fsMap.get(fsIdStr).items.push(it);
          fsMap.get(fsIdStr).revenue += it.lineTotal || 0;
        }
      }

      for (const [fsIdStr, data] of fsMap.entries()) {
        const sale = await FlashSale.findById(fsIdStr);
        if (sale) {
          for (const it of data.items) {
            sale.recordSale(it.itemId, it.deductQty || it.quantity || 1, it.lineTotal || 0);
          }
          await sale.save();
        }
      }
    } catch (e) {
      console.error('[placeOrder] Failed to update flash sale stats:', e);
    }
    // ─── END RECORD FLASH SALE ─────────────────────────────────────

    try {
      // await sendCustomerSMS(newOrder, "ORDER_PLACED");
      if (restaurant) {
        await sendBusinessSMS(newOrder, restaurant, "ORDER_PLACED");
      }
    } catch (smsError) {
      console.error("[placeOrder] SMS notification error:", smsError);
    }

    return res.status(201).json({ success: true, data: newOrder, message: "Order placed successfully" });
  } catch (error) {
    console.error("[orderController.js][placeOrder]", error);
    return res.status(500).json({ error: "Failed to place order" });
  }
};


exports.orderHistory = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const pageSize = parseInt(req.query.pageSize) || 10;
    const skip = (page - 1) * pageSize;

    const {
      dateFilter = "ALL",
      fromDate,
      toDate,
      paymentMethod,
      orderType,
    } = req.query;

    const filter = {
      restaurantId: req.restaurant._id,
      status: {
        $in: [
          "ORDER_DELIVERED",
          "ORDER_CANCELLED",
          "ORDER_PICKED_UP",
          "INSTORE_ORDER",
          "CANCELLED",
        ],
      },
    };

    if (orderType === "delivery") {
      filter.orderType = "delivery";
    }

    if (orderType === "pickup") {
      filter.orderType = "pickup";
      filter.status = { $ne: "INSTORE_ORDER" };
    }

    if (orderType === "instore") {
      filter.status = "INSTORE_ORDER";
    }

    if (paymentMethod === "CASH") {
      filter.paymentMethod = {
        $in: ["PICKUP_COD", "DELIVERY_COD"],
      };
    }

    if (paymentMethod === "ONLINE") {
      filter.paymentMethod = {
        $in: ["PICKUP_ONLINE", "DELIVERY_ONLINE"],
      };
    }

    const now = new Date();

    if (dateFilter === "TODAY") {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      filter.createdAt = { $gte: start };
    }

    if (dateFilter === "WEEK") {
      const start = new Date();
      start.setDate(start.getDate() - 7);
      filter.createdAt = { $gte: start };
    }

    if (dateFilter === "MONTH") {
      const start = new Date(now.getFullYear(), now.getMonth(), 1);
      filter.createdAt = { $gte: start };
    }

    if (dateFilter === "CUSTOM" && fromDate && toDate) {
      const start = new Date(fromDate);
      start.setHours(0, 0, 0, 0);

      const end = new Date(toDate);
      end.setHours(23, 59, 59, 999);

      filter.createdAt = { $gte: start, $lte: end };
    }

    const summaryAgg = await Order.aggregate([
      { $match: filter },
      {
        $group: {
          _id: null,
          total: { $sum: "$totalAmount" },
          cash: {
            $sum: {
              $cond: [
                { $in: ["$paymentMethod", ["PICKUP_COD", "DELIVERY_COD"]] },
                "$totalAmount",
                0
              ]
            }
          },
          online: {
            $sum: {
              $cond: [
                { $in: ["$paymentMethod", ["PICKUP_ONLINE", "DELIVERY_ONLINE"]] },
                "$totalAmount",
                0
              ]
            }
          }
        }
      }
    ]);

    const summary = summaryAgg[0] || {
      total: 0,
      cash: 0,
      online: 0
    };

    const totalOrders = await Order.countDocuments(filter);

    const orders = await Order.find(filter)
      .populate("customerAddress")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(pageSize);

    res.status(200).json({
      orders,
      pagination: {
        total: totalOrders,
        page,
        pageSize,
        totalPages: Math.ceil(totalOrders / pageSize),
      },
      summary,
    });
  } catch (error) {
    console.error("[orderController.js][orderHistory]", error);
    res.status(500).json({ error: "Failed to fetch order history" });
  }
};

exports.orderSummaryByType = async (req, res) => {
  try {
    const filter = {
      restaurantId: req.restaurant._id,
      status: { $in: ["ORDER_DELIVERED", "ORDER_PICKED_UP"] }
    };

    const orders = await Order.find(filter);

    const summary = {
      PICKUP: {
        orders: 0,
        cash: 0,
        online: 0,
        total: 0
      },
      DELIVERY: {
        orders: 0,
        cash: 0,
        online: 0,
        total: 0
      }
    };

    orders.forEach(order => {
      const { orderType, paymentMethod, totalAmount } = order;

      if (!summary[orderType]) return;

      summary[orderType].orders += 1;

      /* -------- PAYMENT SPLIT -------- */
      if (
        paymentMethod === "PICKUP_COD" ||
        paymentMethod === "DELIVERY_COD"
      ) {
        summary[orderType].cash += totalAmount;
      }

      if (
        paymentMethod === "PICKUP_ONLINE" ||
        paymentMethod === "DELIVERY_ONLINE"
      ) {
        summary[orderType].online += totalAmount;
      }

      summary[orderType].total += totalAmount;
    });

    res.status(200).json(summary);
  } catch (err) {
    console.error("[orderSummaryByType]", err);
    res.status(500).json({ message: "Failed to fetch summary" });
  }
};


exports.orderHistoryByUser = async (req, res) => {
  try {
    // Show all orders including child orders (linked orders from BO/PO)
    const orders = await Order.find({
      user: req.user.id
    })
      .populate("customerAddress")
      .populate("deliveryPartnerId", "name mobileNumber email")
      .populate("parentOrderId", "_id status fulfilmentMode fulfilmentLeg")  // Populate parent for child orders
      .populate("childOrderIds", "_id status fulfilmentMode fulfilmentLeg") // Populate children for parent orders
      .sort({ createdAt: -1 });

    res.status(200).json({ success: true, data: orders });
  } catch (error) {
    console.error("[orderController.js][orderHistoryByUser]", error);
    console.trace("[orderController.js][orderHistoryByUser] Stack trace:");
    res
      .status(500)
      .json({ error: "Failed to fetch order history", message: error.message });
  }
};

exports.updateOrderStatus = async (req, res) => {
  try {
    const { orderId } = req.params;
    const {
      status,
      paymentStatus,
      selectedProducts,
      response,
      estimatedDeliveryTime,
    } = req.body;

    if (!orderId) {
      return res.status(400).json({ error: "Order ID is required" });
    }

    if (!status) {
      return res.status(400).json({ error: "Status is required" });
    }

    const order = await Order.findById(orderId)
      .populate({
        path: "restaurantId",
        select: "name displayName"
      });

    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    const previousStatus = order.status;

    // Prepare update object
    const updateData = { status: status };

    // Add payment status if provided
    if (paymentStatus) {
      updateData.paymentStatus = paymentStatus;
    }

    // Add selected products to order items if provided
    if (
      selectedProducts &&
      Array.isArray(selectedProducts) &&
      selectedProducts.length > 0
    ) {
      updateData.items = selectedProducts;

      // Calculate total amount from selected products using the same logic as placeOrder
      const calculatedSubtotal = selectedProducts.reduce((sum, item) => {
        const itemTotal = lineTotal(item);
        return sum + itemTotal;
      }, 0);

      // Calculate delivery charges if order type is delivery
      let deliveryCharge = 0;
      if (order.orderType === "delivery") {
        // Use existing delivery charge calculation logic
        let distance = 0;
        if (order.customerAddress) {
          const address = await CustomerAddress.findById(order.customerAddress);
          if (address && address.location && order.restaurantId) {
            const restaurant = await Restaurant.findById(order.restaurantId);
            if (restaurant && restaurant.location) {
              distance = calculateDistance(
                address.location,
                restaurant.location
              );
            }
          }
        }

        // Approx weight: 0.5 kg per unit
        const totalWeight = selectedProducts.reduce(
          (weight, item) => weight + toNum(item.quantity, 0) * 0.5,
          0
        );

        const deliveryResult = await calculateDeliveryCharges(
          calculatedSubtotal,
          distance,
          totalWeight
        );
        deliveryCharge = deliveryResult.deliveryCharge;
      }

      // Calculate GST
      const restaurant = await Restaurant.findById(order.restaurantId);
      const category = restaurant?.category || "restaurant";
      const gstResult = await calculateGST(calculatedSubtotal, category);
      let gstAmount = toNum(gstResult.gstAmount, 0);
      const gstPercentage = toNum(gstResult.gstPercentage, 0);

      // Check if prices include tax
      const priceIncludesTax =
        restaurant?.priceIncludesTax === undefined
          ? true
          : !!restaurant.priceIncludesTax;

      // Calculate 2% Payment Gateway Surcharge (for online payments)
      const isOnline = order.paymentMethod === "PICKUP_ONLINE" || order.paymentMethod === "DELIVERY_ONLINE";
      const subtotalBeforeSurcharge = calculatedSubtotal + deliveryCharge;
      const surchargePaise = isOnline ? Math.round(subtotalBeforeSurcharge * 100 * 0.02) : 0;
      const surcharge = surchargePaise / 100; // Convert back to rupees
      const gstOnSurchargePaise = isOnline ? Math.round(surchargePaise * 0.18) : 0;
      const gstOnSurcharge = gstOnSurchargePaise / 100; // Convert back to rupees

      let finalTotalAmount;
      if (priceIncludesTax) {
        // Subtotal already includes GST; do not add again
        gstAmount = Math.abs(gstAmount);
        finalTotalAmount = calculatedSubtotal + deliveryCharge + surcharge + gstOnSurcharge;
      } else {
        // Prices are exclusive; add GST
        gstAmount = Math.max(0, gstAmount);
        finalTotalAmount = calculatedSubtotal + deliveryCharge + gstAmount + surcharge + gstOnSurcharge;
      }

      // Round to 2 decimal places
      const round2 = (n) => Math.round(n * 100) / 100;

      // Update order with calculated amounts
      updateData.subtotalAmount = round2(calculatedSubtotal);
      updateData.deliveryCharge = round2(deliveryCharge);
      updateData.paymentGatewaySurcharge = round2(surcharge);
      updateData.paymentGatewaySurchargePercent = 2;
      updateData.gstOnPaymentSurcharge = round2(gstOnSurcharge);
      updateData.gstOnPaymentSurchargePercent = 18;
      updateData.gstAmount = round2(gstAmount);
      updateData.gstPercentage = gstPercentage;
      updateData.totalAmount = round2(finalTotalAmount);
    }

    // Add response and estimated delivery time to request if provided
    // (previously it only saved to CustomerRequest which delivery partner never reads)
    if (estimatedDeliveryTime) {
      updateData.estimatedDeliveryTime = estimatedDeliveryTime;
    }
 
    // Add response and estimated delivery time to request if provided
    if (response || estimatedDeliveryTime) {
      const requestUpdate = {};
      if (response) requestUpdate.response = response;
      if (estimatedDeliveryTime)
        requestUpdate.estimatedDeliveryTime = estimatedDeliveryTime;
 
      // Update the customer request with response
      if (order.requestId) {
        await CustomerRequest.findByIdAndUpdate(order.requestId, requestUpdate);
      }


      // Create a chat message for the response if response text is provided
      if (response && order.requestId) {
        try {
          const CustomerRequest = require("../models/customerRequestModel");
          const {
            uploadBase64ImageToS3,
            getS3ObjectUrl,
          } = require("../utils/awsS3");

          // Handle response images if any
          let responseImageUrls = [];
          if (req.files && req.files.length > 0) {
            for (const file of req.files) {
              try {
                const base64Data = `data:${file.mimetype
                  };base64,${file.buffer.toString("base64")}`;
                const s3Key = await uploadBase64ImageToS3(base64Data);
                const s3Url = getS3ObjectUrl(s3Key);
                responseImageUrls.push(s3Url);
              } catch (uploadError) {
                console.error(
                  "Error uploading response image to S3:",
                  uploadError
                );
              }
            }
          }

          if (!req.user || !req.user.id) {
            console.error(
              "[updateOrderStatus] No authenticated user found for chat message"
            );
            // Continue without creating chat message
          } else {
            const responseMessage = new CustomerRequest({
              orderId: orderId,
              senderId: req.user.id, // Business owner who is responding
              receiverId: order.user, // Customer who will receive the response
              text: response.trim(),
              images: responseImageUrls,
              status: "sent",
            });

            await responseMessage.save();

            // Emit real-time notification to customer
            const io = req.app.get("io");
            if (io) {
              io.emit("newCustomerRequest", {
                requestId: responseMessage._id,
                senderId: req.user.id,
                receiverId: order.user,
                message: response.trim(),
                images: responseImageUrls,
                createdAt: responseMessage.createdAt,
              });
            }
          }
        } catch (chatError) {
          console.error("Error creating chat message for response:", chatError);
          // Don't fail the entire request if chat message creation fails
        }
      }
    }

    // Use findByIdAndUpdate to avoid validation issues with items array
    const updatedOrder = await Order.findByIdAndUpdate(orderId, updateData, {
      new: true,
      runValidators: false,
    });

    if (!updatedOrder) {
      return res.status(404).json({ error: "Order not found after update" });
    }
    try {
      await sendCustomerSMS(updatedOrder, status);

      // Also notify business for completion/cancellation
      if (["ORDER_DELIVERED", "ORDER_PICKED_UP", "CANCELLED"].includes(status)) {
        const restaurant = await Restaurant.findById(updatedOrder.restaurantId);
        if (restaurant) {
          await sendBusinessSMS(updatedOrder, restaurant, status);
        }
      }
    } catch (smsError) {
      console.error("[updateOrderStatus] SMS notification error:", smsError);
      // Don't fail the request if SMS fails
    }

    try {
      const user = await User.findById(order.user);
      let orderForEmail = order.toObject();
      orderForEmail.previousStatus = previousStatus;
      orderForEmail.newStatus = status;
      orderForEmail.orderType = order.orderType;
      if (order.orderType === "delivery" && order.customerAddress) {
        const address = await CustomerAddress.findById(order.customerAddress);
        if (address) {
          orderForEmail.customerAddress = address.toObject();
        }
      }
      if (user && user.email) {
        sendStatusChangeEmail(user.email, orderForEmail).catch((err) =>
          console.error("Error sending status change email:", err)
        );
      }
      const restaurant = await Restaurant.findById(order.restaurantId);
      if (restaurant && restaurant.contact && restaurant.contact.email) {
        sendStatusChangeToRestaurant(
          restaurant.contact.email,
          orderForEmail
        ).catch((err) =>
          console.error("Error sending status change email to restaurant:", err)
        );
      }
    } catch (emailError) {
      console.error("Error sending status change email:", emailError);
    }

    // WhatsApp Notifications for status change
    try {
      const user = await User.findById(order.user);
      let orderForWhatsApp = order.toObject();
      orderForWhatsApp.previousStatus = previousStatus;
      orderForWhatsApp.newStatus = status;
      orderForWhatsApp.orderType = order.orderType;

      // Send WhatsApp notification to customer
      if (order.customerPhone) {
        sendOrderStatusUpdateWhatsApp(
          orderForWhatsApp,
          order.customerPhone,
          previousStatus,
          status
        ).catch((err) =>
          console.error(
            "[orderController.js][updateOrderStatus-whatsapp-customer]",
            err
          )
        );
      }

      // Send WhatsApp notification to restaurant owner if they have WhatsApp number
      const restaurant = await Restaurant.findById(order.restaurantId);
      if (restaurant && restaurant.contact && restaurant.contact.phone) {
        sendOrderStatusUpdateWhatsApp(
          orderForWhatsApp,
          restaurant.contact.phone,
          previousStatus,
          status
        ).catch((err) =>
          console.error(
            "[orderController.js][updateOrderStatus-whatsapp-restaurant]",
            err
          )
        );
      }
    } catch (whatsappError) {
      console.error(
        "[orderController.js][updateOrderStatus-whatsapp]",
        whatsappError
      );
    }

    // Send socket notification to customer
    const io = req.app.get("io");
if (io && updatedOrder) {
  io.emit("orderStatusUpdate", updatedOrder);

  // Notify delivery partners when order becomes delivery-eligible
  if (
    ["ACCEPTED", "ORDER_DELIVERY_READY", "ORDER_DELIVERY_OWNER_READY", "ORDER_PICKUP_READY"].includes(status)
  ) {
    io.emit("deliveryReadyOrder", updatedOrder);
  }

  // Send order acceptance notification to customer
  if (status === "ACCEPTED" && updatedOrder.user) {
    io.emit("orderAccepted", {
      orderId: updatedOrder._id,
      customerId: updatedOrder.user,
      restaurantName: updatedOrder.restaurantName || "Restaurant",
      message: `Your order #${String(updatedOrder._id).slice(-6)} has been accepted by ${updatedOrder.restaurantName || "Restaurant"}`,
      createdAt: new Date().toISOString(),
    });
  }
}

    res.status(200).json({
      message: "Order status updated successfully",
      order: updatedOrder,
    });
  } catch (error) {
    console.error("[orderController.js][updateOrderStatus] Error details:", {
      message: error.message,
      stack: error.stack,
      orderId: req.params.orderId,
      requestBody: req.body,
    });
    console.trace("[orderController.js][updateOrderStatus] Stack trace:");
    res.status(500).json({
      error: "Failed to update order status",
      message: error.message,
      details: process.env.NODE_ENV === "development" ? error.stack : undefined,
    });
  }
};

// Accept order with products and images
exports.acceptOrderWithProducts = async (req, res) => {
  try {
    const { orderId } = req.params;
    const {
      status,
      selectedProducts,
      response,
      estimatedDeliveryTime,
      receiverId,
      totalAmount,
    } = req.body;
    const images = req.files || [];

    if (!status) {
      return res.status(400).json({ error: "Status is required" });
    }

    const order = await Order.findById(orderId);
    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    const previousStatus = order.status;

    // Prepare update object
    const updateData = { status: status };

    // Add selected products to order items if provided
    if (
      selectedProducts &&
      Array.isArray(selectedProducts) &&
      selectedProducts.length > 0
    ) {
      updateData.items = selectedProducts;

      // Calculate total amount from selected products using the same logic as placeOrder
      const calculatedSubtotal = selectedProducts.reduce((sum, item) => {
        const itemTotal = lineTotal(item);
        return sum + itemTotal;
      }, 0);

      // Calculate delivery charges if order type is delivery
      let deliveryCharge = 0;
      if (order.orderType === "delivery") {
        // Use existing delivery charge calculation logic
        let distance = 0;
        if (order.customerAddress) {
          const address = await CustomerAddress.findById(order.customerAddress);
          if (address && address.location && order.restaurantId) {
            const restaurant = await Restaurant.findById(order.restaurantId);
            if (restaurant && restaurant.location) {
              distance = calculateDistance(
                address.location,
                restaurant.location
              );
            }
          }
        }

        // Approx weight: 0.5 kg per unit
        const totalWeight = selectedProducts.reduce(
          (weight, item) => weight + toNum(item.quantity, 0) * 0.5,
          0
        );

        const deliveryResult = await calculateDeliveryCharges(
          calculatedSubtotal,
          distance,
          totalWeight
        );
        deliveryCharge = deliveryResult.deliveryCharge;
      }

      // Calculate GST
      const restaurant = await Restaurant.findById(order.restaurantId);
      const category = restaurant?.category || "restaurant";
      const gstResult = await calculateGST(calculatedSubtotal, category);
      let gstAmount = toNum(gstResult.gstAmount, 0);
      const gstPercentage = toNum(gstResult.gstPercentage, 0);

      // Check if prices include tax
      const priceIncludesTax =
        restaurant?.priceIncludesTax === undefined
          ? true
          : !!restaurant.priceIncludesTax;

      // Calculate 2% Payment Gateway Surcharge (for online payments)
      const isOnline = order.paymentMethod === "PICKUP_ONLINE" || order.paymentMethod === "DELIVERY_ONLINE";
      const subtotalBeforeSurcharge = calculatedSubtotal + deliveryCharge;
      const surchargePaise = isOnline ? Math.round(subtotalBeforeSurcharge * 100 * 0.02) : 0;
      const surcharge = surchargePaise / 100; // Convert back to rupees
      const gstOnSurchargePaise = isOnline ? Math.round(surchargePaise * 0.18) : 0;
      const gstOnSurcharge = gstOnSurchargePaise / 100; // Convert back to rupees

      let finalTotalAmount;
      if (priceIncludesTax) {
        // Subtotal already includes GST; do not add again
        gstAmount = Math.abs(gstAmount);
        finalTotalAmount = calculatedSubtotal + deliveryCharge + surcharge + gstOnSurcharge;
      } else {
        // Prices are exclusive; add GST
        gstAmount = Math.max(0, gstAmount);
        finalTotalAmount = calculatedSubtotal + deliveryCharge + gstAmount + surcharge + gstOnSurcharge;
      }

      // Round to 2 decimal places
      const round2 = (n) => Math.round(n * 100) / 100;

      // Update order with calculated amounts
      updateData.subtotalAmount = round2(calculatedSubtotal);
      updateData.deliveryCharge = round2(deliveryCharge);
      updateData.paymentGatewaySurcharge = round2(surcharge);
      updateData.paymentGatewaySurchargePercent = 2;
      updateData.gstOnPaymentSurcharge = round2(gstOnSurcharge);
      updateData.gstOnPaymentSurchargePercent = 18;
      updateData.gstAmount = round2(gstAmount);
      updateData.gstPercentage = gstPercentage;
      updateData.totalAmount = round2(finalTotalAmount);
    } else if (totalAmount) {
      // Fallback: use the totalAmount sent from frontend if no selectedProducts
      updateData.totalAmount = totalAmount;
    }

    // Update the order
    const updatedOrder = await Order.findByIdAndUpdate(orderId, updateData, {
      new: true,
      runValidators: false,
    });

    try {
      await sendCustomerSMS(updatedOrder, status);
    } catch (smsError) {
      console.error("[acceptOrderWithProducts] SMS notification error:", smsError);
    }

    // Update customer request with response and images
    if (order.requestId) {
      const requestUpdate = {};
      if (response) requestUpdate.response = response;
      if (estimatedDeliveryTime)
        requestUpdate.estimatedDeliveryTime = estimatedDeliveryTime;

      // Handle images if any
      if (images && images.length > 0) {
        const imageUrls = images.map((file) => {
          // You might want to upload these to cloud storage here
          // For now, we'll just store the buffer or filename
          return file.filename || file.originalname;
        });
        requestUpdate.responseImages = imageUrls;
      }

      await CustomerRequest.findByIdAndUpdate(order.requestId, requestUpdate);

      // Create a response message if there's text or images
      if (response || (images && images.length > 0)) {
        const responseMessage = {
          orderId: orderId,
          senderId: req.user.id,
          receiverId: receiverId || order.user,
          text: response || "",
          images: images.map((file) => file.filename || file.originalname),
          status: "sent",
          createdAt: new Date(),
        };

        // Save the response message
        const newMessage = new CustomerRequest(responseMessage);
        await newMessage.save();
      }
    }

    // Send email notifications
    try {
      const user = await User.findById(order.user);
      let orderForEmail = order.toObject();
      orderForEmail.previousStatus = previousStatus;
      orderForEmail.newStatus = status;
      orderForEmail.orderType = order.orderType;
      if (order.orderType === "delivery" && order.customerAddress) {
        const address = await CustomerAddress.findById(order.customerAddress);
        if (address) {
          orderForEmail.customerAddress = address.toObject();
        }
      }
      if (user && user.email) {
        sendStatusChangeEmail(user.email, orderForEmail).catch((err) =>
          console.error("Error sending status change email:", err)
        );
      }
      const restaurant = await Restaurant.findById(order.restaurantId);
      if (restaurant && restaurant.contact && restaurant.contact.email) {
        sendStatusChangeToRestaurant(
          restaurant.contact.email,
          orderForEmail
        ).catch((err) =>
          console.error("Error sending status change email to restaurant:", err)
        );
      }
    } catch (emailError) {
      console.error("Error sending emails:", emailError);
    }

    // Send socket notification to customer
    const io = req.app.get("io");
if (io && updatedOrder) {
  io.emit("orderStatusUpdate", updatedOrder);

  // Notify delivery partners when business marks order as delivery-ready or parcel-ready
  if (["ACCEPTED", "ORDER_DELIVERY_READY", "ORDER_DELIVERY_OWNER_READY", "ORDER_PICKUP_READY", "ON_THE_WAY"].includes(status)) {
    io.emit("deliveryReadyOrder", updatedOrder);
  }

  // Send order acceptance notification to customer
  if (status === "ACCEPTED" && updatedOrder.user) {
        io.emit("orderAccepted", {
          orderId: updatedOrder._id,
          customerId: updatedOrder.user,
          restaurantName: updatedOrder.restaurantName || "Restaurant",
          message: `Your order #${String(updatedOrder._id).slice(
            -6
          )} has been accepted by ${updatedOrder.restaurantName || "Restaurant"
            }`,
          createdAt: new Date().toISOString(),
        });
      }
    }

    res.status(200).json({
      success: true,
      message: "Order accepted successfully with products",
      order: updatedOrder,
    });
  } catch (error) {
    console.error("[orderController.js][acceptOrderWithProducts]", error);
    res.status(500).json({ error: "Failed to accept order with products" });
  }
};

// ==================== HELPER: Auto-register customer if email doesn't exist ====================
const getOrCreateCustomer = async (customerEmail, customerName, customerPhone) => {
  try {
    if (!customerEmail) {
      return null; // No email provided, can't create/find customer
    }

    const formattedEmail = customerEmail.toLowerCase().trim();

    // Check if customer already exists
    const existingCustomer = await User.findOne({ email: formattedEmail });

    if (existingCustomer) {
      return existingCustomer._id; // Return existing customer ID
    }

    // Customer doesn't exist, create a new one
    // Format phone with +91 prefix
    const formattedPhone = customerPhone
      ? `+91${String(customerPhone).replace(/\D/g, "").slice(-10)}`
      : null;

    const newCustomer = new User({
      username: customerName || formattedEmail.split('@')[0], // Use name or email prefix as username
      email: formattedEmail,
      phone: formattedPhone,
      role: 'user',
      isEmailVerified: false, // Set to false since this is auto-registration
      isPhoneVerified: false
    });

    await newCustomer.save();
    console.log(`[getOrCreateCustomer] Created new customer: ${newCustomer._id} for email: ${formattedEmail}`);

    return newCustomer._id;
  } catch (error) {
    console.error('[getOrCreateCustomer] Error:', error);
    return null; // Return null on error, order creation will continue with business user ID
  }
};

exports.instoreOrder = async (req, res) => {
  try {
    // ── BO / PO routing shim ──
    const { fulfilmentMode = 'normal' } = req.body;
    if (fulfilmentMode === 'back-order') return exports.instoreBackOrder(req, res);
    if (fulfilmentMode === 'partial-order') return exports.instorePartialOrder(req, res);
    const {
      items,
      totalAmount,
      subtotalAmount,
      paymentMethod,
      customerName,
      customerPhone,
      customerEmail,
      orderType = "self-pickup",
      deliveryAddress,
      deliveryCharge = 0,
      initialStatus,
      isDeliveryOrder,
      isInstoreOrder,
      customerType,

      // ─── PROMO CODE FIELDS ───
      promoCodeId,
      promoCode,
      promoDiscountAmt,
      // ─────────────────────────
    } = req.body;

    const restaurantId = req.restaurant._id;
    const restaurantName = req.restaurant.name;

    if (!items?.length) {
      return res.status(400).json({ error: "Order must contain items" });
    }

    // =========================
    // DETERMINE IF DELIVERY
    // =========================
    const isDelivery = orderType === "delivery" || isDeliveryOrder === true;

    // =========================
    // PAYMENT MAP
    // =========================
    const mapPaymentMethod = (method, isDeliveryFlag) => {
      const m = String(method || "").toUpperCase();

      if (m === "COD" || m === "CASH") {
        return isDeliveryFlag ? "DELIVERY_COD" : "PICKUP_COD";
      }

      if (["ONLINE", "UPI", "CARD"].includes(m)) {
        return isDeliveryFlag ? "DELIVERY_ONLINE" : "PICKUP_ONLINE";
      }

      return isDeliveryFlag ? "DELIVERY_COD" : "PICKUP_COD";
    };

    const mappedPaymentMethod = mapPaymentMethod(paymentMethod, isDelivery);

    // =========================
    // ORDER STATUS - UPDATED
    // =========================
    // Change the default return for delivery orders
    // Instead of ORDER_ACCEPTED, use whatever "accepted/pending" status your schema has

    // In mapOrderStatus function, change the default return for delivery orders

    const mapOrderStatus = (status, isDeliveryFlag) => {
      if (!isDeliveryFlag) return "INSTORE_ORDER";

      const s = String(status || "").toLowerCase();

      if (s === "parcel-ready" || s === "parcel_ready") {
        return "ORDER_DELIVERY_READY";
      }
      if (s === "out-for-delivery" || s === "out_for_delivery") {
        return "OUT_FOR_DELIVERY";
      }
      if (s === "delivered") {
        return "ORDER_DELIVERED";
      }

      // CHANGED: From "ORDER_ACCEPTED" to "ACCEPTED"
      return "ACCEPTED";
    };
    const orderStatus = mapOrderStatus(initialStatus, isDelivery);

    // =========================
    // BUILD DELIVERY ADDRESS
    // =========================
    let finalDeliveryAddress = null;

    if (isDelivery && deliveryAddress) {
      finalDeliveryAddress = {
        street: String(deliveryAddress.street || '').trim(),
        area: String(deliveryAddress.area || '').trim(),
        city: String(deliveryAddress.city || '').trim(),
        pincode: String(deliveryAddress.pincode || '').trim(),
        landmark: String(deliveryAddress.landmark || '').trim(),
        fullAddress: String(deliveryAddress.fullAddress || '').trim(),
      };

      if (!finalDeliveryAddress.fullAddress) {
        const parts = [];
        if (finalDeliveryAddress.street) parts.push(finalDeliveryAddress.street);
        if (finalDeliveryAddress.area) parts.push(finalDeliveryAddress.area);
        if (finalDeliveryAddress.city) parts.push(finalDeliveryAddress.city);
        if (finalDeliveryAddress.pincode) parts.push(`- ${finalDeliveryAddress.pincode}`);

        finalDeliveryAddress.fullAddress = parts.join(', ');
        if (finalDeliveryAddress.landmark) {
          finalDeliveryAddress.fullAddress += ` (Near: ${finalDeliveryAddress.landmark})`;
        }
      }
    }

    // =========================
    // CALCULATE AMOUNTS
    // =========================
    const finalSubtotal = subtotalAmount || totalAmount;
    const finalDeliveryCharge = isDelivery ? Number(deliveryCharge) || 0 : 0;
    const finalTotal = Number(totalAmount) || (finalSubtotal + finalDeliveryCharge);

    // ─── PROMO CODE VALIDATION (simplified for instore) ────────────
    let appliedPromo = null;
    let promoDiscount = 0;
    let promoIsFreeDelivery = false;

    if (promoCodeId || promoCode) {
      const PromoCode = require('../models/PromocodeModel');

      const promo = promoCodeId
        ? await PromoCode.findById(promoCodeId).select('+usageLog')
        : await PromoCode.findByCode(promoCode, restaurantId).select('+usageLog');

      if (promo) {
        // Skip checkEligibility for business-placed orders — owner is overriding
        const baseSubtotal = items.reduce((s, it) => s + lineTotal(it), 0);
        const baseDelivery = isDelivery ? Number(deliveryCharge) || 0 : 0;
        const result = promo.computeDiscount(baseSubtotal, baseDelivery);

        promoDiscount = result.discountAmount;
        promoIsFreeDelivery = result.isFreeDelivery;
        appliedPromo = promo;
      }
    }
    // ─── END PROMO CODE VALIDATION ─────────────────────────────────

    // =========================
    // AUTO-REGISTER CUSTOMER FOR DELIVERY ORDERS
    // =========================
    let orderedByUserId = req.user.id; // Default to business user

    if (isDelivery && customerEmail) {
      // For delivery orders with a customer email, auto-register customer if they don't exist
      const customerId = await getOrCreateCustomer(customerEmail, customerName, customerPhone);

      if (customerId) {
        orderedByUserId = customerId; // Use the customer ID for delivery orders
        console.log(`[instoreOrder] Using customer ID: ${customerId} for delivery order`);
      }
    }

    // =========================
    // CREATE ORDER
    // =========================
    const orderData = {
      user: orderedByUserId,

      items: items.map((item) => ({
        itemId: item.itemId,
        name: item.name,
        quantity: item.quantity || 1,
        totalPrice: item.totalPrice,
        photos: normalizePhotos(item.photos),
        foodType: item.foodType || "veg",
        lineKind: "standard",
        loose: item.loose || false,
        unit: item.unit || null,
        unitValue: item.unitValue || item.quantityValue || null,
        quantityValue: item.quantityValue || item.unitValue || null,
        quantityLabel: item.quantityLabel || null,
        hasVariants: !!item.hasVariants,
        variantId: item.variantId || null,
        variantAttributes: item.variantAttributes || null,
        sellUnit: Array.isArray(item.sellUnit) ? (item.sellUnit[0] || null) : (item.sellUnit || null),

        tabletsSold: item.tabletsSold || null,
        stripsUsed: item.stripsUsed || null,
        unitsPerStrip: item.unitsPerStrip || null,
        pricingType: item.pricingType || "regular",
        offerId: item.offerId || null,
        isFlashSale: !!item.isFlashSale,
        flashSaleId: item.flashSaleId || null,
        flashSalePrice: item.flashSalePrice || null,
        meta: {
          loose: item.loose || false,
          unit: item.unit || null,
          unitValue: item.unitValue || item.quantityValue || null,
        },
        lineTotal: lineTotal(item),
        unitPrice: item.totalPrice,
      })),

      subtotalAmount: finalSubtotal,
      deliveryCharge: finalDeliveryCharge,
      totalAmount: finalTotal,

      paymentMethod: mappedPaymentMethod,
      paymentStatus: mappedPaymentMethod === "PICKUP_COD" || mappedPaymentMethod === "DELIVERY_COD"
        ? "PENDING"
        : "COMPLETED",

      status: orderStatus,
      orderType: isDelivery ? "delivery" : "pickup",
      isDeliveryOrder: isDelivery,
      isInstoreOrder: isInstoreOrder || true,

      deliveryAddress: finalDeliveryAddress,

      restaurantId,
      restaurantName,
      restaurantDisplayName: req.restaurant.displayName || {},

      customerName: customerName || "Walk-in Customer",
      customerPhone: Number(customerPhone?.toString().replace(/\D/g, "")) || 0,
      customerEmail: customerEmail?.toString().trim() || null,
      customerType: customerType || "walkin",

      // ─── PROMO CODE FIELDS ───
      promoCodeId: appliedPromo?._id || null,
      promoCode: appliedPromo?.couponCode || null,
      promoDiscount: promoDiscount,
      promoDescription: appliedPromo ? `${appliedPromo.couponCode} — ₹${promoDiscount} saved` : null,
    };

    const newOrder = new Order(orderData);
    await newOrder.save();

    // ─── RECORD PROMO USAGE (atomic, race-safe) ────────────────────
    if (appliedPromo) {
      try {
        const PromoCode = require('../models/PromocodeModel');
        const updated = await PromoCode.findOneAndUpdate(
          {
            _id: appliedPromo._id,
            $or: [
              { totalUsageLimit: null },
              { $expr: { $lt: ['$usedCount', '$totalUsageLimit'] } },
            ],
          },
          {
            $inc: { usedCount: 1 },
            $push: {
              usageLog: {
                userId: req.user.id,
                orderId: newOrder._id,
                discountApplied: promoDiscount,
                usedAt: new Date(),
              },
            },
          },
          { new: true }
        );
        if (!updated) {
          console.warn('[instoreOrder] Promo code limit hit concurrently');
        }
      } catch (promoErr) {
        console.error('[instoreOrder] promo usage recording failed:', promoErr);
      }
    }
    // ─── END PROMO USAGE ────────────────────────────────────────────

    // =========================
    // INVENTORY DEDUCTION
    // =========================
    for (const item of items) {
      const menuItem = await Menu.findById(item.itemId);
      if (!menuItem) continue;

      if (item.loose) {
        await deductLooseStock(menuItem, item);
        continue;
      }

      const deductQty = item.deductQty != null
        ? Number(item.deductQty)
        : Number(item.quantity || 0);

      if (deductQty <= 0) continue;

      if (item.hasVariants && item.variantId) {
        const v = findMenuVariant(menuItem, item.variantId);

        if (!v) continue;

        v.quantity = Math.max(0, v.quantity - deductQty);
        v.inStock = v.quantity > 0;

        menuItem.quantity = menuItem.variants.reduce(
          (a, b) => a + Number(b.quantity || 0),
          0
        );
        menuItem.inStock = menuItem.quantity > 0;

        
        continue;
      }

      menuItem.quantity = Math.max(
        0,
        Number(menuItem.quantity || 0) - deductQty
      );
      menuItem.inStock = menuItem.quantity > 0;
      // menuItem.businessType = req.restaurant.businessType || "general";
      await menuItem.save({ validateBeforeSave: false });

    }

    newOrder.inventoryDeducted = true;
    newOrder.inventoryDeductedAt = new Date();
    await newOrder.save();

    // =========================
    // SEND TRACKING EMAIL FOR DELIVERY ORDERS
    // =========================
    if (isDelivery && customerEmail) {
      try {
        const trackingUrl = `${process.env.CUSTOMER_APP_URL}/track/${newOrder._id}?email=${encodeURIComponent(customerEmail)}`;
        await sendOrderTrackingEmail(customerEmail, newOrder, trackingUrl);
        console.log(`[instoreOrder] Tracking email sent to ${customerEmail} for order ${newOrder._id}`);
      } catch (emailError) {
        console.error('[instoreOrder] Tracking email failed:', emailError.message);
        // Don't fail the order creation if email fails
      }
    }

    // =========================
    // RESPONSE - UPDATED MESSAGE
    // =========================
    res.status(201).json({
      message: isDelivery
        ? "Delivery order accepted successfully"
        : "Pickup order placed successfully",
      order: newOrder,
      debug: {
        isDelivery,
        orderStatus: orderStatus,
        deliveryAddressStored: newOrder.deliveryAddress,
      }
    });

  } catch (error) {
    console.error("[instoreOrder] Error:", error);
    console.error("[instoreOrder] Stack:", error.stack);
    res.status(500).json({
      error: "Failed to place order",
      details: error.message
    });
  }
};


exports.orderSuccess = async (req, res) => {
  try {
    const { orderId } = req.params;
    const order = await Order.findById(orderId).lean();
    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    let restaurant = null;

    if (order.restaurantId) {
      const business = await Restaurant.findById(order.restaurantId)
        .select("name displayName")
        .lean();

      if (business) {
        restaurant = {
          name: business.name,
          displayName: business.displayName || {},
        };
      }
    }

    res.status(200).json({
      message: "Order placed successfully",
      order,
      restaurant, // 👈 SAFE EXTRA FIELD
    });
  } catch (error) {
    console.error("[orderController.js][orderSuccess]", error);
    console.trace("[orderController.js][orderSuccess] Stack trace:");
    res.status(500).json({ error: "Failed to place order" });
  }
};

exports.postRestaurantOrderStatus = async (req, res) => {
  try {
    const { status, paymentStatus, estimatedDeliveryTime } = req.body;
    const { orderId } = req.params;

    const order = await Order.findById(orderId);

    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    if (order.restaurantId.toString() !== req.restaurant._id.toString()) {
      return res
        .status(403)
        .json({ error: "You are not authorized to update this order" });
    }

    const previousStatus = order.status;
    const updateFields = { status };
    if (paymentStatus) updateFields.paymentStatus = paymentStatus;
    if (estimatedDeliveryTime) updateFields.estimatedDeliveryTime = estimatedDeliveryTime;
    if (!order.orderType) updateFields.orderType = "PICKUP";

    try {
      await sendCustomerSMS(order, status);
    } catch (smsError) {
      console.error("[postRestaurantOrderStatus] SMS notification error:", smsError);
    }

    const updatedOrder = await Order.findByIdAndUpdate(orderId, updateFields, {
      new: true,
      runValidators: false,
    })
      .populate("customerAddress")
      .populate("restaurantId", "name location address")
      .populate("deliveryPartnerId", "name mobileNumber email photo vehicleType vehicleNumber");

    const io = req.app.get("io");
    if (io && updatedOrder) {
      io.emit("orderStatusUpdate", updatedOrder);

      // Notify delivery partners for all delivery-eligible statuses, including parcel-ready pickup flow.
      if (
        [
          "ACCEPTED",
          "ORDER_DELIVERY_READY",
          "ORDER_DELIVERY_OWNER_READY",
          "ORDER_PICKUP_READY",
        ].includes(status)
      ) {
        io.emit("deliveryReadyOrder", updatedOrder);
      }
    }

    try {
      const user = await User.findById(order.user);
      let orderForEmail = order.toObject();
      orderForEmail.previousStatus = previousStatus;
      orderForEmail.newStatus = status;
      orderForEmail.orderType = order.orderType;
      if (order.orderType === "delivery" && order.customerAddress) {
        const address = await CustomerAddress.findById(order.customerAddress);
        if (address) {
          orderForEmail.customerAddress = address.toObject();
        }
      }

      if (user && user.email) {
        sendStatusChangeEmail(user.email, orderForEmail).catch((err) =>
          console.error(
            "[orderController.js][postRestaurantOrderStatus-customer-email]",
            err
          )
        );
      }
    } catch (emailError) {
      console.error(
        "[orderController.js][postRestaurantOrderStatus-customer-email]",
        emailError
      );
    }

    res
      .status(200)
      .json({ message: "Order status updated successfully", order: updatedOrder });
  } catch (error) {
    console.error("[orderController.js][postRestaurantOrderStatus]", error);
    console.trace(
      "[orderController.js][postRestaurantOrderStatus] Stack trace:"
    );
    res.status(500).json({
      error: "Failed to update order status",
      message: error.message,
    });
  }
};

exports.getRestaurantOrderStatus = async (req, res) => {
  try {
    const { status } = req.params;
    const { statuses, statusFilter, fulfilmentMode, fulfilmentLeg, orderType } = req.query;
    const page = parseInt(req.query.page) || 1;
    const pageSize = parseInt(req.query.pageSize) || 10;
    const skip = (page - 1) * pageSize;
    const baseMatch = { restaurantId: req.restaurant._id };

    if (fulfilmentMode) baseMatch.fulfilmentMode = fulfilmentMode;
    if (fulfilmentLeg) baseMatch.fulfilmentLeg = fulfilmentLeg;
    if (orderType) baseMatch.orderType = orderType;

    // Handle special case for NEW_ORDERS tab
    if (status === "NEW_ORDERS") {
      const newOrderStatuses = ["ORDER_PLACED", "ACCEPTED", "BACK_ORDER_PENDING",
        "PARTIAL_ORDER_PENDING"];
      let finalStatusFilter = { $in: newOrderStatuses };

      if (statusFilter && newOrderStatuses.includes(statusFilter)) {
        finalStatusFilter = statusFilter;
      }

      const query = {
        ...baseMatch,
        status: finalStatusFilter,
      };

      const totalOrders = await Order.countDocuments(query);

      const orders = await Order.find(query)
        .populate("customerAddress", "fullName phone street city state pincode")
        .populate("deliveryPartnerId", "name mobileNumber email")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(pageSize);

      return res.status(200).json({
        orders,
        pagination: {
          total: totalOrders,
          page,
          pageSize,
          totalPages: Math.ceil(totalOrders / pageSize),
        },
        availableStatuses: newOrderStatuses,
      });
    }

    // Handle special case for PARCEL_READY tab
    if (status === "PARCEL_READY") {
      const parcelStatuses = [
        "ORDER_DELIVERY_READY",
        "ORDER_PICKUP_READY",
        "ORDER_DELIVERY_OWNER_READY",
        "OUT_FOR_DELIVERY",
      ];
      let finalStatusFilter = { $in: parcelStatuses };

      if (statusFilter && parcelStatuses.includes(statusFilter)) {
        finalStatusFilter = statusFilter;
      }

      const query = {
        ...baseMatch,
        status: finalStatusFilter,
      };

      const totalOrders = await Order.countDocuments(query);

      const orders = await Order.find(query)
        .populate("customerAddress", "fullName phone street city state pincode")
        .populate("deliveryPartnerId", "name mobileNumber email")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(pageSize);

      return res.status(200).json({
        orders,
        pagination: {
          total: totalOrders,
          page,
          pageSize,
          totalPages: Math.ceil(totalOrders / pageSize),
        },
        availableStatuses: parcelStatuses,
      });
    }

    // Handle multiple statuses if provided
    let statusQuery;
    if (statuses) {
      try {
        const statusArray = JSON.parse(statuses);
        statusQuery = { $in: statusArray };
      } catch (e) {
        statusQuery = status;
      }
    } else {
      statusQuery = status;
    }

    // Apply additional status filter if provided
    let finalStatusFilter = statusQuery;
    if (statusFilter) {
      // If statusFilter is provided, filter within the statuses
      if (statuses) {
        try {
          const statusArray = JSON.parse(statuses);
          if (statusArray.includes(statusFilter)) {
            finalStatusFilter = statusFilter;
          }
        } catch (e) {
          // If parsing fails, use the original statusFilter
          finalStatusFilter = statusFilter;
        }
      } else {
        finalStatusFilter = statusFilter;
      }
    }

    const query = {
      ...baseMatch,
      status: finalStatusFilter,
    };

    const totalOrders = await Order.countDocuments(query);

    const orders = await Order.find(query)
      .populate("customerAddress", "fullName phone street city state pincode")
      .populate("deliveryPartnerId", "name mobileNumber email")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(pageSize);

    // Get available statuses for the current tab
    let availableStatuses = [];
    if (statuses) {
      try {
        availableStatuses = JSON.parse(statuses);
      } catch (e) {
        availableStatuses = [status];
      }
    } else {
      availableStatuses = [status];
    }

    res.status(200).json({
      orders,
      pagination: {
        total: totalOrders,
        page,
        pageSize,
        totalPages: Math.ceil(totalOrders / pageSize),
      },
      availableStatuses,
    });
  } catch (error) {
    console.error("[orderController.js][getRestaurantOrderStatus]", error);
    console.trace(
      "[orderController.js][getRestaurantOrderStatus] Stack trace:"
    );
    res.status(500).json({
      error: "Failed to fetch order status",
      message: error.message,
    });
  }
};

exports.getRestaurantOrderCounts = async (req, res) => {
  try {
    const statuses = [
      "ORDER_PLACED",
      "ACCEPTED",
      "BACK_ORDER_PENDING",
      "PARTIAL_ORDER_PENDING",
      "ORDER_DELIVERY_READY",
      "ORDER_DELIVERY_OWNER_READY",
      "ORDER_PICKUP_READY",
      "OUT_FOR_DELIVERY",
      "ORDER_DELIVERED",
      "ORDER_PICKED_UP",
    ];
    const counts = await Promise.all(
      statuses.map(async (status) => {
        const count = await Order.countDocuments({
          status,
          restaurantId: req.restaurant._id,
        });
        return { status, count };
      })
    );

    const countsObject = counts.reduce((acc, { status, count }) => {
      acc[status] = count;
      return acc;
    }, {});

    res.status(200).json(countsObject);
  } catch (error) {
    console.error("[orderController.js][getRestaurantOrderCounts]", error);
    console.trace(
      "[orderController.js][getRestaurantOrderCounts] Stack trace:"
    );
    res.status(500).json({
      error: "Failed to fetch order counts",
      message: error.message,
    });
  }
};

// Get total items to pack for ACCEPTED orders (for pie chart summary)
exports.getAcceptedItemsSummary = async (req, res) => {
  try {
    const orders = await Order.find({
      restaurantId: req.restaurant._id,
      status: "ACCEPTED",
    });

    let totalItemsToPack = 0;
    const itemSummary = {};
    orders.forEach((order) => {
      order.items.forEach((item) => {
        if (!itemSummary[item.name]) {
          itemSummary[item.name] = 0;
        }
        itemSummary[item.name] += item.quantity;
        totalItemsToPack += item.quantity;
      });
    });

    const summaryArray = Object.entries(itemSummary).map(
      ([name, quantity]) => ({ name, quantity })
    );

    res.status(200).json({
      itemDetails: summaryArray,
      totalItems: totalItemsToPack,
    });
  } catch (error) {
    console.error("[orderController.js][getAcceptedItemsSummary]", error);
    console.trace("[orderController.js][getAcceptedItemsSummary] Stack trace:");
    res.status(500).json({ error: "Failed to fetch accepted items summary" });
  }
};

exports.getOrderDetails = async (req, res) => {
  try {
    const order = await Order.findOne({
      _id: req.params.orderId,
      user: req.user.id,
    })
      .populate("customerAddress")
      .populate("deliveryPartnerId", "name mobileNumber email");

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    res.status(200).json({ success: true, data: order });
  } catch (error) {
    console.error("[orderController.js][getOrderDetails]", error);
    console.trace("[orderController.js][getOrderDetails] Stack trace:");
    res.status(500).json({
      error: "Failed to fetch order details",
      message: error.message,
    });
  }
};

// Restaurant owner: get single order by ID
exports.getOrderById = async (req, res) => {
  try {
    const order = await Order.findOne({
      _id: req.params.orderId,
      restaurantId: req.restaurant._id,  // ensures restaurant owns it
    })
      .populate("customerAddress")
      .populate("deliveryPartnerId", "name mobileNumber email");

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    res.status(200).json({ order });
  } catch (error) {
    console.error("[orderController.js][getOrderById]", error);
    res.status(500).json({ error: "Failed to fetch order", message: error.message });
  }
};

// Admin: get single order by ID for any business
exports.getOrderByIdAdmin = async (req, res) => {
  try {
    const order = await Order.findById(req.params.orderId)
      .populate("customerAddress")
      .populate("deliveryPartnerId", "name mobileNumber email");

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    res.status(200).json({ order });
  } catch (error) {
    console.error("[orderController.js][getOrderByIdAdmin]", error);
    res.status(500).json({ error: "Failed to fetch order", message: error.message });
  }
};

exports.getPublicOrderStatus = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { email } = req.query;

    const order = await Order.findOne({ _id: orderId })
      .populate("customerAddress")
      .populate("deliveryPartnerId", "name mobileNumber email")
      .lean();

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    // Validate email if provided (for public tracking links)
    if (email) {
      const normalizedEmail = email.trim().toLowerCase();
      const orderEmail = order.customerEmail ? order.customerEmail.trim().toLowerCase() : null;

      if (!orderEmail || normalizedEmail !== orderEmail) {
        return res.status(403).json({ message: "Email does not match this order" });
      }
    }

    // Return complete order information for tracking page
    const publicOrderInfo = {
      _id: order._id,
      orderId: order._id,
      status: order.status,
      orderType: order.orderType,

      // Customer information
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      customerEmail: order.customerEmail,

      // Restaurant information
      restaurantId: order.restaurantId,
      restaurantName: order.restaurantName,
      restaurantDisplayName: order.restaurantDisplayName || {},
      restaurantLocation: order.restaurantLocation,

      // Delivery information
      deliveryAddress: order.deliveryAddress,
      deliveryCharge: order.deliveryCharge,
      deliveryTime: order.deliveryTime,
      estimatedDeliveryTime: order.estimatedDeliveryTime,
      actualDeliveryTime: order.actualDeliveryTime,
      deliveredAt: order.deliveredAt,
      deliveryDistance: order.deliveryDistance,

      // Delivery partner information
      deliveryPartner: order.deliveryPartner,
      deliveryPartnerId: order.deliveryPartnerId,

      // Tracking history
      deliveryTrackingHistory: order.deliveryTrackingHistory || [],

      // Items
      items: (order.items || []).map((item) => ({
        _id: item._id,
        itemId: item.itemId,
        name: item.name,
        quantity: item.quantity,
        totalPrice: item.totalPrice,
        lineTotal: item.lineTotal || (item.totalPrice * item.quantity),
        foodType: item.foodType,
        photos: item.photos,
      })),

      // Pricing
      subtotalAmount: order.subtotalAmount,
      gstAmount: order.gstAmount,
      totalAmount: order.totalAmount,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      promoDiscount: order.promoDiscount,

      // Timestamps
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };

    res.status(200).json(publicOrderInfo);
  } catch (error) {
    console.error("[orderController.js][getPublicOrderStatus]", error);
    console.trace("[orderController.js][getPublicOrderStatus] Stack trace:");
    res.status(500).json({
      error: "Failed to fetch order status",
      message: error.message,
    });
  }
};

exports.getOrdersSummary = async (req, res) => {
  try {
    const restaurantId = req.restaurant._id;

    let { startDate, endDate, timeFrame } = req.query;

    let queryStartDate;
    let queryEndDate;

    const timezone = "Asia/Kolkata";

    if (timeFrame) {
      const now = moment().tz(timezone).startOf("day");

      if (timeFrame === "1D") {
        queryStartDate = now.toDate();
        queryEndDate = now.endOf("day").toDate();
      } else if (timeFrame === "1W") {
        queryStartDate = now.startOf("week").toDate();
        queryEndDate = now.endOf("week").toDate();
      } else if (timeFrame === "1M") {
        queryStartDate = moment()
          .tz(timezone)
          .subtract(30, "days")
          .startOf("day")
          .toDate();
        queryEndDate = moment().tz(timezone).endOf("day").toDate();
      } else if (timeFrame === "3M") {
        queryStartDate = now.subtract(2, "months").startOf("month").toDate();
        queryEndDate = now.add(2, "months").endOf("month").toDate();
      } else if (timeFrame === "6M") {
        queryStartDate = now.subtract(5, "months").startOf("month").toDate();
        queryEndDate = now.add(5, "months").endOf("month").toDate();
      }
    } else if (startDate && endDate) {
      queryStartDate = moment.tz(startDate, timezone).startOf("day").toDate();
      queryEndDate = moment.tz(endDate, timezone).endOf("day").toDate();
    } else {
      const now = moment().tz(timezone);
      queryStartDate = now.startOf("month").toDate();
      queryEndDate = now.endOf("month").toDate();
    }

    const matchQuery = {
      restaurantId: restaurantId,
      createdAt: {
        $gte: queryStartDate,
        $lte: queryEndDate,
      },
    };

    const orders = await Order.find(matchQuery);

    let totalItemsSold = 0;
    let totalRevenue = 0;
    const totalOrdersCount = orders.length;

    orders.forEach((order) => {
      order.items.forEach((item) => {
        totalItemsSold += item.quantity;
      });
      totalRevenue += order.totalAmount;
    });

    const popularItems = await Order.aggregate([
      {
        $match: matchQuery,
      },
      {
        $unwind: "$items",
      },
      {
        $group: {
          _id: "$items.item",
          itemName: { $first: "$items.name" },
          totalSold: { $sum: "$items.quantity" },
        },
      },
      {
        $sort: { totalSold: -1 },
      },
      {
        $limit: 5,
      },
    ]);

    const dailyRevenue = await Order.aggregate([
      {
        $match: matchQuery,
      },
      {
        $group: {
          _id: {
            $dateToString: {
              format: "%Y-%m-%d",
              date: "$createdAt",
            },
          },
          totalDailyRevenue: { $sum: "$totalAmount" },
        },
      },
      {
        $sort: { _id: 1 },
      },
    ]);

    const recentOrders = await Order.find(matchQuery)
      .sort({ createdAt: -1 })
      .limit(5);

    res.status(200).json({
      totalOrdersCount,
      totalRevenue,
      totalItemsSold,
      popularItems,
      dailyRevenue,
      recentOrders,
      timeFrame: timeFrame || "1M",
    });
  } catch (error) {
    console.error("[orderController.js][getOrdersSummary]", error);
    console.trace("[orderController.js][getOrdersSummary] Stack trace:");
    res.status(500).json({
      error: "Failed to fetch order summary",
      message: error.message,
    });
  }
};

// Admin: Get order summary for a business by ownerId
exports.getOrdersSummaryByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: "ownerId is required" });
    const Business = require("../models/businessModel");
    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: "Business not found for this owner" });
    req.restaurant = business;
    return exports.getOrdersSummary({ ...req, restaurant: business }, res);
  } catch (error) {
    console.error("[orderController.js][getOrdersSummaryByAdmin]", error);
    res
      .status(500)
      .json({ error: "Failed to get order summary", message: error.message });
  }
};

// Admin: Get order counts for a business by ownerId
exports.getOrderCountsByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: "ownerId is required" });
    const Business = require("../models/businessModel");
    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: "Business not found for this owner" });
    req.restaurant = business;
    return exports.getRestaurantOrderCounts(
      { ...req, restaurant: business },
      res
    );
  } catch (error) {
    console.error("[orderController.js][getOrderCountsByAdmin]", error);
    res
      .status(500)
      .json({ error: "Failed to get order counts", message: error.message });
  }
};

// Admin: Get order history for a business by ownerId
exports.getOrderHistoryByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: "ownerId is required" });
    const Business = require("../models/businessModel");
    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: "Business not found for this owner" });
    req.restaurant = business;
    return exports.orderHistory({ ...req, restaurant: business }, res);
  } catch (error) {
    console.error("[orderController.js][getOrderHistoryByAdmin]", error);
    res
      .status(500)
      .json({ error: "Failed to get order history", message: error.message });
  }
};

// Admin: Get orders by status for a business by ownerId
exports.getRestaurantOrderStatusByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    const { status } = req.params;
    if (!ownerId)
      return res.status(400).json({ message: "ownerId is required" });
    const Business = require("../models/businessModel");
    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: "Business not found for this owner" });
    req.restaurant = business;
    return exports.getRestaurantOrderStatus(
      { ...req, restaurant: business, params: { status } },
      res
    );
  } catch (error) {
    console.error(
      "[orderController.js][getRestaurantOrderStatusByAdmin]",
      error
    );
    res.status(500).json({
      error: "Failed to get orders by status",
      message: error.message,
    });
  }
};

// Admin: Update order status for a business by ownerId
exports.postRestaurantOrderStatusByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    const { orderId } = req.params;
    if (!ownerId)
      return res.status(400).json({ message: "ownerId is required" });
    const Business = require("../models/businessModel");
    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: "Business not found for this owner" });
    req.restaurant = business;
    return exports.postRestaurantOrderStatus(
      { ...req, restaurant: business, params: { orderId } },
      res
    );
  } catch (error) {
    console.error(
      "[orderController.js][postRestaurantOrderStatusByAdmin]",
      error
    );
    res
      .status(500)
      .json({ error: "Failed to update order status", message: error.message });
  }
};

// Admin: Get accepted items summary for a business by ownerId
exports.getAcceptedItemsSummaryByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: "ownerId is required" });
    const Business = require("../models/businessModel");
    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: "Business not found for this owner" });
    req.restaurant = business;
    return exports.getAcceptedItemsSummary(
      { ...req, restaurant: business },
      res
    );
  } catch (error) {
    console.error(
      "[orderController.js][getAcceptedItemsSummaryByAdmin]",
      error
    );
    res.status(500).json({
      error: "Failed to get accepted items summary",
      message: error.message,
    });
  }
};

// Admin: Place in-store order for a business by ownerId
exports.postInstoreOrderByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: "ownerId is required" });

    const Business = require("../models/businessModel");
    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: "Business not found for this owner" });
    req.restaurant = business;
    return exports.instoreOrder({ ...req, restaurant: business }, res);
  } catch (error) {
    console.error("[orderController.js][postInstoreOrderByAdmin]", error);
    res.status(500).json({
      error: "Failed to place in-store order",
      message: error.message,
    });
  }
};

// Delivery partner: Get orders
exports.getDeliveryPartnerOrders = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const pageSize = parseInt(req.query.pageSize) || 10;
    const skip = (page - 1) * pageSize;
    const { timeFilter, businessFilter } = req.query;

    let filter = {
      deliveryPartnerId: req.deliveryPartner._id,
      status: {
        $in: [
          "ACCEPTED",
          "ORDER_DELIVERY_READY",
          "ORDER_DELIVERY_OWNER_READY",
          "ORDER_PICKUP_READY",
          "OUT_FOR_DELIVERY",
          "ON_THE_WAY",
          "ORDER_DELIVERED",
        ],
      },
    };

    if (timeFilter) {
      const timezone = "Asia/Kolkata";
      let timeRange;
      switch (timeFilter) {
        case "1h":
          timeRange = moment().tz(timezone).subtract(1, "hours").toDate();
          break;
        case "3h":
          timeRange = moment().tz(timezone).subtract(3, "hours").toDate();
          break;
        case "6h":
          timeRange = moment().tz(timezone).subtract(6, "hours").toDate();
          break;
        case "12h":
          timeRange = moment().tz(timezone).subtract(12, "hours").toDate();
          break;
        case "24h":
          timeRange = moment().tz(timezone).subtract(24, "hours").toDate();
          break;
        default:
          timeRange = moment().tz(timezone).subtract(24, "hours").toDate();
      }
      filter.createdAt = { $gte: timeRange };
    }

    if (businessFilter) {
      filter.restaurantName = { $regex: businessFilter, $options: "i" };
    }

    const totalOrders = await Order.countDocuments(filter);
    const orders = await Order.find(filter)
      .populate("customerAddress")
      .populate("restaurantId", "name location address")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(pageSize);

    res.status(200).json({
      orders,
      pagination: {
        total: totalOrders,
        page,
        pageSize,
        totalPages: Math.ceil(totalOrders / pageSize),
      },
    });
  } catch (error) {
    console.error("[orderController.js][getDeliveryPartnerOrders]", error);
    res.status(500).json({
      error: "Failed to get delivery partner orders",
      message: error.message,
    });
  }
};

// Delivery partner: Update order status
exports.postDeliveryPartnerOrderStatus = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { status, paymentStatus, deliveryPartnerStatus } = req.body;

    // ── If only deliveryPartnerStatus is provided, update ONLY that field ──
    // This does NOT touch order.status (business order status stays untouched)
    if (deliveryPartnerStatus && !status) {
      const order = await Order.findByIdAndUpdate(
        orderId,
        { deliveryPartnerStatus },
        { new: true }
      );
      if (!order) return res.status(404).json({ error: 'Order not found' });

      const io = req.app.get('io');
      if (io) {
        io.to(`order_${order._id}`).emit('orderStatusUpdate', order);
        io.emit('orderStatusUpdate', order);  // PATCH 4: also emit globally so business page updates
      }

      return res.status(200).json(order);
    }

    // ── Original logic: updating business order status (status field) ──
    const updateData = { status };
    if (paymentStatus) updateData.paymentStatus = paymentStatus;

    // Also update deliveryPartnerStatus in sync if provided alongside status
    if (deliveryPartnerStatus) updateData.deliveryPartnerStatus = deliveryPartnerStatus;

    if (status === 'ORDER_DELIVERED' || status === 'CANCELLED') {
  updateData.deliveredAt = new Date();
  if (req.deliveryPartner) {
    req.deliveryPartner.currentOrderId = null;
    await req.deliveryPartner.save();
  }
} else if (status === 'ON_THE_WAY' && req.deliveryPartner) {
  // Free up the slot so partner can accept new orders while delivering
  req.deliveryPartner.currentOrderId = null;
  await req.deliveryPartner.save();
}

    const order = await Order.findByIdAndUpdate(orderId, updateData, { new: true });
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const io = req.app.get('io');
    if (io) {
      io.to(`order_${order._id}`).emit('orderStatusUpdate', order);
      io.emit('orderStatusUpdate', order);  // PATCH 4: also emit globally
    }

    res.status(200).json({ success: true, data: order });
  } catch (error) {
    console.error('[postDeliveryPartnerOrderStatus]', error);
    res.status(500).json({ error: 'Failed to update order status', message: error.message });
  }
};

// Delivery partner: Get available orders to accept
exports.getAvailableDeliveryOrders = async (req, res) => {
  try {
    if (
      !req.deliveryPartner.online ||
      req.deliveryPartner.status !== "active"
    ) {
      return res.status(403).json({
        error:
          "You must be online and have active status to view available orders",
      });
    }

    const page = parseInt(req.query.page) || 1;
    const pageSize = parseInt(req.query.pageSize) || 10;
    const skip = (page - 1) * pageSize;
    const { timeFilter, businessFilter } = req.query;

    // ── 1. Always fetch THIS partner's accepted orders (no pagination, no skip/limit)
const myAcceptedOrders = await Order.find({
  status: { $in: ["ACCEPTED", "ORDER_DELIVERY_READY", "ORDER_DELIVERY_OWNER_READY", "ORDER_PICKUP_READY", "ON_THE_WAY"] },
  orderType: "delivery",
  deliveryPartnerId: req.deliveryPartner._id,
})
  .populate("customerAddress")
  .populate("restaurantId", "name location address")
  .sort({ createdAt: -1 });

// ── 2. Paginate ONLY unassigned available orders
let filter = {
  status: { $in: ["ACCEPTED", "ORDER_DELIVERY_READY", "ORDER_DELIVERY_OWNER_READY", "ORDER_PICKUP_READY"] },
  orderType: "delivery",
  deliveryPartnerId: { $exists: false },
};

    if (timeFilter) {
      const timezone = "Asia/Kolkata";
      let timeRange;
      switch (timeFilter) {
        case "1h":
          timeRange = moment().tz(timezone).subtract(1, "hours").toDate();
          break;
        case "3h":
          timeRange = moment().tz(timezone).subtract(3, "hours").toDate();
          break;
        case "6h":
          timeRange = moment().tz(timezone).subtract(6, "hours").toDate();
          break;
        case "12h":
          timeRange = moment().tz(timezone).subtract(12, "hours").toDate();
          break;
        case "24h":
          timeRange = moment().tz(timezone).subtract(24, "hours").toDate();
          break;
        default:
          timeRange = moment().tz(timezone).subtract(24, "hours").toDate();
      }
      filter.createdAt = { $gte: timeRange };
    }

    if (businessFilter) {
      filter.restaurantName = { $regex: businessFilter, $options: "i" };
    }

    const totalOrders = await Order.countDocuments(filter);
const availableOrders = await Order.find(filter)
  .populate("customerAddress")
  .populate("restaurantId", "name location address")
  .sort({ createdAt: -1 })
  .skip(skip)
  .limit(pageSize);

res.status(200).json({
  orders: availableOrders,          // paginated unassigned orders
  acceptedOrders: myAcceptedOrders, // always full list, unpaginated
  pagination: {
    total: totalOrders,
    page,
    pageSize,
    totalPages: Math.ceil(totalOrders / pageSize),
  },
});
  } catch (error) {
    console.error("[orderController.js][getAvailableDeliveryOrders]", error);
    res.status(500).json({
      error: "Failed to get available delivery orders",
      message: error.message,
    });
  }
};

// Delivery partner: Accept multiple orders at once
exports.acceptMultipleDeliveryOrders = async (req, res) => {
  try {
    if (
      !req.deliveryPartner.online ||
      req.deliveryPartner.status !== "active"
    ) {
      return res.status(403).json({
        error: "You must be online and have active status to accept orders",
      });
    }

    const { orderIds } = req.body;

    if (!orderIds || !Array.isArray(orderIds) || orderIds.length === 0) {
      return res.status(400).json({ error: "Order IDs array is required" });
    }

    const orders = await Order.find({
      _id: { $in: orderIds },
      // FIX 3: Match the getAvailableDeliveryOrders filter
      status: { $in: ["ACCEPTED", "ORDER_DELIVERY_READY", "ORDER_DELIVERY_OWNER_READY", "ORDER_PICKUP_READY", "ON_THE_WAY"] },
      orderType: "delivery",
      deliveryPartnerId: { $exists: false },
    });

    if (orders.length !== orderIds.length) {
      return res.status(400).json({
        error: "Some orders are not available or already assigned",
      });
    }

    await Order.updateMany(
      { _id: { $in: orderIds } },
      { $set: { deliveryPartnerId: req.deliveryPartner._id } },
      { runValidators: false }
    );
    const updatedOrders = await Order.find({ _id: { $in: orderIds } })
      .populate("customerAddress")
      .populate("restaurantId", "name location address");

    const io = req.app.get("io");
    if (io) {
      const populatedOrders = await Order.find({
        _id: { $in: orderIds },
      })
        .populate("deliveryPartnerId", "name phone email")
        .populate("restaurantId", "name location address");

      populatedOrders.forEach((order) => {
        io.emit("orderStatusUpdate", order);
        io.emit("deliveryPartnerAssigned", order);
      });
    }

    res.status(200).json({
      message: `Successfully accepted ${updatedOrders.length} orders`,
      orders: updatedOrders,
    });
  } catch (error) {
    console.error("[orderController.js][acceptMultipleDeliveryOrders]", error);
    res.status(500).json({
      error: "Failed to accept multiple delivery orders",
      message: error.message,
    });
  }
};

// Delivery partner: Accept an order
exports.acceptDeliveryOrder = async (req, res) => {
  try {
    if (!req.deliveryPartner.online || req.deliveryPartner.status !== "active") {
      return res.status(403).json({
        error: "You must be online and active to accept orders",
      });
    }

    // 🚨 PREVENT MULTIPLE ACTIVE ORDERS
    if (req.deliveryPartner.currentOrderId) {
      return res.status(400).json({
        error: "You are already delivering an active order",
      });
    }

    const { orderId } = req.params;

    const order = await Order.findById(orderId)
      .populate('restaurantId', 'name location address')
      .populate('customerAddress');

    if (!order) {
      return res.status(404).json({ error: "Order not found" });
    }

    if (order.deliveryPartnerId) {
      return res.status(400).json({
        error: "Order already assigned to a delivery partner",
      });
    }

    //  ASSIGN DELIVERY PARTNER
    order.deliveryPartnerId = req.deliveryPartner._id;
// Do NOT change order.status here — keep the business-set status
// Status will update to ON_THE_WAY only when partner clicks "Ready to Pickup"

await order.save();

    //  SET CURRENT ORDER ID ON PARTNER
    req.deliveryPartner.currentOrderId = order._id;
    await req.deliveryPartner.save();

    //  EMIT SOCKET EVENTS
    // In acceptDeliveryOrder, replace the socket emit section:
const io = req.app.get("io");
if (io) {
  const updatedOrder = await Order.findById(orderId)
    .populate("deliveryPartnerId", "name mobileNumber email photo vehicleType vehicleNumber")
    .populate("restaurantId", "name location address");

  // Emit to delivery partner's order room
  io.to(`order_${order._id}`).emit("deliveryPartnerAssigned", updatedOrder);
  
  // ✅ Emit globally so the business page catches it
  io.emit("deliveryPartnerAssigned", {
    orderId: order._id,
    restaurantId: String(order.restaurantId),
    deliveryPartner: updatedOrder.deliveryPartnerId,
    order: updatedOrder,
  });
  
  io.emit("orderStatusUpdate", updatedOrder);

      console.log(`[acceptDeliveryOrder] Partner ${req.deliveryPartner._id} accepted order ${orderId}`);
    }

    return res.status(200).json({
      success: true,
      message: "Order accepted successfully",
      order,
    });

  } catch (error) {
    console.error("[acceptDeliveryOrder]", error);
    return res.status(500).json({
      error: "Failed to accept delivery order",
      message: error.message,
    });
  }
};

// Delivery partner: Get completed orders
exports.getCompletedDeliveryPartnerOrders = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const pageSize = parseInt(req.query.pageSize) || 10;
    const skip = (page - 1) * pageSize;

    const filter = {
      deliveryPartnerId: req.deliveryPartner._id,
      status: "ORDER_DELIVERED",
    };

    const totalOrders = await Order.countDocuments(filter);
    const orders = await Order.find(filter)
      .populate("customerAddress")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(pageSize);

    res.status(200).json({
      orders,
      pagination: {
        total: totalOrders,
        page,
        pageSize,
        totalPages: Math.ceil(totalOrders / pageSize),
      },
    });
  } catch (error) {
    console.error(
      "[orderController.js][getCompletedDeliveryPartnerOrders]",
      error
    );
    res.status(500).json({
      error: "Failed to get completed orders",
      message: error.message,
    });
  }
};

// Admin: Get in-progress orders for a specific delivery partner by ID
exports.getOrdersByDeliveryPartnerAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    const page = parseInt(req.query.page) || 1;
    const pageSize = parseInt(req.query.pageSize) || 10;
    const skip = (page - 1) * pageSize;
    const { timeFilter, businessFilter } = req.query;

    let filter = {
      deliveryPartnerId: id,
      status: {
        $in: [
          "ORDER_DELIVERY_READY",
          "ORDER_DELIVERY_OWNER_READY",
          "OUT_FOR_DELIVERY",
        ],
      },
    };

    if (timeFilter) {
      const timezone = "Asia/Kolkata";
      let timeRange;
      switch (timeFilter) {
        case "1h":
          timeRange = moment().tz(timezone).subtract(1, "hours").toDate();
          break;
        case "3h":
          timeRange = moment().tz(timezone).subtract(3, "hours").toDate();
          break;
        case "6h":
          timeRange = moment().tz(timezone).subtract(6, "hours").toDate();
          break;
        case "12h":
          timeRange = moment().tz(timezone).subtract(12, "hours").toDate();
          break;
        case "24h":
          timeRange = moment().tz(timezone).subtract(24, "hours").toDate();
          break;
        default:
          timeRange = moment().tz(timezone).subtract(24, "hours").toDate();
      }
      filter.createdAt = { $gte: timeRange };
    }

    if (businessFilter) {
      filter.restaurantName = { $regex: businessFilter, $options: "i" };
    }

    const totalOrders = await Order.countDocuments(filter);
    const orders = await Order.find(filter)
      .populate("customerAddress")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(pageSize);

    res.status(200).json({
      orders,
      pagination: {
        total: totalOrders,
        page,
        pageSize,
        totalPages: Math.ceil(totalOrders / pageSize),
      },
    });
  } catch (error) {
    console.error(
      "[orderController.js][getOrdersByDeliveryPartnerAdmin]",
      error
    );
    res.status(500).json({
      error: "Failed to get delivery partner orders by admin",
      message: error.message,
    });
  }
};

// Admin: Get completed orders for a specific delivery partner by ID
exports.getCompletedOrdersByDeliveryPartnerAdmin = async (req, res) => {
  try {
    const { id } = req.params;
    const page = parseInt(req.query.page) || 1;
    const pageSize = parseInt(req.query.pageSize) || 10;
    const skip = (page - 1) * pageSize;

    const filter = {
      deliveryPartnerId: id,
      status: "ORDER_DELIVERED",

    };

    const totalOrders = await Order.countDocuments(filter);
    const orders = await Order.find(filter)
      .populate("customerAddress")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(pageSize);

    res.status(200).json({
      orders,
      pagination: {
        total: totalOrders,
        page,
        pageSize,
        totalPages: Math.ceil(totalOrders / pageSize),
      },
    });
  } catch (error) {
    console.error(
      "[orderController.js][getCompletedOrdersByDeliveryPartnerAdmin]",
      error
    );
    res.status(500).json({
      error: "Failed to get completed orders by admin",
      message: error.message,
    });
  }
};

// Admin: Update order status for a delivery partner's order
exports.postDeliveryPartnerOrderStatusByAdmin = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { status } = req.body;
    if (!status) return res.status(400).json({ error: "Status is required" });

    const order = await Order.findByIdAndUpdate(
      orderId,
      { status },
      { new: true }
    );
    if (!order) return res.status(404).json({ error: "Order not found" });

    res.status(200).json(order);
  } catch (error) {
    console.error(
      "[orderController.js][postDeliveryPartnerOrderStatusByAdmin]",
      error
    );
    res.status(500).json({
      error: "Failed to update order status by admin",
      message: error.message,
    });
  }
};

// Admin: Get all available orders (not yet assigned to any delivery partner)
exports.getAvailableOrdersByAdmin = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const pageSize = parseInt(req.query.pageSize) || 10;
    const skip = (page - 1) * pageSize;
    const { timeFilter, businessFilter } = req.query;

    let filter = {
      status: "ORDER_DELIVERY_READY",
      deliveryPartnerId: { $exists: false },
    };

    if (timeFilter) {
      const now = new Date();
      let timeRange;
      switch (timeFilter) {
        case "1h":
          timeRange = new Date(now.getTime() - 60 * 60 * 1000);
          break;
        case "3h":
          timeRange = new Date(now.getTime() - 3 * 60 * 60 * 1000);
          break;
        case "6h":
          timeRange = new Date(now.getTime() - 6 * 60 * 60 * 1000);
          break;
        case "12h":
          timeRange = new Date(now.getTime() - 12 * 60 * 60 * 1000);
          break;
        case "24h":
          timeRange = new Date(now.getTime() - 24 * 60 * 60 * 1000);
          break;
        default:
          timeRange = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      }
      filter.createdAt = { $gte: timeRange };
    }

    if (businessFilter) {
      filter.restaurantName = { $regex: businessFilter, $options: "i" };
    }

    const totalOrders = await Order.countDocuments(filter);
    const orders = await Order.find(filter)
      .populate("customerAddress")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(pageSize);

    res.status(200).json({
      orders,
      pagination: {
        total: totalOrders,
        page,
        pageSize,
        totalPages: Math.ceil(totalOrders / pageSize),
      },
    });
  } catch (error) {
    console.error("[orderController.js][getAvailableOrdersByAdmin]", error);
    res.status(500).json({
      error: "Failed to get available orders",
      message: error.message,
    });
  }
};

// Assign delivery partner to a single order (for restaurant use)
exports.assignDeliveryPartner = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { deliveryPartnerId } = req.body;

    if (!deliveryPartnerId) {
      return res.status(400).json({ error: "deliveryPartnerId is required" });
    }

    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ error: "Order not found" });

    if (order.deliveryPartnerId) {
      return res.status(400).json({ error: "Order already assigned to a delivery partner" });
    }

    if (order.status !== "ORDER_DELIVERY_READY") {
      return res.status(400).json({
        error: "Order must be in ORDER_DELIVERY_READY status to assign delivery partner",
      });
    }

    const DeliveryPartner = require("../models/deliveryPartnerModel");
    const mongoose = require("mongoose");
    const objectId = new mongoose.Types.ObjectId(deliveryPartnerId);

    // Try finding by DeliveryPartner._id first, then fall back to user ID
    let deliveryPartner = await DeliveryPartner.findById(objectId);
    if (!deliveryPartner) {
      deliveryPartner = await DeliveryPartner.findOne({ user: objectId });
    }
    if (!deliveryPartner) {
      return res.status(404).json({ error: "Delivery partner not found" });
    }

    // Status change happens here in backend — no need for second API call from frontend
    await Order.findByIdAndUpdate(orderId, {
      deliveryPartnerId: deliveryPartner._id,
      status: "OUT_FOR_DELIVERY",
    }, { runValidators: false });

    deliveryPartner.currentOrderId = orderId;
    await deliveryPartner.save();

    const updatedOrder = await Order.findById(orderId).populate(
      "deliveryPartnerId",
      "name mobileNumber email"
    );

    const io = req.app.get("io");
    if (io) {
      io.emit("orderStatusUpdate", updatedOrder);
      io.emit("deliveryPartnerAssigned", updatedOrder);
    }

    res.status(200).json({
      success: true,
      message: "Delivery partner assigned successfully",
      order: updatedOrder,
    });
  } catch (error) {
    console.error("[orderController.js][assignDeliveryPartner]", error);
    res.status(500).json({ error: "Failed to assign delivery partner", message: error.message });
  }
};

// Admin: Assign one or multiple orders to a delivery partner
exports.assignOrdersToDeliveryPartnerByAdmin = async (req, res) => {
  try {
    const { orderIds, orderId, deliveryPartnerId } = req.body;
    if (!deliveryPartnerId) {
      return res.status(400).json({ error: "deliveryPartnerId is required" });
    }

    let ids = [];
    if (Array.isArray(orderIds) && orderIds.length > 0) {
      ids = orderIds;
    } else if (orderId) {
      ids = [orderId];
    } else {
      return res
        .status(400)
        .json({ error: "orderIds (array) or orderId is required" });
    }

    const filter = {
      _id: { $in: ids },
      status: "ORDER_DELIVERY_READY",
      deliveryPartnerId: { $exists: false },
    };

    const countAssignable = await Order.countDocuments(filter);
    if (countAssignable !== ids.length) {
      return res
        .status(400)
        .json({ error: "Some orders are not available or already assigned" });
    }

    await Order.updateMany(
      filter,
      { $set: { deliveryPartnerId } },
      { runValidators: false }
    );

    const partner = await DeliveryPartner.findById(deliveryPartnerId);
    if (partner) {
      partner.currentOrderId = ids[0]; // set first order as active
      await partner.save();
    }

    const updatedOrders = await Order.find({ _id: { $in: ids } }).populate(
      "deliveryPartnerId",
      "name mobileNumber email"
    );

    const io = req.app.get("io");
    if (io) {
      updatedOrders.forEach((u) => io.emit("deliveryPartnerAssigned", u));
    }

    return res.status(200).json({ success: true, orders: updatedOrders });
  } catch (error) {
    console.error(
      "[orderController.js][assignOrdersToDeliveryPartnerByAdmin]",
      error
    );
    return res
      .status(500)
      .json({ error: "Failed to assign orders", message: error.message });
  }
};

// Get all unique business names for filtering
exports.getAllBusinessNames = async (req, res) => {
  try {
    const businessNames = await Order.distinct("restaurantName", {
      status: "ORDER_DELIVERY_READY",
      deliveryPartnerId: { $exists: false },
    });

    const sortedBusinessNames = businessNames.sort();

    res.status(200).json({
      businessNames: sortedBusinessNames,
    });
  } catch (error) {
    console.error("[orderController.js][getAllBusinessNames]", error);
    res
      .status(500)
      .json({ error: "Failed to get business names", message: error.message });
  }
};

// Get business names for delivery partner orders
exports.getDeliveryPartnerBusinessNames = async (req, res) => {
  try {
    const businessNames = await Order.distinct("restaurantName", {
      deliveryPartnerId: req.deliveryPartner._id,
      status: {
        $in: [
          "ORDER_DELIVERY_READY",
          "ORDER_DELIVERY_OWNER_READY",
          "OUT_FOR_DELIVERY",
        ],
      },
    });
    const sortedBusinessNames = businessNames.sort();
    res.status(200).json({
      businessNames: sortedBusinessNames,
    });
  } catch (error) {
    console.error(
      "[orderController.js][getDeliveryPartnerBusinessNames]",
      error
    );
    res
      .status(500)
      .json({ error: "Failed to get business names", message: error.message });
  }
};

// Get custom request orders (REQUEST_PLACED with requestId) for the current restaurant
exports.getRequestOrdersForRestaurant = async (req, res) => {
  try {
    const restaurantId = req.restaurant?._id;
    if (!restaurantId) {
      return res.status(403).json({ error: "Restaurant context missing" });
    }

    const page = Math.max(1, Number(req.query.page || 1));
    const pageSize = Math.max(
      1,
      Math.min(100, Number(req.query.pageSize || 10))
    );

    const filter = {
      restaurantId,
      status: {
        $in: [
          "REQUEST_PLACED",
          "RESPONSETOCUSTOMER",
          "REQUEST_ACCEPTED",
          "PARTIALLY_ACCEPTED",
          "CHAT_ACCEPTED",
        ],
      },
      requestId: { $exists: true, $ne: null },
    };

    const total = await Order.countDocuments(filter);
    let orders = await Order.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .populate({
        path: "requestId",
        select: "text images status createdAt senderId receiverId status",
      })
      .populate({
        path: "customerAddress",
        select: "fullName phone street city state pincode",
      })
      .lean();

    // Attach messages thread and latest business response text
    const orderIds = orders.map((o) => o._id);
    const ownerId = req.restaurant?.owner;
    if (orderIds.length) {
      const messages = await CustomerRequest.find({
        orderId: { $in: orderIds },
      })
        .select("orderId senderId receiverId text images createdAt")
        .sort({ createdAt: 1 })
        .lean();

      const msgsByOrder = new Map();
      for (const m of messages) {
        const key = String(m.orderId);
        if (!msgsByOrder.has(key)) msgsByOrder.set(key, []);
        msgsByOrder.get(key).push(m);
      }

      orders = orders.map((o) => {
        const key = String(o._id);
        const reqObj = o.requestId || null;
        const thread = msgsByOrder.get(key) || [];
        const latestOwnerMsg = ownerId
          ? [...thread]
            .filter((t) => String(t.senderId) === String(ownerId))
            .pop()
          : null;

        // Find the latest message time (from any sender)
        const lastMessageTime =
          thread.length > 0
            ? thread.reduce((latest, msg) =>
              new Date(msg.createdAt) > new Date(latest.createdAt)
                ? msg
                : latest
            ).createdAt
            : o.createdAt; // Fallback to order creation time

        return {
          ...o,
          request: reqObj
            ? { ...reqObj, response: latestOwnerMsg?.text }
            : latestOwnerMsg
              ? { response: latestOwnerMsg.text }
              : null,
          messages: thread,
          lastMessageTime, // Add last message time
          requestId: undefined,
        };
      });

      // Sort orders by last message time (most recent first)
      orders.sort(
        (a, b) => new Date(b.lastMessageTime) - new Date(a.lastMessageTime)
      );
    } else {
      // No orders found, just clean up the structure
      orders = orders.map((o) => ({
        ...o,
        request: o.requestId || null,
        lastMessageTime: o.createdAt, // Use creation time as fallback
        requestId: undefined,
      }));
    }

    return res.status(200).json({
      orders,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      },
    });
  } catch (error) {
    console.error("[orderController.js][getRequestOrdersForRestaurant]", error);
    return res
      .status(500)
      .json({ error: "Failed to load request orders", message: error.message });
  }
};

// Accept order by customer
exports.acceptOrderByCustomer = async (req, res) => {
  try {
    const { orderId } = req.params;
    const userId = req.user?.id;

    if (!userId) {
      return res
        .status(401)
        .json({ success: false, message: "User not authenticated" });
    }

    // Find the order
    const order = await Order.findById(orderId);
    if (!order) {
      return res
        .status(404)
        .json({ success: false, message: "Order not found" });
    }

    // Check if the user owns this order
    if (order.user.toString() !== userId) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    // Check if order is in the right status to be accepted
    if (order.status !== "RESPONSETOCUSTOMER") {
      return res.status(400).json({
        success: false,
        message: "Order cannot be accepted in current status",
      });
    }

    // Update order status to accepted
    await Order.findByIdAndUpdate(orderId, { status: "REQUEST_ACCEPTED" }, { runValidators: false });
    order.status = "REQUEST_ACCEPTED";

    // Also update the customer request status
    if (order.requestId) {
      const CustomerRequest = require("../models/customerRequestModel");
      await CustomerRequest.findByIdAndUpdate(order.requestId, {
        status: "completed",
      });
    }

    res.json({
      success: true,
      message: "Order accepted successfully",
      data: order,
    });
  } catch (error) {
    console.error("Error accepting order:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// Get request orders for customers (their own requests)
exports.getRequestOrdersForCustomer = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "User not authenticated" });
    }

    const page = Math.max(1, Number(req.query.page || 1));
    const pageSize = Math.max(
      1,
      Math.min(100, Number(req.query.pageSize || 10))
    );

    const filter = {
      user: userId,
      status: {
        $in: [
          "REQUEST_PLACED",
          "RESPONSETOCUSTOMER",
          "REQUEST_ACCEPTED",
          "REQUEST_CANCELLED",
          "CHAT_ACCEPTED",
        ],
      },
      requestId: { $exists: true, $ne: null },
    };

    const total = await Order.countDocuments(filter);
    let orders = await Order.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .populate({
        path: "requestId",
        select: "text images status createdAt senderId receiverId status",
      })
      .populate({
        path: "customerAddress",
        select: "fullName phone street city state pincode",
      })
      .lean();

    // Expose populated request as `request` and omit raw requestId
    orders = orders.map((o) => ({
      ...o,
      request: o.requestId || null,
      requestId: undefined,
    }));

    return res.status(200).json({
      orders,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      },
    });
  } catch (error) {
    console.error("[orderController.js][getRequestOrdersForCustomer]", error);
    return res
      .status(500)
      .json({ error: "Failed to load request orders", message: error.message });
  }
};

// Admin: Get request orders for a business by ownerId
exports.getRequestOrdersForRestaurantByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId) {
      return res.status(400).json({ message: "ownerId is required" });
    }
    const Business = require("../models/businessModel");
    const business = await Business.findOne({ owner: ownerId });
    if (!business) {
      return res
        .status(404)
        .json({ message: "Business not found for this owner" });
    }
    req.restaurant = business;
    return exports.getRequestOrdersForRestaurant({ ...req, restaurant: business }, res);
  } catch (error) {
    console.error("[orderController.js][getRequestOrdersForRestaurantByAdmin]", error);
    res.status(500).json({
      error: "Failed to get request orders",
      message: error.message,
    });
  }
};

// Place order for custom request
const { uploadBase64ImageToS3, getS3ObjectUrl } = require("../utils/awsS3");

// Create partial order with parent order ID for chat continuity
exports.createPartialOrder = async (req, res) => {
  try {
    console.log("[createPartialOrder] Starting partial order creation");

    const {
      parentOrderId,
      selectedProducts,
      response,
      estimatedDeliveryTime,
      receiverId,
      unavailableProducts = [],
      currentOrderId = null,
    } = req.body;

    // Parse selectedProducts if it's a JSON string
    let parsedSelectedProducts = selectedProducts;
    if (typeof selectedProducts === "string") {
      try {
        parsedSelectedProducts = JSON.parse(selectedProducts);
      } catch (parseError) {
        console.log(
          "[createPartialOrder] Error parsing selectedProducts JSON:",
          parseError
        );
        return res
          .status(400)
          .json({ error: "Invalid selectedProducts format" });
      }
    }

    // Handle unavailableProducts as simple string
    const unavailableProductsText = unavailableProducts || "";

    // If this is a partial order creating another partial order, replace the unavailableProducts
    // instead of keeping the old ones
    const shouldReplaceUnavailableProducts =
      currentOrderId && unavailableProductsText.trim();
    const images = req.files || [];

    console.log("[createPartialOrder] Request data:", {
      parentOrderId,
      selectedProductsCount: parsedSelectedProducts?.length || 0,
      hasResponse: !!response,
      hasImages: images?.length > 0,
      receiverId,
      currentOrderId,
    });

    if (!parentOrderId) {
      console.log("[createPartialOrder] Missing parentOrderId");
      return res.status(400).json({ error: "Parent order ID is required" });
    }

    if (!currentOrderId) {
      console.log("[createPartialOrder] Missing currentOrderId");
      return res.status(400).json({ error: "Current order ID is required" });
    }

    if (
      !parsedSelectedProducts ||
      !Array.isArray(parsedSelectedProducts) ||
      parsedSelectedProducts.length === 0
    ) {
      console.log("[createPartialOrder] No selected products provided");
      return res.status(400).json({ error: "Selected products are required" });
    }

    // Find the parent order
    const parentOrder = await Order.findById(parentOrderId);
    if (!parentOrder) {
      console.log(
        "[createPartialOrder] Parent order not found:",
        parentOrderId
      );
      return res.status(404).json({ error: "Parent order not found" });
    }

    // Find the current order
    const currentOrder = await Order.findById(currentOrderId);
    if (!currentOrder) {
      console.log(
        "[createPartialOrder] Current order not found:",
        currentOrderId
      );
      return res.status(404).json({ error: "Current order not found" });
    }

    console.log("[createPartialOrder] Orders found:", {
      parentOrderId: parentOrder._id,
      parentStatus: parentOrder.status,
      currentOrderId: currentOrder._id,
      currentStatus: currentOrder.status,
      restaurantId: parentOrder.restaurantId,
      requestId: parentOrder.requestId,
    });

    // Verify the business owns both orders
    if (parentOrder.restaurantId.toString() !== req.restaurant._id.toString()) {
      console.log(
        "[createPartialOrder] Unauthorized access attempt for parent order"
      );
      return res.status(403).json({
        error:
          "You are not authorized to create partial orders for this parent order",
      });
    }

    if (
      currentOrder.restaurantId.toString() !== req.restaurant._id.toString()
    ) {
      console.log(
        "[createPartialOrder] Unauthorized access attempt for current order"
      );
      return res.status(403).json({
        error:
          "You are not authorized to create partial orders for this current order",
      });
    }

    // Calculate total amount from selected products
    console.log(
      "[createPartialOrder] Calculating subtotal from selected products"
    );
    const calculatedSubtotal = parsedSelectedProducts.reduce((sum, item) => {
      const itemTotal = lineTotal(item);
      console.log("[createPartialOrder] Item calculation:", {
        name: item.name,
        quantity: item.quantity,
        totalPrice: item.totalPrice,
        calculatedTotal: itemTotal,
      });
      return sum + itemTotal;
    }, 0);

    console.log(
      "[createPartialOrder] Calculated subtotal:",
      calculatedSubtotal
    );

    // Calculate delivery charges if order type is delivery
    let deliveryCharge = 0;
    if (parentOrder.orderType === "delivery") {
      let distance = 0;
      if (parentOrder.customerAddress) {
        const address = await CustomerAddress.findById(
          parentOrder.customerAddress
        );
        if (address && address.location && parentOrder.restaurantId) {
          const restaurant = await Restaurant.findById(
            parentOrder.restaurantId
          );
          if (restaurant && restaurant.location) {
            distance = calculateDistance(address.location, restaurant.location);
          }
        }
      }

      const totalWeight = parsedSelectedProducts.reduce(
        (weight, item) => weight + toNum(item.quantity, 0) * 0.5,
        0
      );

      const deliveryResult = await calculateDeliveryCharges(
        calculatedSubtotal,
        distance,
        totalWeight
      );
      deliveryCharge = deliveryResult.deliveryCharge;
    }

    // Calculate GST
    const restaurant = await Restaurant.findById(parentOrder.restaurantId);
    const category = restaurant?.category || "restaurant";
    const gstResult = await calculateGST(calculatedSubtotal, category);
    let gstAmount = toNum(gstResult.gstAmount, 0);
    const gstPercentage = toNum(gstResult.gstPercentage, 0);

    const priceIncludesTax =
      restaurant?.priceIncludesTax === undefined
        ? true
        : !!restaurant.priceIncludesTax;

    let finalTotalAmount;
    if (priceIncludesTax) {
      gstAmount = Math.abs(gstAmount);
      finalTotalAmount = calculatedSubtotal + deliveryCharge;
    } else {
      gstAmount = Math.max(0, gstAmount);
      finalTotalAmount = calculatedSubtotal + deliveryCharge + gstAmount;
    }

    // Round to 2 decimal places
    const round2 = (n) => Math.round(n * 100) / 100;

    // Update current order with selected products, calculations, and set parentOrderId
    console.log(
      "[createPartialOrder] Updating current order with selected products and calculations:",
      currentOrderId
    );

    const currentOrderUpdateData = {
      status: "ACCEPTED",
      parentOrderId: parentOrderId, // Set parent order ID
      items: parsedSelectedProducts.map((p) => ({
        itemId: p._id,
        name: p.name,
        quantity: p.quantity,
        totalPrice: p.totalPrice,
        photos: p.photos || [],
        foodType: p.foodType || "veg",
        category: p.category,
        subcategory: p.subcategory,
        lineKind: "standard",
        unitPrice: p.totalPrice,
        lineTotal: p.totalPrice * p.quantity,
      })),
      subtotalAmount: round2(calculatedSubtotal),
      deliveryCharge: round2(deliveryCharge),
      gstAmount: round2(gstAmount),
      gstPercentage: gstPercentage,
      totalAmount: round2(finalTotalAmount),
      updatedAt: new Date(),
    };

    // Only update unavailableProducts if we're replacing them (partial order to partial order)
    if (shouldReplaceUnavailableProducts) {
      currentOrderUpdateData.unavailableProducts = unavailableProductsText;
      console.log(
        "[createPartialOrder] Replacing unavailableProducts in current order:",
        unavailableProductsText
      );
    }

    await Order.findByIdAndUpdate(currentOrderId, currentOrderUpdateData);
    console.log("[createPartialOrder] Successfully updated current order:", {
      currentOrderId,
      parentOrderId: parentOrderId,
      itemsCount: parsedSelectedProducts.length,
      subtotalAmount: round2(calculatedSubtotal),
      deliveryCharge: round2(deliveryCharge),
      gstAmount: round2(gstAmount),
      totalAmount: round2(finalTotalAmount),
    });

    // Create a new order request with parentOrderId and empty fields
    console.log(
      "[createPartialOrder] Creating new order request with parentOrderId:",
      parentOrderId
    );
    const newOrderRequest = new Order({
      user: parentOrder.user,
      customerName: parentOrder.customerName,
      customerPhone: parentOrder.customerPhone,
      items: [], // Empty items
      customerAddress: parentOrder.customerAddress,
      subtotalAmount: 0, // Empty subtotal
      deliveryCharge: 0, // Empty delivery charge
      gstAmount: 0, // Empty GST
      gstPercentage: 0,
      totalAmount: 0, // Empty total
      paymentMethod: parentOrder.paymentMethod,
      paymentStatus: "PENDING",
      status: "PARTIALLY_ACCEPTED", // New request status
      restaurantId: parentOrder.restaurantId,
      restaurantName: parentOrder.restaurantName,
      restaurantDisplayName: parentOrder.restaurantDisplayName || {},
      orderType: parentOrder.orderType,
      deliveryTime: parentOrder.deliveryTime,
      requestId: parentOrder.requestId, // Keep the same request ID for chat continuity
      parentOrderId: parentOrderId, // Set parent order ID
      unavailableProducts: unavailableProductsText, // Store unavailable products as string
    });

    const savedNewOrderRequest = await newOrderRequest.save();
    console.log(
      "[createPartialOrder] New order request created successfully:",
      savedNewOrderRequest._id
    );

    // Update customer request with response and images if provided
    if (parentOrder.requestId) {
      const requestUpdate = {};
      if (response) requestUpdate.response = response;
      if (estimatedDeliveryTime)
        requestUpdate.estimatedDeliveryTime = estimatedDeliveryTime;

      // Handle response images if any
      let responseImageUrls = [];
      if (images && images.length > 0) {
        try {
          const {
            uploadBase64ImageToS3,
            getS3ObjectUrl,
          } = require("../utils/awsS3");

          for (const file of images) {
            try {
              const base64Data = `data:${file.mimetype
                };base64,${file.buffer.toString("base64")}`;
              const s3Key = await uploadBase64ImageToS3(base64Data);
              const s3Url = getS3ObjectUrl(s3Key);
              responseImageUrls.push(s3Url);
            } catch (uploadError) {
              console.error(
                "Error uploading response image to S3:",
                uploadError
              );
            }
          }
        } catch (uploadError) {
          console.error("Error uploading response images:", uploadError);
        }
      }

      if (responseImageUrls.length > 0) {
        requestUpdate.responseImages = responseImageUrls;
      }

      await CustomerRequest.findByIdAndUpdate(
        parentOrder.requestId,
        requestUpdate
      );

      //       try {
      //   await sendCustomerSMS(updatedOrder, status);

      //   // Notify business for completion/cancellation
      //   if (["ORDER_DELIVERED", "ORDER_PICKED_UP", "CANCELLED"].includes(status)) {
      //     const restaurant = await Restaurant.findById(updatedOrder.restaurantId);
      //     if (restaurant) {
      //       await sendBusinessSMS(updatedOrder, restaurant, status);
      //     }
      //   }
      // } catch (smsError) {
      //   console.error("[updateOrderStatus] SMS notification error:", smsError);
      // }

      // Create a response message if there's text or images
      if (response || responseImageUrls.length > 0) {
        try {
          const responseMessage = new CustomerRequest({
            orderId: parentOrderId, // Use parent order ID for chat continuity
            senderId: req.user.id,
            receiverId: receiverId || parentOrder.user,
            text: response || "",
            images: responseImageUrls,
            status: "sent",
          });

          await responseMessage.save();

          // Emit real-time notification to customer
          const io = req.app.get("io");
          if (io) {
            io.emit("newCustomerRequest", {
              requestId: responseMessage._id,
              senderId: req.user.id,
              receiverId: receiverId || parentOrder.user,
              message: response || "",
              images: responseImageUrls,
              createdAt: responseMessage.createdAt,
            });
          }
        } catch (chatError) {
          console.error(
            "Error creating chat message for partial order response:",
            chatError
          );
        }
      }
    }

    // Send email notifications
    try {
      const user = await User.findById(parentOrder.user);
      let orderForEmail = currentOrder.toObject();
      orderForEmail.orderType = parentOrder.orderType;
      orderForEmail.isPartialOrder = true;
      orderForEmail.parentOrderId = parentOrderId;
      orderForEmail.unavailableProducts = unavailableProducts;

      if (parentOrder.orderType === "delivery" && parentOrder.customerAddress) {
        const address = await CustomerAddress.findById(
          parentOrder.customerAddress
        );
        if (address) {
          orderForEmail.customerAddress = address.toObject();
        }
      }

      if (user && user.email) {
        sendStatusChangeEmail(user.email, orderForEmail).catch((err) =>
          console.error("Error sending partial order email:", err)
        );
      }
    } catch (emailError) {
      console.error("Error sending partial order emails:", emailError);
    }

    console.log(
      "[createPartialOrder] Partial order creation completed successfully"
    );
    res.status(200).json({
      success: true,
      message: "Partial order created successfully",
      data: {
        currentOrderId: currentOrderId,
        parentOrderId: parentOrderId,
        newOrderRequestId: savedNewOrderRequest._id,
        unavailableProducts: unavailableProducts,
      },
    });
  } catch (error) {
    console.error("[orderController.js][createPartialOrder] Error details:", {
      message: error.message,
      stack: error.stack,
      name: error.name,
    });

    // Return more specific error messages
    if (error.name === "ValidationError") {
      return res.status(400).json({
        error: "Validation error",
        details: error.message,
        field: error.path,
      });
    }

    if (error.name === "CastError") {
      return res.status(400).json({
        error: "Invalid data format",
        details: error.message,
      });
    }

    res.status(500).json({
      error: "Failed to create partial order",
      details: error.message,
    });
  }
};

// Get partial orders for a parent order
exports.getPartialOrders = async (req, res) => {
  try {
    const { parentOrderId } = req.params;

    if (!parentOrderId) {
      return res.status(400).json({ error: "Parent order ID is required" });
    }

    // Find all partial orders for this parent order
    const partialOrders = await Order.find({
      parentOrderId: parentOrderId,
      status: "PARTIALLY_ACCEPTED",
    })
      .populate("customerAddress", "fullName phone street city state pincode")
      .sort({ createdAt: 1 }); // Sort by creation time

    res.status(200).json({
      success: true,
      data: {
        partialOrders,
        parentOrderId,
      },
    });
  } catch (error) {
    console.error("[orderController.js][getPartialOrders]", error);
    res.status(500).json({ error: "Failed to get partial orders" });
  }
};

exports.getPaymentSummary = async (req, res) => {
  try {
    const restaurantId = req.restaurant._id;

    const result = await Order.aggregate([
      { $match: { restaurantId: restaurantId } },
      {
        $group: {
          _id: "$paymentStatus",
          totalAmount: { $sum: "$totalAmount" },
          count: { $sum: 1 },
        },
      },
    ]);

    const summary = {
      completedAmount: 0, completedCount: 0,
      refundedAmount: 0, refundedCount: 0,
      pendingAmount: 0, pendingCount: 0,
      failedAmount: 0, failedCount: 0,
    };

    result.forEach(({ _id, totalAmount, count }) => {
      const status = (_id || "").toUpperCase();
      if (status === "COMPLETED") { summary.completedAmount = totalAmount; summary.completedCount = count; }
      else if (status === "REFUNDED") { summary.refundedAmount = totalAmount; summary.refundedCount = count; }
      else if (status === "PENDING") { summary.pendingAmount = totalAmount; summary.pendingCount = count; }
      else if (status === "FAILED") { summary.failedAmount = totalAmount; summary.failedCount = count; }
    });

    return res.status(200).json(summary);
  } catch (error) {
    console.error("[getPaymentSummary]", error);
    return res.status(500).json({ error: "Failed to fetch payment summary" });
  }
};

exports.getPaymentSummaryByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId) return res.status(400).json({ message: "ownerId is required" });
    const Business = require("../models/businessModel");
    const business = await Business.findOne({ owner: ownerId });
    if (!business) return res.status(404).json({ message: "Business not found" });
    req.restaurant = business;
    return exports.getPaymentSummary({ ...req, restaurant: business }, res);
  } catch (error) {
    console.error("[getPaymentSummaryByAdmin]", error);
    res.status(500).json({ error: "Failed to get payment summary", message: error.message });
  }
};

exports.placeCustomRequestOrder = async (req, res) => {
  try {
    const {
      businessId,
      restaurantName,
      items = [],
      customerAddress,
      pickupPhoneNumber,
      customerName,
      orderType,
      paymentMethod = "COD",
      requestId,
      subtotalAmount = 0,
      deliveryCharge = 0,
      gstAmount = 0,
      totalAmount = 0,
      status = "REQUEST_PLACED",
      owner,
      notes,
      images = [],
    } = req.body;

    const userId = req.user.id;

    // Validate required fields
    if (!businessId || !restaurantName || !orderType) {
      return res.status(400).json({
        success: false,
        message: "Business ID, restaurant name, and order type are required",
      });
    }

    // If creating new customer request, owner (receiverId) is required
    if (!requestId && !owner) {
      return res.status(400).json({
        success: false,
        message:
          "Owner (receiverId) is required when creating a new customer request",
      });
    }

    // Verify the business exists
    const business = await Restaurant.findById(businessId);
    if (!business) {
      return res.status(404).json({
        success: false,
        message: "Business not found",
      });
    }

    // Validate customer address if provided (for both delivery and pickup)
    if (customerAddress) {
      const address = await CustomerAddress.findOne({
        _id: customerAddress,
        userId: userId,
      });
      if (!address) {
        return res.status(404).json({
          success: false,
          message: "Customer address not found",
        });
      }
    }

    let customerRequest;
    let finalRequestId = requestId;
    let imageUrls = Array.isArray(images) ? images : [];

    // Handle image uploads asynchronously to avoid blocking order creation
    let imageUploadPromise = Promise.resolve([]);

    if (req.files && req.files.length > 0) {
      // Start image uploads in background (non-blocking)
      imageUploadPromise = (async () => {
        try {
          const uploadPromises = req.files.map(async (file) => {
            try {
              const base64Data = `data:${file.mimetype
                };base64,${file.buffer.toString("base64")}`;
              const s3Key = await uploadBase64ImageToS3(base64Data);
              const s3Url = getS3ObjectUrl(s3Key);
              return s3Url;
            } catch (uploadError) {
              console.error(
                "[placeCustomRequestOrder] S3 upload failed for file:",
                file.originalname,
                uploadError
              );
              return null;
            }
          });

          // Wait for all uploads with timeout
          const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error("Image upload timeout")), 15000)
          );

          const uploadResults = await Promise.race([
            Promise.allSettled(uploadPromises),
            timeoutPromise,
          ]);

          const uploadedUrls = uploadResults
            .filter(
              (result) => result.status === "fulfilled" && result.value !== null
            )
            .map((result) => result.value);

          console.log(
            `[placeCustomRequestOrder] Successfully uploaded ${uploadedUrls.length}/${req.files.length} images`
          );
          return uploadedUrls;
        } catch (error) {
          console.error(
            "[placeCustomRequestOrder] Image upload process failed:",
            error
          );
          return [];
        }
      })();
    }

    // If requestId is provided, verify it exists and belongs to the user
    if (requestId) {
      customerRequest = await CustomerRequest.findOne({
        _id: requestId,
        senderId: userId,
      });

      if (!customerRequest) {
        return res.status(404).json({
          success: false,
          message: "Customer request not found",
        });
      }
    } else {
      // Create a new customer request if no requestId provided
      customerRequest = new CustomerRequest({
        orderId: null, // Will be set after order creation
        senderId: userId, // sender ID
        receiverId: owner, // receiver ID (business owner)
        text: notes || "Custom request order",
        images: imageUrls, // Start with existing images, will be updated later
        businessId: businessId,
        status: "sent",
      });

      const savedCustomerRequest = await customerRequest.save();
      finalRequestId = savedCustomerRequest._id;
      customerRequest = savedCustomerRequest;
    }

    // Create the order
    const order = new Order({
      user: userId,
      customerName: customerAddress?.fullName || customerName || "Customer",
      customerPhone: pickupPhoneNumber || customerAddress?.phone || 0,
      items: items, // Empty array for custom requests
      customerAddress: customerAddress || null,
      subtotalAmount: subtotalAmount,
      deliveryCharge: deliveryCharge,
      gstAmount: 0,
      gstPercentage: 0, // Set GST percentage to 0 for custom requests
      totalAmount: totalAmount,
      paymentMethod: paymentMethod,
      paymentStatus: "PENDING",
      status: status,
      restaurantId: businessId,
      restaurantName: restaurantName,
      restaurantDisplayName: business.displayName || {},
      orderType: orderType,
      deliveryTime: 0, // Default for custom requests
      requestId: finalRequestId,
    });

    const savedOrder = await order.save();

    // Update customer request with order ID if it was created
    if (!requestId && customerRequest) {
      customerRequest.orderId = savedOrder._id;
      await customerRequest.save();
    }

    // Function to emit socket events
    const emitSocketEvents = (finalImageUrls = []) => {
      const io = req.app.get("io");
      if (io) {
        io.emit("newOrder", {
          orderId: savedOrder._id,
          businessId: businessId,
          status: status,
          orderType: orderType,
          isCustomRequest: true,
          requestId: finalRequestId,
        });

        // Also emit customer request notification to business owner
        if (owner) {
          io.emit("newCustomerRequest", {
            requestId: finalRequestId,
            businessId: businessId,
            businessOwnerId: owner,
            customerId: userId,
            message: notes || "New custom request order",
            images: finalImageUrls,
            orderType: orderType,
            createdAt: new Date().toISOString(),
          });
        }
      }
    };

    // Update customer request with uploaded images and emit socket events
    if (req.files && req.files.length > 0) {
      console.log(
        `[placeCustomRequestOrder] Processing ${req.files.length} image uploads asynchronously`
      );
      imageUploadPromise
        .then(async (uploadedImageUrls) => {
          try {
            if (customerRequest && uploadedImageUrls.length > 0) {
              // Merge existing images with newly uploaded ones
              const allImages = [
                ...(customerRequest.images || []),
                ...uploadedImageUrls,
              ];
              customerRequest.images = allImages;
              await customerRequest.save();
              console.log(
                `[placeCustomRequestOrder] Updated customer request with ${uploadedImageUrls.length} uploaded images`
              );
              console.log(
                `[placeCustomRequestOrder] Emitting WebSocket event with ${allImages.length} total images`
              );

              // Emit socket events with images (only once after upload completes)
              emitSocketEvents(allImages);
            } else {
              console.log(
                `[placeCustomRequestOrder] No images uploaded, emitting WebSocket event without images`
              );
              emitSocketEvents();
            }
          } catch (error) {
            console.error(
              "[placeCustomRequestOrder] Failed to update customer request with images:",
              error
            );
            // Still emit socket events even if image update fails
            emitSocketEvents();
          }
        })
        .catch((error) => {
          console.error(
            "[placeCustomRequestOrder] Image upload promise failed:",
            error
          );
          // Still emit socket events even if image upload fails
          emitSocketEvents();
        });
    } else {
      // No images to upload, emit socket events immediately
      const existingImages = customerRequest?.images || [];
      console.log(
        `[placeCustomRequestOrder] No files to upload, emitting WebSocket event immediately with ${existingImages.length} existing images`
      );
      emitSocketEvents(existingImages);
    }

    res.status(201).json({
      success: true,
      message: "Custom request order placed successfully",
      order: savedOrder,
      requestId: finalRequestId,
      customerRequest: customerRequest,
    });
  } catch (error) {
    console.error("[orderController.js][placeCustomRequestOrder]", error);
    res.status(500).json({
      success: false,
      message: "Failed to place custom request order",
      error: error.message,
    });
  }
};
// ─────────────────────────────────────────────────────────────────
// BACK ORDER — 2 orders, combined billing, fulfilled + unfulfilled
// ─────────────────────────────────────────────────────────────────
exports.instoreBackOrder = async (req, res) => {
  try {
    const {
      items,               // ALL items (fulfilled + unfulfilled) with fulfilmentStatus tagged
      totalAmount,         // FULL order total (fulfilled + unfulfilled)
      subtotalAmount,
      paymentMethod,
      customerName,
      customerPhone,
      customerEmail,
      orderType = 'self-pickup',
      deliveryAddress,
      deliveryCharge = 0,
      customerType,
    } = req.body;

    const restaurantId = req.restaurant._id;
    const restaurantName = req.restaurant.name;

    if (!items?.length) {
      return res.status(400).json({ error: 'Order must contain items' });
    }

    // =========================
    // AUTO-REGISTER CUSTOMER FOR DELIVERY ORDERS
    // =========================
    const isDelivery = orderType === 'delivery';
    let orderedByUserId = req.user.id; // Default to business user

    if (isDelivery && customerEmail) {
      // For delivery orders with a customer email, auto-register customer if they don't exist
      const customerId = await getOrCreateCustomer(customerEmail, customerName, customerPhone);

      if (customerId) {
        orderedByUserId = customerId; // Use the customer ID for delivery orders
        console.log(`[instoreBackOrder] Using customer ID: ${customerId} for delivery order`);
      }
    }

    const fulfilledItems = items.filter(i => i.fulfilmentStatus === 'fulfilled');
    const unfulfilledItems = items.filter(i => i.fulfilmentStatus === 'unfulfilled');

    if (fulfilledItems.length === 0) {
      return res.status(400).json({ error: 'At least one fulfilled item is required for Back Order' });
    }

    // ── Stock validate + deduct fulfilled items only ──
    for (const item of fulfilledItems) {
      const menuItem = await Menu.findById(item.itemId);
      if (!menuItem) return res.status(404).json({ error: `Item ${item.name} not found` });

      if (item.loose) {
        await deductLooseStock(menuItem, item);
        continue;
      }

      const deductQty = item.deductQty != null ? Number(item.deductQty) : Number(item.quantity || 0);
      if (deductQty <= 0) continue;

      if (item.hasVariants && item.variantId) {
        const v = findMenuVariant(menuItem, item.variantId);
        if (!v) return res.status(400).json({ error: `Variant not found for ${item.name}` });
        if (v.quantity < deductQty) return res.status(400).json({ error: `Insufficient stock for ${item.name}` });

        // Use atomic update to prevent race conditions (consistent with placeOrder)
        const updateResult = await Menu.findByIdAndUpdate(
          menuItem._id,
          {
            $inc: {
              "variants.$[elem].quantity": -deductQty
            }
          },
          {
            arrayFilters: [{ "elem._id": v._id }],
            new: false,
            runValidators: false
          }
        );

        if (!updateResult) {
          return res.status(400).json({ error: `Failed to deduct stock for ${item.name}` });
        }

        // Recalculate parent quantity
        const freshMenuItem = await Menu.findById(menuItem._id);
        if (freshMenuItem) {
          const sumQty = (freshMenuItem.variants || []).reduce((a, b) => a + Number(b.quantity || 0), 0);
          const anyInStock = (freshMenuItem.variants || []).some((vv) => vv.inStock !== false && Number(vv.quantity || 0) > 0);
          freshMenuItem.quantity = sumQty;
          freshMenuItem.inStock = anyInStock;
          await freshMenuItem.save();
        }
        continue;
      }

      if (menuItem.quantity < deductQty) {
        return res.status(400).json({ error: `Insufficient stock for ${item.name}. Available: ${menuItem.quantity}` });
      }
      menuItem.quantity = Math.max(0, Number(menuItem.quantity || 0) - deductQty);
      menuItem.inStock = menuItem.quantity > 0;
      await menuItem.save({ validateBeforeSave: false });

    }

    const mapPaymentMethod = (method, isDeliveryFlag) => {
      const m = String(method || '').toUpperCase();
      if (m === 'COD' || m === 'CASH') return isDeliveryFlag ? 'DELIVERY_COD' : 'PICKUP_COD';
      if (['ONLINE', 'UPI', 'CARD'].includes(m)) return isDeliveryFlag ? 'DELIVERY_ONLINE' : 'PICKUP_ONLINE';
      return isDeliveryFlag ? 'DELIVERY_COD' : 'PICKUP_COD';
    };

    const finalSubtotal = subtotalAmount || totalAmount;
    const finalDeliveryCharge = isDelivery ? Number(deliveryCharge) || 0 : 0;
    const finalTotal = Number(totalAmount) || (finalSubtotal + finalDeliveryCharge);

    let finalDeliveryAddress = null;
    if (isDelivery && deliveryAddress) {
      const parts = [];
      if (deliveryAddress.street) parts.push(deliveryAddress.street);
      if (deliveryAddress.area) parts.push(deliveryAddress.area);
      if (deliveryAddress.city) parts.push(deliveryAddress.city);
      if (deliveryAddress.pincode) parts.push(`- ${deliveryAddress.pincode}`);
      finalDeliveryAddress = {
        ...deliveryAddress,
        fullAddress: deliveryAddress.fullAddress || parts.join(', '),
      };
    }

    // ── ORDER 1: Fulfilled leg ──
    const fulfilledOrder = new Order({
      user: orderedByUserId,
      items: fulfilledItems.map(item => ({
        itemId: item.itemId,
        name: item.name,
        quantity: item.quantity || 1,
        totalPrice: item.totalPrice,
        photos: normalizePhotos(item.photos),
        foodType: item.foodType || 'veg',
        loose: item.loose || false,
        unit: item.unit || null,
        unitValue: item.unitValue || item.quantityValue || null,
        quantityValue: item.quantityValue || item.unitValue || null,
        quantityLabel: item.quantityLabel || null,
        hasVariants: item.hasVariants || false,
        variantId: item.variantId || null,
        deductQty: item.deductQty || item.quantity,
        pricingType: item.pricingType || 'regular',
        offerId: item.offerId || null,
        lineTotal: lineTotal(item),
        unitPrice: item.totalPrice,
        meta: {
          loose: item.loose || false,
          unit: item.unit || null,
          unitValue: item.unitValue || item.quantityValue || null,
        },
        fulfilmentStatus: 'fulfilled',
        billedInLeg: 'primary',
      })),
      subtotalAmount: finalSubtotal,
      deliveryCharge: finalDeliveryCharge,
      totalAmount: finalTotal,
      paymentMethod: mapPaymentMethod(paymentMethod, isDelivery),
      paymentStatus: 'COMPLETED',
      status: isDelivery ? 'ACCEPTED' : 'INSTORE_ORDER',
      orderType: isDelivery ? 'delivery' : 'pickup',
      isDeliveryOrder: isDelivery,
      isInstoreOrder: true,
      deliveryAddress: finalDeliveryAddress,
      restaurantId,
      restaurantName,
      restaurantDisplayName: req.restaurant.displayName || {},
      customerName: customerName || 'Walk-in Customer',
      customerPhone: customerPhone?.toString().trim() || '',
      customerEmail: customerEmail?.toString().trim() || null,
      customerType: customerType || 'walkin',
      fulfilmentMode: 'back-order',
      fulfilmentLeg: 'primary',
      backOrderMeta: {
        totalItemsBackOrdered: unfulfilledItems.length,
        itemsDelivered: 0,
      },
      inventoryDeducted: true,
      inventoryDeductedAt: new Date(),
    });

    await fulfilledOrder.save();

    // ── ORDER 2: Unfulfilled leg (same billing = same totalAmount, zero new charge) ──
    const unfulfilledOrder = new Order({
      user: orderedByUserId,
      items: unfulfilledItems.map(item => ({
        itemId: item.itemId,
        name: item.name,
        quantity: item.quantity || 1,
        totalPrice: item.totalPrice,
        photos: normalizePhotos(item.photos),
        foodType: item.foodType || 'veg',
        loose: item.loose || false,
        unit: item.unit || null,
        unitValue: item.unitValue || item.quantityValue || null,
        quantityValue: item.quantityValue || item.unitValue || null,
        quantityLabel: item.quantityLabel || null,
        hasVariants: item.hasVariants || false,
        variantId: item.variantId || null,
        deductQty: 0, // not deducted yet
        pricingType: item.pricingType || 'regular',
        offerId: item.offerId || null,
        lineTotal: lineTotal(item),
        unitPrice: item.totalPrice,
        meta: {
          loose: item.loose || false,
          unit: item.unit || null,
          unitValue: item.unitValue || item.quantityValue || null,
        },
        fulfilmentStatus: 'unfulfilled',
        billedInLeg: 'primary', // already billed in first order
      })),
      subtotalAmount: 0,         // already billed in fulfilled order
      deliveryCharge: 0,
      totalAmount: 0,            // no second charge
      paymentMethod: mapPaymentMethod(paymentMethod, isDelivery),
      paymentStatus: 'COMPLETED', // already paid in fulfilled order
      status: 'BACK_ORDER_PENDING',
      orderType: isDelivery ? 'delivery' : 'pickup',
      isDeliveryOrder: isDelivery,
      isInstoreOrder: true,
      deliveryAddress: finalDeliveryAddress,
      restaurantId,
      restaurantName,
      restaurantDisplayName: req.restaurant.displayName || {},
      customerName: customerName || 'Walk-in Customer',
      customerPhone: customerPhone?.toString().trim() || '',
      customerEmail: customerEmail?.toString().trim() || null,
      customerType: customerType || 'walkin',
      fulfilmentMode: 'back-order',
      fulfilmentLeg: 'pending',
      parentOrderId: fulfilledOrder._id,
      pendingDispatchStatus: 'waiting-stock',
      inventoryDeducted: false,  // will deduct when stock arrives
    });

    await unfulfilledOrder.save();

    // Link child order to parent
    fulfilledOrder.childOrderIds = [unfulfilledOrder._id];
    await fulfilledOrder.save();

    // =========================
    // SEND TRACKING EMAILS FOR DELIVERY ORDERS
    // =========================
    if (isDelivery && customerEmail) {
      try {
        // Email 1: Fulfilled order
        const trackedFulfilledUrl = `${process.env.CUSTOMER_APP_URL}/track/${fulfilledOrder._id}?email=${encodeURIComponent(customerEmail)}`;
        await sendOrderTrackingEmail(customerEmail, fulfilledOrder, trackedFulfilledUrl);
        console.log(`[instoreBackOrder] Tracking email (fulfilled) sent to ${customerEmail} for order ${fulfilledOrder._id}`);

        // Email 2: Unfulfilled order
        const trackedUnfulfilledUrl = `${process.env.CUSTOMER_APP_URL}/track/${unfulfilledOrder._id}?email=${encodeURIComponent(customerEmail)}`;
        await sendOrderTrackingEmail(customerEmail, unfulfilledOrder, trackedUnfulfilledUrl);
        console.log(`[instoreBackOrder] Tracking email (unfulfilled) sent to ${customerEmail} for order ${unfulfilledOrder._id}`);
      } catch (emailError) {
        console.error('[instoreBackOrder] Tracking email failed:', emailError.message);
        // Don't fail the order creation if email fails
      }
    }

    // Emit socket for both
    const io = req.app.get('io');
    if (io) {
      io.emit('newOrder', fulfilledOrder);
      io.emit('newOrder', unfulfilledOrder);
    }

    return res.status(201).json({
      message: 'Back Order created successfully',
      fulfilledOrder,
      unfulfilledOrder,
    });

  } catch (error) {
    console.error('[instoreBackOrder] Error:', error);
    return res.status(500).json({ error: 'Failed to place back order', details: error.message });
  }
};
exports.instorePartialOrder = async (req, res) => {
  try {
    const {
      items,
      totalAmount,
      subtotalAmount,
      fullOrderSubtotal,    // total of all items (for reference)
      paymentMethod,
      customerName,
      customerPhone,
      customerEmail,
      orderType = 'self-pickup',
      deliveryAddress,
      deliveryCharge = 0,
      customerType,
    } = req.body;

    const restaurantId = req.restaurant._id;
    const restaurantName = req.restaurant.name;

    if (!items?.length) {
      return res.status(400).json({ error: 'Order must contain items' });
    }

    // =========================
    // AUTO-REGISTER CUSTOMER FOR DELIVERY ORDERS
    // =========================
    const isDelivery = orderType === 'delivery';
    let orderedByUserId = req.user.id; // Default to business user

    if (isDelivery && customerEmail) {
      // For delivery orders with a customer email, auto-register customer if they don't exist
      const customerId = await getOrCreateCustomer(customerEmail, customerName, customerPhone);

      if (customerId) {
        orderedByUserId = customerId; // Use the customer ID for delivery orders
        console.log(`[instorePartialOrder] Using customer ID: ${customerId} for delivery order`);
      }
    }

    const fulfilledItems = items.filter(i => i.fulfilmentStatus === 'fulfilled');
    const unfulfilledItems = items.filter(i => i.fulfilmentStatus === 'unfulfilled');

    if (fulfilledItems.length === 0) {
      return res.status(400).json({ error: 'At least one fulfilled item is required for Partial Order' });
    }

    // ── Stock validate + deduct fulfilled items only ──
    for (const item of fulfilledItems) {
      const menuItem = await Menu.findById(item.itemId);
      if (!menuItem) return res.status(404).json({ error: `Item ${item.name} not found` });

      if (item.loose) {
        await deductLooseStock(menuItem, item);
        continue;
      }

      const deductQty = item.deductQty != null ? Number(item.deductQty) : Number(item.quantity || 0);
      if (deductQty <= 0) continue;

      if (item.hasVariants && item.variantId) {
        const v = findMenuVariant(menuItem, item.variantId);
        if (!v) return res.status(400).json({ error: `Variant not found for ${item.name}` });
        if (v.quantity < deductQty) return res.status(400).json({ error: `Insufficient stock for ${item.name}` });

        // Use atomic update to prevent race conditions (consistent with placeOrder)
        const updateResult = await Menu.findByIdAndUpdate(
          menuItem._id,
          {
            $inc: {
              "variants.$[elem].quantity": -deductQty
            }
          },
          {
            arrayFilters: [{ "elem._id": v._id }],
            new: false,
            runValidators: false
          }
        );

        if (!updateResult) {
          return res.status(400).json({ error: `Failed to deduct stock for ${item.name}` });
        }

        // Recalculate parent quantity
        const freshMenuItem = await Menu.findById(menuItem._id);
        if (freshMenuItem) {
          const sumQty = (freshMenuItem.variants || []).reduce((a, b) => a + Number(b.quantity || 0), 0);
          const anyInStock = (freshMenuItem.variants || []).some((vv) => vv.inStock !== false && Number(vv.quantity || 0) > 0);
          freshMenuItem.quantity = sumQty;
          freshMenuItem.inStock = anyInStock;
          await freshMenuItem.save();
        }
        continue;
      }

      if (menuItem.quantity < deductQty) {
        return res.status(400).json({ error: `Insufficient stock for ${item.name}. Available: ${menuItem.quantity}` });
      }
      menuItem.quantity = Math.max(0, Number(menuItem.quantity || 0) - deductQty);
      menuItem.inStock = menuItem.quantity > 0;
      await menuItem.save({ validateBeforeSave: false });
    }

    const mapPaymentMethod = (method, isDeliveryFlag) => {
      const m = String(method || '').toUpperCase();
      if (m === 'COD' || m === 'CASH') return isDeliveryFlag ? 'DELIVERY_COD' : 'PICKUP_COD';
      if (['ONLINE', 'UPI', 'CARD'].includes(m)) return isDeliveryFlag ? 'DELIVERY_ONLINE' : 'PICKUP_ONLINE';
      return isDeliveryFlag ? 'DELIVERY_COD' : 'PICKUP_COD';
    };

    // Calculate separate subtotals for fulfilled and unfulfilled items
    const fulfilledSubtotal = fulfilledItems.reduce((s, it) => s + lineTotal(it), 0);
    const unfulfilledSubtotal = unfulfilledItems.reduce((s, it) => s + lineTotal(it), 0);

    const finalDeliveryCharge = isDelivery ? Number(deliveryCharge) || 0 : 0;
    const fulfilledTotal = fulfilledSubtotal + finalDeliveryCharge;
    const unfulfilledTotal = unfulfilledSubtotal; // No delivery charge for unfulfilled

    let finalDeliveryAddress = null;
    if (isDelivery && deliveryAddress) {
      const parts = [];
      if (deliveryAddress.street) parts.push(deliveryAddress.street);
      if (deliveryAddress.area) parts.push(deliveryAddress.area);
      if (deliveryAddress.city) parts.push(deliveryAddress.city);
      if (deliveryAddress.pincode) parts.push(`- ${deliveryAddress.pincode}`);
      finalDeliveryAddress = {
        ...deliveryAddress,
        fullAddress: deliveryAddress.fullAddress || parts.join(', '),
      };
    }

    // ── ORDER 1: Primary (fulfilled, billed now) ──
    const primaryOrder = new Order({
      user: orderedByUserId,
      items: fulfilledItems.map(item => ({
        itemId: item.itemId,
        name: item.name,
        quantity: item.quantity || 1,
        totalPrice: item.totalPrice,
        photos: normalizePhotos(item.photos),
        foodType: item.foodType || 'veg',
        loose: item.loose || false,
        unit: item.unit || null,
        unitValue: item.unitValue || item.quantityValue || null,
        quantityValue: item.quantityValue || item.unitValue || null,
        quantityLabel: item.quantityLabel || null,
        hasVariants: item.hasVariants || false,
        variantId: item.variantId || null,
        deductQty: item.deductQty || item.quantity,
        pricingType: item.pricingType || 'regular',
        offerId: item.offerId || null,
        lineTotal: lineTotal(item),
        unitPrice: item.totalPrice,
        meta: {
          loose: item.loose || false,
          unit: item.unit || null,
          unitValue: item.unitValue || item.quantityValue || null,
        },
        fulfilmentStatus: 'fulfilled',
        billedInLeg: 'primary',
      })),
      subtotalAmount: fulfilledSubtotal,
      deliveryCharge: finalDeliveryCharge,
      totalAmount: fulfilledTotal,
      paymentMethod: mapPaymentMethod(paymentMethod, isDelivery),
      paymentStatus: 'COMPLETED',
      status: isDelivery ? 'ACCEPTED' : 'INSTORE_ORDER',
      orderType: isDelivery ? 'delivery' : 'pickup',
      isDeliveryOrder: isDelivery,
      isInstoreOrder: true,
      deliveryAddress: finalDeliveryAddress,
      restaurantId,
      restaurantName,
      restaurantDisplayName: req.restaurant.displayName || {},
      customerName: customerName || 'Walk-in Customer',
      customerPhone: customerPhone?.toString().trim() || '',
      customerType: customerType || 'walkin',
      fulfilmentMode: 'partial-order',
      fulfilmentLeg: 'primary',
      inventoryDeducted: true,
      inventoryDeductedAt: new Date(),
      linkedOrderNote: `Split order - ${fulfilledItems.length} fulfilled, ${unfulfilledItems.length} pending`,
    });

    await primaryOrder.save();

    // ── ORDER 2: Pending sub-order (unfulfilled, separate billing) ──
    const pendingOrder = new Order({
      user: orderedByUserId,
      items: unfulfilledItems.map(item => ({
        itemId: item.itemId,
        name: item.name,
        quantity: item.quantity || 1,
        totalPrice: item.totalPrice,
        photos: normalizePhotos(item.photos),
        foodType: item.foodType || 'veg',
        loose: item.loose || false,
        unit: item.unit || null,
        unitValue: item.unitValue || item.quantityValue || null,
        quantityValue: item.quantityValue || item.unitValue || null,
        quantityLabel: item.quantityLabel || null,
        hasVariants: item.hasVariants || false,
        variantId: item.variantId || null,
        deductQty: 0,
        pricingType: item.pricingType || 'regular',
        offerId: item.offerId || null,
        lineTotal: lineTotal(item),
        unitPrice: item.totalPrice,
        meta: {
          loose: item.loose || false,
          unit: item.unit || null,
          unitValue: item.unitValue || item.quantityValue || null,
        },
        fulfilmentStatus: 'unfulfilled',
        billedInLeg: 'pending',
      })),
      subtotalAmount: unfulfilledSubtotal,
      deliveryCharge: 0,
      totalAmount: unfulfilledTotal,
      paymentMethod: mapPaymentMethod(paymentMethod, isDelivery),
      paymentStatus: 'PENDING',
      status: 'PARTIAL_ORDER_PENDING',
      orderType: isDelivery ? 'delivery' : 'pickup',
      isDeliveryOrder: isDelivery,
      isInstoreOrder: true,
      deliveryAddress: finalDeliveryAddress,
      restaurantId,
      restaurantName,
      restaurantDisplayName: req.restaurant.displayName || {},
      customerName: customerName || 'Walk-in Customer',
      customerPhone: customerPhone?.toString().trim() || '',
      customerType: customerType || 'walkin',
      fulfilmentMode: 'partial-order',
      fulfilmentLeg: 'pending',
      parentOrderId: primaryOrder._id,
      pendingDispatchStatus: 'waiting-stock',
      inventoryDeducted: false,
      linkedOrderNote: `Part of split order - Fulfilled items (${fulfilledItems.length}), Pending items (${unfulfilledItems.length})`,
    });

    await pendingOrder.save();

    // Link child order to parent
    primaryOrder.childOrderIds = [pendingOrder._id];
    await primaryOrder.save();

    // =========================
    // SEND TRACKING EMAILS FOR DELIVERY ORDERS
    // =========================
    if (isDelivery && customerEmail) {
      try {
        // Email 1: Primary (fulfilled) order
        const trackedPrimaryUrl = `${process.env.CUSTOMER_APP_URL}/track/${primaryOrder._id}?email=${encodeURIComponent(customerEmail)}`;
        await sendOrderTrackingEmail(customerEmail, primaryOrder, trackedPrimaryUrl);
        console.log(`[instorePartialOrder] Tracking email (primary) sent to ${customerEmail} for order ${primaryOrder._id}`);

        // Email 2: Pending order
        const trackedPendingUrl = `${process.env.CUSTOMER_APP_URL}/track/${pendingOrder._id}?email=${encodeURIComponent(customerEmail)}`;
        await sendOrderTrackingEmail(customerEmail, pendingOrder, trackedPendingUrl);
        console.log(`[instorePartialOrder] Tracking email (pending) sent to ${customerEmail} for order ${pendingOrder._id}`);
      } catch (emailError) {
        console.error('[instorePartialOrder] Tracking email failed:', emailError.message);
        // Don't fail the order creation if email fails
      }
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('newOrder', primaryOrder);
      io.emit('newOrder', pendingOrder);
    }

    return res.status(201).json({
      message: 'Partial Order created successfully',
      primaryOrder,
      pendingOrder,
    });

  } catch (error) {
    console.error('[instorePartialOrder] Error:', error);
    return res.status(500).json({ error: 'Failed to place partial order', details: error.message });
  }
};

