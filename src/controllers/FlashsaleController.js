const FlashSale = require("../models/FlashsaleModel");
const Menu = require("../models/menuModel");
const { ensureFullUrl } = require("../utils/awsS3");

// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────
const ok = (res, data, status = 200) => res.status(status).json({ success: true, ...data });
const err = (res, message, status = 400) => res.status(status).json({ success: false, message });

const formatFlashSaleImages = (data) => {
  if (!data) return data;
  if (Array.isArray(data)) return data.map(item => formatFlashSaleImages(item));
  
  if (data.image) data.image = ensureFullUrl(data.image);
  
  if (data.products && Array.isArray(data.products)) {
    data.products = data.products.map(p => {
      if (p.photos && Array.isArray(p.photos)) {
        p.photos = p.photos.map(photo => ensureFullUrl(photo));
      }
      return p;
    });
  }

  if (data.businessId && typeof data.businessId === 'object') {
    if (data.businessId.imageUrl) data.businessId.imageUrl = ensureFullUrl(data.businessId.imageUrl);
    if (data.businessId.logo) data.businessId.logo = ensureFullUrl(data.businessId.logo);
  }
  
  return data;
};

// ─────────────────────────────────────────────────────────────
// CREATE  POST /api/flash-sales
// Body: { name, description, image, minimumDiscount, startDate, endDate, status, isPublished? }
// ─────────────────────────────────────────────────────────────
exports.createFlashSale = async (req, res) => {
  try {
    const businessId = req.user.businessId; // set by auth middleware
    const {
      name, description, image, minimumDiscount,
      startDate, endDate, status, isPublished,
    } = req.body;

    if (!name || !minimumDiscount || !startDate || !endDate) {
      return err(res, "name, minimumDiscount, startDate and endDate are required");
    }

    const start = new Date(startDate);
    const end = new Date(endDate);
    if (end <= start) return err(res, "endDate must be after startDate");

    const sale = await FlashSale.create({
      businessId,
      name,
      description,
      image,
      minimumDiscount,
      startDate: start,
      endDate: end,
      status: status || "public",
      isPublished: !!isPublished,
    });

    return ok(res, { flashSale: sale }, 201);
  } catch (e) {
    console.error("[createFlashSale]", e);
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// LIST  GET /api/flash-sales
// Query: ?status=public&saleStatus=active&page=1&limit=10
// ─────────────────────────────────────────────────────────────
exports.listFlashSales = async (req, res) => {
  try {
    const businessId = req.user.businessId;
    const { status, saleStatus, page = 1, limit = 25 } = req.query;

    const filter = { businessId };
    if (status) filter.status = status;
    if (saleStatus) filter.saleStatus = saleStatus;

    const skip = (Number(page) - 1) * Number(limit);
    const total = await FlashSale.countDocuments(filter);
    const sales = await FlashSale.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(Number(limit))
      .lean();

    return ok(res, {
      flashSales: sales,
      pagination: { total, page: Number(page), limit: Number(limit), pages: Math.ceil(total / limit) },
    });
  } catch (e) {
    console.error("[listFlashSales]", e);
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// GET ONE  GET /api/flash-sales/:id
// ─────────────────────────────────────────────────────────────
exports.getFlashSale = async (req, res) => {
  try {
    const sale = await FlashSale.findOne({
      _id: req.params.id,
      businessId: req.user.businessId,
    }).lean();

    if (!sale) return err(res, "Flash sale not found", 404);
    return ok(res, { flashSale: sale });
  } catch (e) {
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// UPDATE  PUT /api/flash-sales/:id
// ─────────────────────────────────────────────────────────────
exports.updateFlashSale = async (req, res) => {
  try {
    const EDITABLE = ["name", "description", "image", "minimumDiscount", "startDate", "endDate", "status", "isPublished"];
    const updates = {};
    for (const key of EDITABLE) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }

    if (updates.startDate) updates.startDate = new Date(updates.startDate);
    if (updates.endDate) updates.endDate = new Date(updates.endDate);

    const sale = await FlashSale.findOneAndUpdate(
      { _id: req.params.id, businessId: req.user.businessId },
      { $set: updates },
      { new: true, runValidators: true }
    );

    if (!sale) return err(res, "Flash sale not found", 404);
    return ok(res, { flashSale: sale });
  } catch (e) {
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// DELETE  DELETE /api/flash-sales/:id
// ─────────────────────────────────────────────────────────────
exports.deleteFlashSale = async (req, res) => {
  try {
    const sale = await FlashSale.findOneAndDelete({
      _id: req.params.id,
      businessId: req.user.businessId,
    });
    if (!sale) return err(res, "Flash sale not found", 404);
    return ok(res, { message: "Flash sale deleted" });
  } catch (e) {
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// ADD PRODUCT  POST /api/flash-sales/:id/products
// Body: { menuItemId, salePrice?, discountPercentage?, stockLimit?, maxPerUser? }
// ─────────────────────────────────────────────────────────────
exports.addProduct = async (req, res) => {
  try {
    const sale = await FlashSale.findOne({
      _id: req.params.id,
      businessId: req.user.businessId,
    });
    if (!sale) return err(res, "Flash sale not found", 404);

    const { menuItemId, salePrice, discountPercentage, stockLimit, maxPerUser } = req.body;
    if (!menuItemId) return err(res, "menuItemId is required");

    // Fetch the menu item to snapshot the original price
    const menuItem = await Menu.findOne({
      _id: menuItemId,
      businessId: req.user.businessId,
    }).lean();
    if (!menuItem) return err(res, "Menu item not found", 404);

    // Validate discount
    const effectiveDiscount = discountPercentage ?? sale.minimumDiscount;
    if (effectiveDiscount < sale.minimumDiscount) {
      return err(
        res,
        `Discount must be at least ${sale.minimumDiscount}% (sale minimum)`
      );
    }

    sale.addProduct({
      menuItemId,
      name: menuItem.name,
      originalPrice: menuItem.totalPrice,
      salePrice: salePrice ?? null,
      discountPercentage: discountPercentage ?? null,
      stockLimit: stockLimit ?? null,
      maxPerUser: maxPerUser ?? null,
      photos: menuItem.photos,
    });

    await sale.save();
    return ok(res, { flashSale: sale });
  } catch (e) {
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// REMOVE PRODUCT  DELETE /api/flash-sales/:id/products/:menuItemId
// ─────────────────────────────────────────────────────────────
exports.removeProduct = async (req, res) => {
  try {
    const sale = await FlashSale.findOne({
      _id: req.params.id,
      businessId: req.user.businessId,
    });
    if (!sale) return err(res, "Flash sale not found", 404);

    sale.removeProduct(req.params.menuItemId);
    await sale.save();
    return ok(res, { flashSale: sale });
  } catch (e) {
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// TOGGLE PUBLISH  PATCH /api/flash-sales/:id/publish
// Body: { isPublished: true | false }
// ─────────────────────────────────────────────────────────────
exports.togglePublish = async (req, res) => {
  try {
    const sale = await FlashSale.findOne({
      _id: req.params.id,
      businessId: req.user.businessId,
    });
    if (!sale) return err(res, "Flash sale not found", 404);

    sale.isPublished = req.body.isPublished ?? !sale.isPublished;
    await sale.save();
    return ok(res, { isPublished: sale.isPublished, saleStatus: sale.saleStatus });
  } catch (e) {
    return err(res, e.message, 500);
  }
};

// ─────────────────────────────────────────────────────────────
// PUBLIC: active sales for customers  GET /api/flash-sales/active
// ─────────────────────────────────────────────────────────────
exports.getActiveSales = async (req, res) => {
  try {
    const { businessId } = req.query;

    const sales = await FlashSale.findActive(businessId);
    return ok(res, { flashSales: formatFlashSaleImages(sales) });
  } catch (e) {
    return err(res, e.message, 500);
  }
};