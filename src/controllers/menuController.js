const Menu = require('../models/menuModel');
const buildSearchKeys = require("../utils/buildSearchKeys");
const mongoose = require('mongoose');
const NodeCache = require("node-cache");
const responseCache = new NodeCache({ stdTTL: 300, checkperiod: 60 }); // 5 minutes cache
const {
  uploadBase64ImageToS3,
  getS3ObjectUrl,
  deleteS3Object,
  ensureFullUrl,
} = require('../utils/awsS3');
const Business = require('../models/businessModel');
const { convertCurrency } = require('../utils/currency');
const FlashSale = require('../models/FlashsaleModel');
const Category = require('../models/categoryModel');
const { clearCategoryCache } = require('./categoryController');

/* ------------------------------ Caching ------------------------------ */
const categoryListCache = new Map();
const CATEGORY_CACHE_TTL = 10 * 60 * 1000; // 10 minutes

const byBusinessTypeCache = new Map();
const BY_TYPE_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

const instoreMenuCache = new Map();

/**
 * Clears all menu-related caches.
 */
function clearAllMenuCaches() {
  categoryListCache.clear();
  byBusinessTypeCache.clear();
  responseCache.flushAll();
  instoreMenuCache.clear();
  console.log("♻️ All menu caches cleared");
}

/**
 * Returns Map<menuItemId_string, { salePrice, discountPercentage, originalPrice,
 *   flashSaleId, flashSaleName }> for the current active flash sale of a business.
 * Returns empty Map when no active sale exists.
 */
async function getActiveFlashPriceMap(businessId) {
  const now = new Date();
  const sale = await FlashSale.findOne({
    businessId,
    isPublished: true,
    startDate: { $lte: now },
    endDate: { $gte: now },
  }).lean();
  if (!sale) return new Map();

  const map = new Map();
  for (const prod of sale.products || []) {
    if (prod.isActive && prod.salePrice != null) {
      map.set(String(prod.menuItemId), {
        salePrice: prod.salePrice,
        discountPercentage: prod.discountPercentage,
        originalPrice: prod.originalPrice,
        flashSaleId: sale._id,
        flashSaleName: sale.name,
      });
    }
  }
  return map;
}

const formatProductPhotos = (data) => {
  if (!data) return data;
  if (Array.isArray(data)) {
    return data.map(item => formatProductPhotos(item));
  }

  // Handle nested items or categories arrays
  if (data.items && Array.isArray(data.items)) {
    data.items = data.items.map(item => formatProductPhotos(item));
  }
  if (data.categories && Array.isArray(data.categories)) {
    data.categories = data.categories.map(cat => {
      // Only format preview items within categories, don't mutate category metadata
      if (cat.previews && Array.isArray(cat.previews)) {
        cat.previews = cat.previews.map(item => formatProductPhotos(item));
      }
      return cat;
    });
  }

  // Ensure photos is an array
  if (data.photos) {
    if (Array.isArray(data.photos)) {
      data.photos = data.photos.map(p => typeof p === 'string' ? ensureFullUrl(p) : p).filter(p => typeof p === 'string');
    } else if (typeof data.photos === 'string') {
      data.photos = [ensureFullUrl(data.photos)];
    } else {
      data.photos = [];
    }
  } else {
    data.photos = [];
  }

  // Fallback image to first photo if missing or invalid
  if (typeof data.image !== 'string' || !data.image) {
    if (data.photos && data.photos.length > 0) {
      data.image = data.photos[0];
    } else {
      data.image = null;
    }
  }

  if (data.image && typeof data.image === 'string') {
    data.image = ensureFullUrl(data.image);
  }

  if (data.product) {
    data.product = formatProductPhotos(data.product);
  }
  return data;
};

/* ------------------------------ Master Business Config ------------------------------ */

const MASTER_BUSINESS_NAME = 'master business';
const INSTORE_PAGE_SIZE_DEFAULT = 40;
const INSTORE_CACHE_TTL_MS = 15 * 1000;

let MASTER_BUSINESS_ID = null;

async function getMasterBusinessId() {
  if (MASTER_BUSINESS_ID) return MASTER_BUSINESS_ID;

  const business = await Business.findOne({
    name: new RegExp(`^${MASTER_BUSINESS_NAME}$`, 'i'),
  }).select('_id');

  if (!business) {
    throw new Error(
      `Master business not found with name "${MASTER_BUSINESS_NAME}". Please check MASTER_BUSINESS_NAME or create this business.`
    );
  }

  MASTER_BUSINESS_ID = business._id;
  return MASTER_BUSINESS_ID;
}

/**
 * Gets or sets cached category aggregation results
 */
async function getCachedCategoryAggregation(businessType, businessIds, baseMatch, options = {}) {
  const includePreviews = options.includePreviews === true;
  const safeType = (businessType || "all").toString().toLowerCase().trim();
  const sortedIds = Array.isArray(businessIds) ? [...businessIds].sort().join(",") : "";
  const cacheKey = `${safeType}_${sortedIds}_${includePreviews ? "with-previews" : "meta-only"}`;
  const cached = categoryListCache.get(cacheKey);

  if (cached && (Date.now() - cached.timestamp < CATEGORY_CACHE_TTL)) {
    return cached.data;
  }

  const metadata = await Menu.aggregate([
    { $match: baseMatch },
    {
      $group: {
        _id: {
          category: "$category",
          subcategory: "$subcategory",
        },
        count: { $sum: 1 },
      },
    },
    {
      $group: {
        _id: "$_id.category",
        subcategories: {
          $push: {
            name: "$_id.subcategory",
            count: "$count",
          },
        },
        totalItems: { $sum: "$count" },
      },
    },
    {
      $project: {
        _id: 0,
        category: "$_id",
        totalItems: 1,
        subcategories: {
          $filter: {
            input: "$subcategories",
            as: "s",
            cond: { $ne: ["$$s.name", null] },
          },
        },
      },
    },
    { $sort: { category: 1 } },
  ]);

  if (metadata.length === 0) return [];

  if (!includePreviews) {
    categoryListCache.set(cacheKey, {
      data: metadata,
      timestamp: Date.now(),
    });
    return metadata;
  }

  const previewResults = await Promise.all(
    metadata.slice(0, 40).map(async (cat) => {
      try {
        const items = await Menu.find(
          { ...baseMatch, category: cat.category },
          {
            _id: 1,
            name: 1,
            category: 1,
            subcategory: 1,
            totalPrice: 1,
            salePrice: 1,
            photos: 1,
            businessId: 1,
            businessType: 1,
            inStock: 1,
            quantity: 1,
            productTags: 1,
          }
        )
          .sort({ createdAt: -1 })
          .limit(8)
          .lean();
        return { category: cat.category, items };
      } catch (err) {
        console.error(`Preview fetch failed for ${cat.category}:`, err);
        return { category: cat.category, items: [] };
      }
    })
  );

  const categoryAggregation = metadata.map((cat) => {
    const preview = previewResults.find((p) => p.category === cat.category);
    return {
      ...cat,
      previews: preview ? preview.items : [],
    };
  });

  categoryListCache.set(cacheKey, {
    data: categoryAggregation,
    timestamp: Date.now(),
  });

  return categoryAggregation;
}

/* ------------------------------ Helpers ------------------------------ */

const ALLOWED_BUSINESS_TYPES = ['restaurant', 'grocery', 'pharmacy', 'cloth', 'all'];

const BUSINESS_COUNTRY_EXPR = {
  $let: {
    vars: {
      addressCountryRaw: { $trim: { input: { $ifNull: ["$business.address.country", ""] } } },
      businessCountryRaw: { $trim: { input: { $ifNull: ["$business.country", ""] } } },
    },
    in: {
      $cond: [
        { $gt: [{ $strLenCP: "$$addressCountryRaw" }, 0] },
        "$$addressCountryRaw",
        {
          $cond: [
            { $gt: [{ $strLenCP: "$$businessCountryRaw" }, 0] },
            "$$businessCountryRaw",
            "india",
          ],
        },
      ],
    },
  },
};

const BUSINESS_COUNTRY_LOWER_EXPR = { $toLower: BUSINESS_COUNTRY_EXPR };

function extractBase64(data) {
  if (typeof data !== 'string') return data;
  return data;
}

const isAllCategory = (val) => {
  if (!val) return false;
  const s = String(val).trim().toLowerCase();
  return (
    s === 'all' ||
    s === '*' ||
    s === 'all_categories' ||
    s === 'allcategory' ||
    s === 'allcategories'
  );
};

function buildSortObject(sort) {
  let sortObj = {};
  if (sort && sort.includes(':')) {
    const [f, dir] = sort.split(':');
    sortObj[f] = dir === 'desc' ? -1 : 1;
  } else if (sort) {
    const field = sort.replace('-', '');
    sortObj[field] = sort.startsWith('-') ? -1 : 1;
  } else {
    sortObj = { name: 1 };
  }
  return sortObj;
}

function getBusinessTypeFromDoc(doc) {
  if (!doc) return 'all';
  return doc.type || doc.businessType || 'all';
}

function getInstoreCacheKey(scopeId, page, limit, q, category) {
  return `${scopeId}|${page}|${limit}|${q || ''}|${category || ''}`;
}

function getCachedInstoreResponse(key) {
  const cached = instoreMenuCache.get(key);
  if (!cached) return null;
  if (Date.now() - cached.ts > INSTORE_CACHE_TTL_MS) {
    instoreMenuCache.delete(key);
    return null;
  }
  return cached.data;
}

function setCachedInstoreResponse(key, data) {
  if (instoreMenuCache.size > 500) {
    const firstKey = instoreMenuCache.keys().next().value;
    instoreMenuCache.delete(firstKey);
  }
  instoreMenuCache.set(key, { ts: Date.now(), data });
}

const INSTORE_MENU_SELECT =
  '_id name category subcategory totalPrice salePrice discountPercentage quantity stock photos foodType loose unit customQuantityOptions hasVariants sellUnit tabletsSold stripsUsed variants.variantId variants._id variants.name variants.quantity variants.price variants.discountPercentage variants.hasAddons variants.options.optionId variants.options.name variants.options.price variants.options.isDefault';


/* ------------------------------ Variant / Attributes helpers ------------------------------ */

function normalizeAttributes(attrs) {
  if (!attrs) return {};
  let obj = attrs;

  if (attrs instanceof Map) {
    obj = Object.fromEntries(attrs.entries());
  }

  if (typeof obj === "string") {
    try { obj = JSON.parse(obj); } catch { obj = {}; }
  }

  if (typeof obj !== "object" || Array.isArray(obj)) return {};

  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k).trim().toLowerCase();
    if (!key) continue;
    out[key] = (v == null) ? "" : String(v).trim().toLowerCase();
  }
  return out;
}

/**
 * Normalize a single addon option object from request body
 */
function normalizeAddonOption(opt) {
  return {
    optionId: opt.optionId ? String(opt.optionId).trim() : undefined,
    name: String(opt.name || "").trim(),
    price: opt.price != null ? Number(opt.price) : 0,
    isDefault: Boolean(opt.isDefault),
  };
}

/**
 * Normalize a single portion object from request body
 */
// function normalizePortion(p) {
//   return {
//     portionId:   p.portionId ? String(p.portionId).trim() : undefined,
//     name:        String(p.name || "").trim(),
//     description: String(p.description || "").trim(),
//     price:       p.price != null ? Number(p.price) : undefined,
//     isDefault:   Boolean(p.isDefault),
//     options:     Array.isArray(p.options)
//       ? p.options.map(normalizeAddonOption)
//       : [],
//   };
// }

/**
 * Normalize variants array — now includes portions & addon options per variant
 */
function normalizeVariants(rawVariants) {
  if (!Array.isArray(rawVariants)) return [];

  return rawVariants.map((v) => {
    const attrs = normalizeAttributes(v.attributes);
    const options = Array.isArray(v.options) ? v.options.map(normalizeAddonOption) : [];

    return {
      variantId: v.variantId ? String(v.variantId).trim() : undefined,
      name: String(v.name || "").trim(),
      description: String(v.description || "").trim(),
      isDefault: typeof v.isDefault === "boolean" ? v.isDefault : false,
      attributes: attrs,
      image: v.image ? String(v.image).trim() : "",
      barcode: v.barcode ? String(v.barcode).trim() : undefined,
      quantity: v.quantity != null ? Number(v.quantity) : 0,
      inStock: typeof v.inStock === "boolean" ? v.inStock : true,
      price: v.price != null ? Number(v.price) : undefined,
      discountPercentage: v.discountPercentage != null ? Number(v.discountPercentage) : 0,
      options,
    };
  });
}

function attributesSignature(attrs) {
  const obj = normalizeAttributes(attrs);
  const keys = Object.keys(obj).sort();
  return keys.map((k) => `${k}=${obj[k]}`).join("|");
}

function findMatchingVariant(productDoc, selectedAttrs) {
  if (!productDoc?.hasVariants) return null;
  const wanted = attributesSignature(selectedAttrs);

  const variants = productDoc.variants || [];
  for (const v of variants) {
    const vAttrs =
      v?.attributes instanceof Map
        ? Object.fromEntries(v.attributes.entries())
        : (v?.attributes || {});
    if (attributesSignature(vAttrs) === wanted) return v;
  }
  return null;
}

function computeVariantsFields(body) {
  const normalized = normalizeVariants(body?.variants);
  const has = Boolean(body?.hasVariants) || (Array.isArray(normalized) && normalized.length > 0);
  return {
    hasVariants: has,
    variants: has ? normalized : [],
  };
}

/**
 * Find a variant inside a menu item by variantId.
 * Returns the variant subdoc or null.
 */
function findVariantById(item, variantId) {
  if (!item || !Array.isArray(item.variants)) return null;
  return item.variants.find((v) => v.variantId === variantId) || null;
}


async function pagedQuery({
  businessId,
  category,
  subcategory,
  page = 1,
  limit = 12,
  sort = 'name:asc',
  q,
  extraFilter = {},
}) {
  const pageNum = Math.max(parseInt(page) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(limit) || 12, 1), 50);

  const filter = { businessId, ...extraFilter };

  if (!isAllCategory(category)) {
    if (category) filter.category = category.toString().trim().toLowerCase();
    if (subcategory)
      filter.subcategory = subcategory.toString().trim().toLowerCase();
  }

  if (q && String(q).trim().length > 0) {
    filter.name = { $regex: String(q).trim(), $options: 'i' };
  }

  const sortObj = buildSortObject(sort);

  if (isAllCategory(category)) {
    const items = await Menu.find(filter).sort(sortObj).lean();
    const totalItems = items.length;
    return {
      success: true,
      data: {
        items,
        page: 1,
        limit: totalItems,
        totalItems,
        totalPages: 1,
        hasPrev: false,
        hasNext: false,
      },
    };
  }

  const [totalItems, items] = await Promise.all([
    Menu.countDocuments(filter),
    Menu.find(filter)
      .sort(sortObj)
      .skip((pageNum - 1) * pageSize)
      .limit(pageSize)
      .lean(),
  ]);

  const totalPages = Math.max(Math.ceil(totalItems / pageSize), 1);

  return {
    success: true,
    data: {
      items,
      page: pageNum,
      limit: pageSize,
      totalItems,
      totalPages,
      hasPrev: pageNum > 1,
      hasNext: pageNum < totalPages,
    },
  };
}

async function globalPagedQuery({
  category,
  subcategory,
  page = 1,
  limit = 12,
  sort = 'name:asc',
  q,
  extraFilter = {},
}) {
  const pageNum = Math.max(parseInt(page) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(limit) || 12, 1), 50);

  const filter = { ...extraFilter };

  if (!isAllCategory(category)) {
    if (category) filter.category = category.toString().trim().toLowerCase();
    if (subcategory)
      filter.subcategory = subcategory.toString().trim().toLowerCase();
  }

  if (q && String(q).trim().length > 0) {
    filter.name = { $regex: String(q).trim(), $options: 'i' };
  }

  const sortObj = buildSortObject(sort);

  if (isAllCategory(category)) {
    const items = await Menu.find(filter).sort(sortObj).lean();
    const totalItems = items.length;
    return {
      success: true,
      data: {
        items,
        page: 1,
        limit: totalItems,
        totalItems,
        totalPages: 1,
        hasPrev: false,
        hasNext: false,
      },
    };
  }

  const [totalItems, items] = await Promise.all([
    Menu.countDocuments(filter),
    Menu.find(filter)
      .sort(sortObj)
      .skip((pageNum - 1) * pageSize)
      .limit(pageSize)
      .lean(),
  ]);

  const totalPages = Math.max(Math.ceil(totalItems / pageSize), 1);

  return {
    success: true,
    data: {
      items,
      page: pageNum,
      limit: pageSize,
      totalItems,
      totalPages,
      hasPrev: pageNum > 1,
      hasNext: pageNum < totalPages,
    },
  };
}

/* ------------------------------ Public/Private paged list ------------------------------ */

const getMenuItemsPaged = async (req, res) => {
  try {
    const businessId = req.restaurant?._id;
    if (!businessId)
      return res.status(400).json({ message: 'Business ID is required' });

    const result = await pagedQuery({
      businessId,
      category: req.query.category,
      subcategory: req.query.subcategory,
      page: req.query.page,
      limit: req.query.limit,
      sort: req.query.sort,
      q: req.query.q,
    });

    const business = await Business.findById(businessId);
    const flashMap = await getActiveFlashPriceMap(businessId);

    result.data.items = result.data.items.map((item) => {
      const fd = flashMap.get(String(item._id));
      const priceSource = fd?.salePrice ?? (item.salePrice != null ? item.salePrice : item.totalPrice || item.price);
      const converted = convertCurrency(priceSource, business?.address?.country);

      return {
        ...item,
        displayPrice: converted.price,
        currency: converted.currency,
        flashSalePrice: fd?.salePrice ?? null,
        flashSaleDiscount: fd?.discountPercentage ?? null,
        flashSaleOriginalPrice: fd ? fd.originalPrice : null,
        flashSaleId: fd?.flashSaleId ?? null,
        flashSaleName: fd?.flashSaleName ?? null,
        isFlashSaleActive: !!fd,
      };
    });

    res.json(result);
  } catch (error) {
    console.error('[menuController.js][getMenuItemsPaged]', error);
    res.status(500).json({
      message: 'Error fetching paged items',
      error: error.message,
    });
  }
};

const getMenuItemsPagedPublic = async (req, res) => {
  try {
    const businessId = req.params.id;
    if (!businessId)
      return res.status(400).json({ message: 'Business ID is required' });

    const result = await pagedQuery({
      businessId,
      category: req.query.category,
      subcategory: req.query.subcategory,
      page: req.query.page,
      limit: req.query.limit,
      sort: req.query.sort,
      q: req.query.q,
    });

    const business = await Business.findById(businessId);
    const flashMap = await getActiveFlashPriceMap(businessId);

    result.data.items = result.data.items.map((item) => {
      const fd = flashMap.get(String(item._id));
      const priceSource = fd?.salePrice ?? (item.salePrice != null ? item.salePrice : item.totalPrice || item.price);
      const converted = convertCurrency(priceSource, business?.address?.country);

      return {
        ...item,
        displayPrice: converted.price,
        currency: converted.currency,
        flashSalePrice: fd?.salePrice ?? null,
        flashSaleDiscount: fd?.discountPercentage ?? null,
        flashSaleOriginalPrice: fd ? fd.originalPrice : null,
        flashSaleId: fd?.flashSaleId ?? null,
        flashSaleName: fd?.flashSaleName ?? null,
        isFlashSaleActive: !!fd,
      };
    });

    res.json(result);
  } catch (error) {
    console.error('[menuController.js][getMenuItemsPagedPublic]', error);
    res.status(500).json({
      message: 'Error fetching paged items (public)',
      error: error.message,
    });
  }
};

/* ------------------------------ MASTER INVENTORY ------------------------------ */

const getMasterInventory = async (req, res) => {
  try {
    const masterBusinessId = await getMasterBusinessId();

    const qBusinessTypeRaw = (req.query.businessType || "").toString().trim().toLowerCase();
    const storeBusinessTypeRaw = getBusinessTypeFromDoc(req.restaurant);

    let effectiveBusinessType = "all";
    if (qBusinessTypeRaw) {
      effectiveBusinessType = qBusinessTypeRaw;
    } else if (req.restaurant) {
      effectiveBusinessType = (storeBusinessTypeRaw || "all").toString().trim().toLowerCase();
    }

    if (!ALLOWED_BUSINESS_TYPES.includes(effectiveBusinessType)) {
      effectiveBusinessType = "all";
    }

    const extraFilter = {};

    if (qBusinessTypeRaw) {
      if (effectiveBusinessType !== "all") {
        extraFilter.businessType = effectiveBusinessType;
      }
    } else {
      if (req.restaurant && effectiveBusinessType !== "all") {
        extraFilter.businessType = effectiveBusinessType;
      }
    }

    const result = await pagedQuery({
      businessId: masterBusinessId,
      category: req.query.category,
      subcategory: req.query.subcategory,
      page: req.query.page,
      limit: req.query.limit,
      sort: req.query.sort || "name:asc",
      q: req.query.q,
      extraFilter,
    });

    return res.json(result);
  } catch (err) {
    console.error("getMasterInventory error:", err);
    res.status(500).json({
      success: false,
      message: "Server error loading master inventory",
      error: err.message,
    });
  }
};

const getMenuItemsByBusinessType = async (req, res) => {
  try {
    const {
      type,
      category,
      subcategory,
      page = 1,
      limit = 12,
      businessId: qBusinessId,
      q,
      sort,
      skipCategories,
      includeCategoryPreviews,
    } = req.query;

    // PERFORMANCE: Generate a unique cache key for this exact query
    const responseCacheKey = `business_type_${type}_${category}_${subcategory}_${page}_${limit}_${qBusinessId}_${q}_${sort}_${skipCategories}_${includeCategoryPreviews}`;
    const cachedResponse = responseCache.get(responseCacheKey);
    if (cachedResponse) {
      res.setHeader('Cache-Control', 'public, max-age=300'); // Tell browser to cache in memory for 5 mins
      return res.json(cachedResponse);
    }

    if (!type) {
      return res.status(400).json({
        success: false,
        message: "Business type is required",
      });
    }

    const pageNum = Math.max(+page, 1);
    const pageSize = Math.min(+limit || 8, 500);
    const skip = (pageNum - 1) * pageSize;
    const shouldSkipCategories = skipCategories === "true" || skipCategories === true;
    const shouldIncludeCategoryPreviews =
      includeCategoryPreviews === "true" || includeCategoryPreviews === true;

    // ── Resolve businessIds ──
    let businessIds = [];
    if (qBusinessId && mongoose.Types.ObjectId.isValid(qBusinessId)) {
      const bizFilter = { _id: qBusinessId, status: "published" };
      
      let biz = null;
      if (type && type !== "all" && type !== "undefined") {
        biz = await Business.findOne({ 
          ...bizFilter, 
          type: { $regex: new RegExp(`^${type}$`, "i") } 
        }, { _id: 1 }).lean();
      }
      
      if (!biz) {
        biz = await Business.findOne(bizFilter, { _id: 1 }).lean();
      }
      
      businessIds = biz ? [biz._id] : [];
    } else {
      const bizFilter = { status: "published", showToCustomers: { $ne: false } };
      if (type && type !== "all" && type !== "undefined") {
        bizFilter.type = { $regex: new RegExp(`^${type}$`, "i") };
      }

      const businesses = await Business.find(bizFilter, { _id: 1 }).lean();
      businessIds = businesses.map((b) => b._id);
    }

    if (!businessIds.length) {
      return res.json({
        success: true,
        data: { items: [], categories: [], totalItems: 0, totalPages: 1, hasMore: false },
      });
    }

    // ── Base match ─────────────────────────────────────────────────────────
    const baseMatch = {
      businessId: { $in: businessIds },
      status: { $ne: "deleted" },
    };

    const menuMatch = { ...baseMatch };
    if (category) menuMatch.category = category;
    if (subcategory) menuMatch.subcategory = subcategory;

    if (q && String(q).trim()) {
      const search = String(q).trim();
      menuMatch.$or = [
        { name: { $regex: search, $options: "i" } },
        { category: { $regex: search, $options: "i" } },
        { subcategory: { $regex: search, $options: "i" } },
      ];
    }

    let sortObj = { createdAt: -1 };
    if (sort === "price") sortObj = { totalPrice: 1 };
    if (sort === "-price") sortObj = { totalPrice: -1 };

    // PERFORMANCE: Use Promise.all to fetch categories, items, and count in parallel
    const [categoryAggregation, items, countArr] = await Promise.all([
      shouldSkipCategories
        ? []
        : getCachedCategoryAggregation(type, businessIds, baseMatch, {
          includePreviews: shouldIncludeCategoryPreviews,
        }),
      Menu.aggregate([
        { $match: menuMatch },
        { $sort: sortObj },
        { $skip: skip },
        { $limit: pageSize },
        {
          $lookup: {
            from: "businesses",
            localField: "businessId",
            foreignField: "_id",
            as: "business",
          },
        },
        { $unwind: "$business" },
        {
          $addFields: {
            businessName: "$business.name",
            businessType: "$business.type",
            businessCountry: BUSINESS_COUNTRY_EXPR,
            country: BUSINESS_COUNTRY_EXPR,
            currency: {
              $cond: {
                if: { $in: [BUSINESS_COUNTRY_LOWER_EXPR, ["usa", "us", "united states"]] },
                then: "USD",
                else: "INR"
              }
            },
          },
        },
        { $project: { business: 0 } },
      ]),
      Menu.aggregate([{ $match: menuMatch }, { $count: "total" }]),
    ]);

    const totalItems = countArr[0]?.total || 0;
    const totalPages = Math.max(Math.ceil(totalItems / pageSize), 1);
    const hasMore = pageNum < totalPages;

    const finalResponse = {
      success: true,
      data: formatProductPhotos({
        items,
        categories: categoryAggregation,
        page: pageNum,
        totalItems,
        totalPages,
        hasMore,
      }),
    };

    // Store in cache for 5 minutes
    responseCache.set(responseCacheKey, finalResponse);

    res.setHeader('Cache-Control', 'public, max-age=300');
    return res.json(finalResponse);
  } catch (err) {
    console.error("getMenuItemsByBusinessType error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

const getAllProductsPublic = async (req, res) => {
  try {
    const {
      page = 1,
      limit = 20,
      q,
      sort,
      category,
      subcategory,
      businessType,
    } = req.query;

    const pageNum = Math.max(Number(page) || 1, 1);
    const pageSize = Math.min(Math.max(Number(limit) || 24, 1), 200);
    const skip = (pageNum - 1) * pageSize;

    let businessFilter = { status: "published", showToCustomers: { $ne: false } };

    if (businessType && businessType !== "all") {
      businessFilter.type = businessType;
    }

    const businesses = await Business.find(businessFilter, { _id: 1 }).lean();

    if (!businesses.length) {
      return res.json({
        success: true,
        data: {
          items: [],
          page: pageNum,
          limit: pageSize,
          totalItems: 0,
          totalPages: 1,
          hasPrev: false,
          hasNext: false,
        },
      });
    }

    const businessIds = businesses.map((b) => b._id);

    const menuMatch = {
      businessId: { $in: businessIds },
    };

    if (category && !isAllCategory(category)) {
      menuMatch.category = category.toLowerCase();
    }
    if (subcategory) {
      menuMatch.subcategory = subcategory.toLowerCase();
    }

    if (q && String(q).trim().length > 0) {
      const searchTerm = String(q).trim();
      menuMatch.$or = [
        { name: { $regex: searchTerm, $options: "i" } },
        { description: { $regex: searchTerm, $options: "i" } },
        { category: { $regex: searchTerm, $options: "i" } },
        { subcategory: { $regex: searchTerm, $options: "i" } },
        { brand: { $regex: searchTerm, $options: "i" } },
        { searchKeys: { $regex: searchTerm, $options: "i" } },
      ];
    }

    let sortObj = { createdAt: -1 };
    if (sort) {
      switch (sort) {
        case "name:asc":
        case "name":
          sortObj = { name: 1 };
          break;
        case "name:desc":
        case "-name":
          sortObj = { name: -1 };
          break;
        case "price:asc":
        case "price":
        case "low-high":
          sortObj = { totalPrice: 1 };
          break;
        case "price:desc":
        case "-price":
        case "high-low":
          sortObj = { totalPrice: -1 };
          break;
        case "newest":
        case "-createdAt":
        case "new-arrivals":
          sortObj = { createdAt: -1 };
          break;
        case "oldest":
        case "createdAt":
          sortObj = { createdAt: 1 };
          break;
        case "hot-selling":
        case "popular":
          sortObj = { totalSold: -1 };
          break;
        default:
          sortObj = { createdAt: -1 };
      }
    }

    const [items, totalArr] = await Promise.all([
      Menu.aggregate([
        { $match: menuMatch },
        { $sort: sortObj },
        { $skip: skip },
        { $limit: pageSize },
        {
          $lookup: {
            from: "businesses",
            localField: "businessId",
            foreignField: "_id",
            as: "business",
          },
        },
        { $unwind: { path: "$business", preserveNullAndEmptyArrays: true } },
        {
          $addFields: {
            businessName: { $ifNull: ["$business.name", ""] },
            businessType: { $ifNull: ["$business.type", ""] },
            online: { $ifNull: ["$business.online", false] },
            operatingHours: { $ifNull: ["$business.operatingHours", null] },
            businessStatus: { $ifNull: ["$business.status", ""] },
            businessCountry: BUSINESS_COUNTRY_EXPR,
            country: BUSINESS_COUNTRY_EXPR,
            currency: {
              $cond: {
                if: { $in: [BUSINESS_COUNTRY_LOWER_EXPR, ["usa", "us", "united states"]] },
                then: "USD",
                else: "INR"
              }
            },
          },
        },
        { $project: { business: 0 } },
      ]).allowDiskUse(true),

      Menu.aggregate([{ $match: menuMatch }, { $count: "total" }]),
    ]);

    const totalItems = totalArr[0]?.total || 0;
    const totalPages = Math.max(Math.ceil(totalItems / pageSize), 1);

    return res.json({
      success: true,
      data: {
        items,
        page: pageNum,
        limit: pageSize,
        totalItems,
        totalPages,
        hasPrev: pageNum > 1,
        hasNext: pageNum < totalPages,
      },
    });
  } catch (err) {
    console.error("getAllProductsPublic error:", err);
    res.status(500).json({
      success: false,
      message: "Server error fetching all products",
      error: err.message,
    });
  }
};

const getSubcategoriesByBusinessType = async (req, res) => {
  try {
    const { type } = req.query;
    if (!type) {
      return res.json({ success: true, subcategories: [] });
    }

    const businesses = await Business.find(
      { type, status: "published", showToCustomers: { $ne: false } },
      { _id: 1 }
    ).lean();

    if (!businesses.length) {
      return res.json({ success: true, subcategories: [] });
    }

    const businessIds = businesses.map(b => b._id);

    const subcategories = await Menu.aggregate([
      {
        $match: {
          businessId: { $in: businessIds },
          category: { $exists: true, $ne: null, $ne: "" },
        },
      },
      {
        $project: {
          normalizedCategory: {
            $toLower: {
              $trim: { input: "$category" }
            },
          },
        },
      },
      {
        $group: {
          _id: "$normalizedCategory",
        },
      },
      {
        $sort: { _id: 1 },
      },
    ]);

    res.json({
      success: true,
      subcategories: subcategories.map(s => s._id),
    });
  } catch (err) {
    console.error("getSubcategoriesByType error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

const addItemFromMasterInventory = async (req, res) => {
  try {
    const businessId = req.restaurant?._id;
    if (!businessId) {
      return res.status(400).json({ message: 'Business ID is required' });
    }

    const masterBusinessId = await getMasterBusinessId();
    const storeBusinessType = getBusinessTypeFromDoc(req.restaurant);

    const { menuId } = req.body;
    if (!menuId) {
      return res
        .status(400)
        .json({ message: 'menuId (master product id) is required' });
    }

    const masterItem = await Menu.findOne({
      _id: menuId,
      businessId: masterBusinessId,
    }).lean();

    if (!masterItem) {
      return res.status(404).json({ message: 'Master item not found' });
    }

    const existing = await Menu.findOne({
      businessId,
      name: masterItem.name,
      category: masterItem.category,
      subcategory: masterItem.subcategory,
      unit: masterItem.unit,
    }).lean();

    if (existing) {
      return res.json({
        success: false,
        message: 'Item already exists in your inventory',
      });
    }

    const overrides = req.body || {};

    const {
      _id,
      businessId: masterBizId,
      createdAt,
      updatedAt,
      __v,
      ...rest
    } = masterItem;

    const newItemData = {
      ...rest,
      totalPrice:
        overrides.totalPrice != null
          ? Number(overrides.totalPrice)
          : rest.totalPrice,
      discountPercentage:
        overrides.discountPercentage != null
          ? Number(overrides.discountPercentage)
          : rest.discountPercentage || 0,
      inStock:
        typeof overrides.inStock === 'boolean'
          ? overrides.inStock
          : rest.inStock ?? true,
      quantity:
        overrides.quantity != null
          ? Number(overrides.quantity)
          : rest.quantity ?? 100,
      loose:
        typeof overrides.loose === 'boolean'
          ? overrides.loose
          : rest.loose ?? false,

      customQuantityOptions:
        typeof overrides.customQuantityOptions === 'string'
          ? overrides.customQuantityOptions
            .split(',')
            .map((v) => Number(v.trim()))
            .filter((v) => !Number.isNaN(v) && v > 0)
          : rest.customQuantityOptions,

      expiryDate: overrides.expiryDate || rest.expiryDate || null,
      storageZone: overrides.storageZone || rest.storageZone || 'general',
      rack: overrides.rack ?? rest.rack,
      shelf: overrides.shelf ?? rest.shelf,
      bin: overrides.bin ?? rest.bin,
      batchNumber: overrides.batchNumber ?? rest.batchNumber,
      requiresPrescription:
        typeof overrides.requiresPrescription === 'boolean'
          ? overrides.requiresPrescription
          : rest.requiresPrescription ?? false,

      category: (overrides.category || rest.category || 'uncategorized')
        .toString()
        .trim()
        .toLowerCase(),
      subcategory: (overrides.subcategory || rest.subcategory || 'general')
        .toString()
        .trim()
        .toLowerCase(),

      businessId,
      businessType: storeBusinessType || 'all',
      hasVariants: !!rest.hasVariants,
      variants: normalizeVariants(overrides.variants ?? rest.variants),
    };

    const created = await Menu.create(newItemData);

    const io = req.app.get('io');
    if (io) {
      io.emit('menuUpdated', {
        businessId,
        menuItem: created,
      });
    }

    clearAllMenuCaches();

    res.status(201).json({
      success: true,
      data: created,
    });
  } catch (error) {
    console.error('[menuController.js][addItemFromMasterInventory]', error);
    res.status(500).json({
      success: false,
      message: 'Failed to add item from master inventory',
      error: error.message,
    });
  }
};

const resolveVariantForProduct = async (req, res) => {
  try {
    const businessId = req.params.businessId || req.restaurant?._id;
    const productId = req.params.id;

    const product = await Menu.findOne(
      businessId ? { _id: productId, businessId } : { _id: productId }
    ).lean();

    if (!product) return res.status(404).json({ message: "Product not found" });

    if (!product.hasVariants) {
      return res.json({
        success: true,
        product,
        resolved: {
          price: product.totalPrice,
          quantity: product.quantity,
          inStock: product.inStock,
          discountPercentage: product.discountPercentage || 0,
        },
      });
    }

    const selectedAttrs = { ...req.query };
    delete selectedAttrs.page;
    delete selectedAttrs.limit;
    delete selectedAttrs.sort;
    delete selectedAttrs.q;

    const match = findMatchingVariant(product, selectedAttrs);

    if (!match) {
      return res.json({
        success: true,
        product,
        resolved: null,
        message: "No matching variant for selected attributes",
      });
    }

    return res.json({
      success: true,
      product,
      resolved: {
        variantId: match.variantId,
        name: match.name || "",
        description: match.description || "",
        isDefault: match.isDefault || false,
        image: match.image || "",
        attributes: match.attributes,
        barcode: match.barcode,
        price: match.price,
        quantity: match.quantity,
        inStock: match.inStock,
        discountPercentage: match.discountPercentage || 0,
        hasAddons: match.hasAddons || false,
        options: match.options || [],
      },
    });
  } catch (err) {
    console.error("[resolveVariantForProduct]", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/* ------------------------------ Category-wise pagination ------------------------------ */

async function categoryPagedQuery({ businessId, page = 1, limit = 3 }) {
  const pageNum = Math.max(parseInt(page) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(limit) || 3, 1), 10);

  try {
    const totalItems = await Menu.countDocuments({ businessId });

    const categories = await Menu.aggregate([
      { $match: { businessId } },
      {
        $group: {
          _id: '$category',
          itemCount: { $sum: 1 },
          subcategories: { $addToSet: '$subcategory' },
        },
      },
      { $sort: { _id: 1 } },
    ]);

    const totalCategories = categories.length;
    const totalPages = Math.max(Math.ceil(totalCategories / pageSize), 1);
    const startIndex = (pageNum - 1) * pageSize;
    const endIndex = Math.min(startIndex + pageSize, totalCategories);

    const paginatedCategories = categories.slice(startIndex, endIndex);

    const categoriesWithItems = await Promise.all(
      paginatedCategories.map(async (cat) => {
        const items = await Menu.find({
          businessId,
          category: cat._id,
        })
          .sort({ name: 1 })
          .limit(10)
          .lean();

        const subcategories = {};
        items.forEach((item) => {
          const subcat = item.subcategory || 'general';
          if (!subcategories[subcat]) subcategories[subcat] = [];
          subcategories[subcat].push(item);
        });

        return {
          category: cat._id,
          subcategories: Object.entries(subcategories).map(
            ([subcategory, items]) => ({
              subcategory,
              items,
            })
          ),
        };
      })
    );

    return {
      success: true,
      data: {
        categories: categoriesWithItems,
        page: pageNum,
        limit: pageSize,
        totalCategories,
        totalPages,
        hasPrev: pageNum > 1,
        hasNext: pageNum < totalPages,
      },
    };
  } catch (error) {
    console.error('[categoryPagedQuery] Error:', error);
    throw error;
  }
}

const getCategoriesPagedPublic = async (req, res) => {
  try {
    const businessId = req.params.id;
    if (!businessId)
      return res.status(400).json({ message: 'Business ID is required' });

    console.log('[getCategoriesPagedPublic] Request params:', {
      businessId,
      page: req.query.page,
      limit: req.query.limit,
    });

    let businessObjectId = businessId;
    if (businessId.match(/^[0-9a-fA-F]{24}$/)) {
      businessObjectId = new mongoose.Types.ObjectId(businessId);
    }

    const result = await categoryPagedQuery({
      businessId: businessObjectId,
      page: req.query.page,
      limit: req.query.limit,
    });

    console.log('[getCategoriesPagedPublic] Result:', {
      success: result.success,
      categoriesCount: result.data?.categories?.length || 0,
      totalCategories: result.data?.totalCategories || 0,
      page: result.data?.page || 0,
      limit: result.data?.limit || 0,
    });

    const business = await Business.findById(businessObjectId);
    const flashMap = await getActiveFlashPriceMap(businessObjectId);

    result.data.categories = result.data.categories.map((cat) => {
      const updatedSubcats = cat.subcategories.map((sub) => {
        const updatedItems = sub.items.map((item) => {
          const fd = flashMap.get(String(item._id));
          const priceSource = fd?.salePrice ?? (item.salePrice != null ? item.salePrice : item.totalPrice || item.price);
          const converted = convertCurrency(priceSource, business?.address?.country);

          return {
            ...item,
            displayPrice: converted.price,
            currency: converted.currency,
            flashSalePrice: fd?.salePrice ?? null,
            flashSaleDiscount: fd?.discountPercentage ?? null,
            flashSaleOriginalPrice: fd ? fd.originalPrice : null,
            flashSaleId: fd?.flashSaleId ?? null,
            isFlashSaleActive: !!fd,
          };
        });

        return {
          ...sub,
          items: updatedItems,
        };
      });

      return {
        ...cat,
        subcategories: updatedSubcats,
      };
    });

    res.json(result);
  } catch (error) {
    console.error('[menuController.js][getCategoriesPagedPublic]', error);
    res.status(500).json({
      message: 'Error fetching paged categories',
      error: error.message,
    });
  }
};

/* ------------------------------ Category-specific list ------------------------------ */

async function categoryItemsPagedQuery({
  businessId,
  category,
  subcategory = null,
  page = 1,
  limit = 12,
}) {
  const pageNum = Math.max(parseInt(page) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(limit) || 12, 1), 50);

  try {
    if (isAllCategory(category)) {
      const items = await Menu.find({ businessId }).sort({ name: 1 }).lean();
      const totalItems = items.length;

      return {
        success: true,
        data: {
          items,
          page: 1,
          limit: totalItems,
          totalItems,
          totalPages: 1,
          hasPrev: false,
          hasNext: false,
        },
      };
    }

    const filter = { businessId, category: category.toLowerCase() };
    if (subcategory) filter.subcategory = subcategory.toLowerCase();

    console.log('[categoryItemsPagedQuery] Filter:', filter);
    console.log('[categoryItemsPagedQuery] Pagination:', { pageNum, pageSize });

    const [totalItems, items] = await Promise.all([
      Menu.countDocuments(filter),
      Menu.find(filter)
        .sort({ name: 1 })
        .skip((pageNum - 1) * pageSize)
        .limit(pageSize)
        .lean(),
    ]);

    console.log('[categoryItemsPagedQuery] Query results:', {
      totalItems,
      itemsFound: items.length,
      firstItem: items[0]?.name || 'No items',
    });

    const totalPages = Math.max(Math.ceil(totalItems / pageSize), 1);

    return {
      success: true,
      data: {
        items,
        page: pageNum,
        limit: pageSize,
        totalItems,
        totalPages,
        hasPrev: pageNum > 1,
        hasNext: pageNum < totalPages,
      },
    };
  } catch (error) {
    console.error('[categoryItemsPagedQuery] Error:', error);
    throw error;
  }
}

const getCategoryItemsPagedPublic = async (req, res) => {
  try {
    const businessId = req.params.id;
    const category = req.params.category;
    const subcategory = req.query.subcategory;

    console.log('[getCategoryItemsPagedPublic] Request params:', {
      businessId,
      category,
      subcategory,
      page: req.query.page,
      limit: req.query.limit,
    });

    if (!businessId)
      return res.status(400).json({ message: 'Business ID is required' });
    if (!category)
      return res.status(400).json({ message: 'Category is required' });

    let businessObjectId = businessId;
    if (businessId.match(/^[0-9a-fA-F]{24}$/)) {
      businessObjectId = new mongoose.Types.ObjectId(businessId);
    }

    const result = await categoryItemsPagedQuery({
      businessId: businessObjectId,
      category,
      subcategory,
      page: req.query.page,
      limit: req.query.limit,
    });

    console.log('[getCategoryItemsPagedPublic] Result:', {
      success: result.success,
      itemsCount: result.data?.items?.length || 0,
      totalItems: result.data?.totalItems || 0,
      page: result.data?.page || 0,
      limit: result.data?.limit || 0,
    });

    const business = await Business.findById(businessObjectId);
    const flashMap = await getActiveFlashPriceMap(businessObjectId);

    result.data.items = result.data.items.map((item) => {
      const fd = flashMap.get(String(item._id));
      const priceSource = fd?.salePrice ?? (item.salePrice != null ? item.salePrice : item.totalPrice || item.price);
      const converted = convertCurrency(priceSource, business?.address?.country);

      return {
        ...item,
        displayPrice: converted.price,
        currency: converted.currency,
        flashSalePrice: fd?.salePrice ?? null,
        flashSaleDiscount: fd?.discountPercentage ?? null,
        flashSaleOriginalPrice: fd ? fd.originalPrice : null,
        flashSaleId: fd?.flashSaleId ?? null,
        isFlashSaleActive: !!fd,
      };
    });

    res.json(result);
  } catch (error) {
    console.error('[menuController.js][getCategoryItemsPagedPublic]', error);
    res.status(500).json({
      message: 'Error fetching category items',
      error: error.message,
    });
  }
};

/* ------------------------------ Existing endpoints ------------------------------ */

const getAllMenuItems = async (req, res) => {
  try {
    const menuItems = await Menu.find({ businessId: req.restaurant._id });
    const grouped = {};
    menuItems.forEach((item) => {
      const category = item.category || 'uncategorized';
      const subcategory = item.subcategory || 'general';
      if (!grouped[category]) grouped[category] = {};
      if (!grouped[category][subcategory]) grouped[category][subcategory] = [];
      grouped[category][subcategory].push(item);
    });

    const entries = Object.entries(grouped);
    const uncategorizedIndex = entries.findIndex(
      ([category]) => category === 'uncategorized'
    );
    let orderedEntries = entries;
    if (uncategorizedIndex !== -1) {
      const [uncategorized] = entries.splice(uncategorizedIndex, 1);
      orderedEntries = [uncategorized, ...entries];
    }
    const result = orderedEntries.map(([category, subcats]) => ({
      category,
      subcategories: Object.entries(subcats).map(([subcategory, items]) => ({
        subcategory,
        items,
      })),
    }));
    res.json(result);
  } catch (error) {
    console.error('[menuController.js][getAllMenuItems]', error);
    console.trace('[menuController.js][getAllMenuItems] Stack trace:');
    res.status(500).json({
      message: 'Error fetching menu items',
      error: error.message,
    });
  }
};

const getAllMenuItemsOfPublic = async (req, res) => {
  try {
    const businessId = req.params.id;

    const business = await Business.findById(businessId);
    const menuItems = await Menu.find({ businessId }).lean();
    const flashMap = await getActiveFlashPriceMap(businessId);

    const grouped = {};
    menuItems.forEach((item) => {
      const category = item.category || 'uncategorized';
      const subcategory = item.subcategory || 'general';
      if (!grouped[category]) grouped[category] = {};
      if (!grouped[category][subcategory]) grouped[category][subcategory] = [];

      const fd = flashMap.get(String(item._id));
      const priceSource = fd?.salePrice ?? (item.salePrice != null ? item.salePrice : item.totalPrice || item.price);
      const converted = convertCurrency(priceSource, business?.address?.country);

      grouped[category][subcategory].push({
        ...item,
        displayPrice: converted.price,
        currency: converted.currency,
        flashSalePrice: fd?.salePrice ?? null,
        flashSaleDiscount: fd?.discountPercentage ?? null,
        flashSaleOriginalPrice: fd ? fd.originalPrice : null,
        flashSaleId: fd?.flashSaleId ?? null,
        isFlashSaleActive: !!fd,
      });
    });

    const entries = Object.entries(grouped);
    const uncategorizedIndex = entries.findIndex(
      ([category]) => category === 'uncategorized'
    );
    let orderedEntries = entries;
    if (uncategorizedIndex !== -1) {
      const [uncategorized] = entries.splice(uncategorizedIndex, 1);
      orderedEntries = [uncategorized, ...entries];
    }
    const result = orderedEntries.map(([category, subcats]) => ({
      category,
      subcategories: Object.entries(subcats).map(([subcategory, items]) => ({
        subcategory,
        items,
      })),
    }));
    res.json(result);
  } catch (error) {
    console.error('[menuController.js][getAllMenuItemsOfPublic]', error);
    console.trace('[menuController.js][getAllMenuItemsOfPublic] Stack trace:');
    res.status(500).json({ message: error.message });
  }
};

const getAllMenuItemsInstore = async (req, res) => {
  try {
    const businessId = req.restaurant._id;
    if (!businessId) {
      return res.status(400).json({ message: 'Business ID is required' });
    }

    const pageNum = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.limit, 10) || INSTORE_PAGE_SIZE_DEFAULT, 1), 100);
    const q = String(req.query.q || '').trim();
    const category = String(req.query.category || '').trim().toLowerCase();
    const cacheKey = getInstoreCacheKey(String(businessId), pageNum, pageSize, q, category);
    const cached = getCachedInstoreResponse(cacheKey);
    if (cached) {
      return res.json(cached);
    }

    const filter = { businessId };
    if (category) {
      filter.category = category;
    }
    if (q) {
      const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { name: regex },
        { category: regex },
        { subcategory: regex },
      ];
    }

    const shouldIncludeCategoryCounts = pageNum === 1 && !q && !category;

    const [totalItems, menuItems, categoryRows] = await Promise.all([
      Menu.countDocuments(filter),
      Menu.find(filter)
        .select(INSTORE_MENU_SELECT)
        .slice('photos', 1)
        .sort({ name: 1 })
        .skip((pageNum - 1) * pageSize)
        .limit(pageSize)
        .lean({ virtuals: true }),
      shouldIncludeCategoryCounts
        ? Menu.aggregate([
          { $match: { businessId } },
          {
            $group: {
              _id: { $ifNull: ['$category', 'uncategorized'] },
              count: { $sum: 1 },
            },
          },
          { $sort: { count: -1, _id: 1 } },
        ])
        : Promise.resolve([]),
    ]);

    const totalPages = Math.max(Math.ceil(totalItems / pageSize), 1);

    const payload = {
      menu: menuItems,
      pagination: {
        page: pageNum,
        limit: pageSize,
        totalItems,
        totalPages,
        hasNext: pageNum < totalPages,
        hasPrev: pageNum > 1,
      },
      categories: categoryRows.map((row) => ({
        key: row._id || 'uncategorized',
        originalValue: row._id || 'uncategorized',
        count: row.count,
      })),
    };
    setCachedInstoreResponse(cacheKey, payload);
    res.json(payload);
  } catch (error) {
    console.error('[menuController.js][getAllMenuItemsInstore]', error);
    console.trace('[menuController.js][getAllMenuItemsInstore] Stack trace:');
    res.status(500).json({
      message: 'Error fetching menu items',
      error: error.message,
    });
  }
};

const getMenuItem = async (req, res) => {
  try {
    const item = await Menu.findOne({
      _id: req.params.id,
      businessId: req.restaurant._id,
    });
    if (!item) return res.status(404).json({ message: 'Menu item not found' });

    const flashMap = await getActiveFlashPriceMap(req.restaurant._id);
    const fd = flashMap.get(String(item._id));

    res.json({
      ...item.toObject(),
      flashSalePrice: fd?.salePrice ?? null,
      flashSaleDiscount: fd?.discountPercentage ?? null,
      flashSaleOriginalPrice: fd ? fd.originalPrice : null,
      flashSaleId: fd?.flashSaleId ?? null,
      isFlashSaleActive: !!fd,
    });
  } catch (error) {
    console.error('[menuController.js][getMenuItem]', error);
    console.trace('[menuController.js][getMenuItem] Stack trace:');
    res.status(500).json({ message: error.message });
  }
};

const getMenuItemPublicById = async (req, res) => {
  try {
    const { businessId, id } = req.params;

    const item = await Menu.findOne({ _id: id, businessId }).lean();

    if (!item) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    const business = await Business.findById(businessId).lean();
    const converted = convertCurrency(
      item.salePrice != null ? item.salePrice : item.totalPrice || item.price,
      business?.address?.country
    );

    return res.json({
      success: true,
      item: {
        ...item,
        displayPrice: converted.price,
        currency: converted.currency,
      },
    });
  } catch (err) {
    console.error("getMenuItemPublicById error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};


/* ------------------------------ Create / Bulk Create ------------------------------ */

const createMenuItem = async (req, res) => {
  try {
    if (req.body.discountPercentage !== undefined) {
      const discount = parseFloat(req.body.discountPercentage);
      if (isNaN(discount)) {
        return res
          .status(400)
          .json({ message: 'Discount must be a number' });
      }
      if (discount < 0 || discount > 100) {
        return res
          .status(400)
          .json({ message: 'Discount must be between 0-100%' });
      }
    }

    const category = (req.body.category || 'uncategorized')
      .toString()
      .trim()
      .toLowerCase();
    const subcategory = (req.body.subcategory || 'general')
      .toString()
      .trim()
      .toLowerCase();

    let photoUrl = null;
    if (
      req.body.photos &&
      typeof req.body.photos === 'string' &&
      !req.body.photos.startsWith('http')
    ) {
      const base64 = extractBase64(req.body.photos);
      if (base64 && base64.length > 0) {
        const { saveBase64ImageLocally } = require('../utils/awsS3');
        photoUrl = await saveBase64ImageLocally(base64, 'menu');
      }
    }

    const creatorBusinessId = req.restaurant._id;
    const creatorBusinessType = getBusinessTypeFromDoc(req.restaurant);
    const masterBusinessId = await getMasterBusinessId();

    /* --- CATEGORY SYNC LOGIC --- */
    if (category !== 'uncategorized') {
      const categoryKey = category.replace(/\s+/g, '-');
      const catBusinessType = creatorBusinessType || 'all';

      // Check and update/insert Category in 'categories' collection
      await Category.findOneAndUpdate(
        { key: categoryKey, businessType: catBusinessType },
        {
          $setOnInsert: {
            name: (req.body.category || category).toString().trim(),
            isCustom: true
          }
        },
        { upsert: true }
      );
      // Clear dropdown cache so the new category appears immediately
      clearCategoryCache(catBusinessType);
    }
    /* --- END CATEGORY SYNC --- */

    const { hasVariants, variants } = computeVariantsFields(req.body);

    const searchKeys = await buildSearchKeys(req.body.name || "");

    const commonData = {
      ...req.body,
      photos: photoUrl,
      category,
      subcategory,
      discountPercentage: req.body.discountPercentage || 0,
      businessType: creatorBusinessType || 'all',
      hasVariants,
      variants,
      searchKeys,
    };

    const docsToSave = [];

    const storeItem = new Menu({
      ...commonData,
      businessId: creatorBusinessId,
    });
    docsToSave.push(storeItem);

    if (String(creatorBusinessId) !== String(masterBusinessId)) {
      const masterItem = new Menu({
        ...commonData,
        businessId: masterBusinessId,
      });
      docsToSave.push(masterItem);
    }

    const savedItems = [];

    for (const doc of docsToSave) {
      const saved = await doc.save();
      savedItems.push(saved);
    }

    const savedStoreItem =
      savedItems.find(
        (doc) => String(doc.businessId) === String(creatorBusinessId)
      ) || savedItems[0];

    const io = req.app.get('io');
    if (io) {
      io.emit('menuUpdated', {
        businessId: creatorBusinessId,
        menuItem: savedStoreItem,
      });
    }

    clearAllMenuCaches();
    res.status(201).json(savedStoreItem);
  } catch (error) {
    console.error('[menuController.js][createMenuItem]', error);
    console.trace('[menuController.js][createMenuItem] Stack trace:');
    res.status(400).json({ message: error.message });
  }
};

const bulkCreateMenuItems = async (req, res) => {
  try {
    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        message: 'Items array is required and must not be empty',
      });
    }

    const creatorBusinessId = req.restaurant._id;
    const creatorBusinessType = getBusinessTypeFromDoc(req.restaurant);
    const masterBusinessId = await getMasterBusinessId();

    const menuItemsToCreate = [];

    for (const [index, item] of items.entries()) {
      if (item.discountPercentage !== undefined) {
        const discount = parseFloat(item.discountPercentage);
        if (isNaN(discount)) {
          return res.status(400).json({
            message: `Item ${index + 1}: Discount must be a number`,
            itemIndex: index,
          });
        }
        if (discount < 0 || discount > 100) {
          return res.status(400).json({
            message: `Item ${index + 1}: Discount must be between 0-100%`,
            itemIndex: index,
          });
        }
      }

      const category = (item.category || 'uncategorized')
        .toString()
        .trim()
        .toLowerCase();
      const subcategory = (item.subcategory || 'general')
        .toString()
        .trim()
        .toLowerCase();

      let photoUrl = null;
      if (
        item.photos &&
        typeof item.photos === 'string' &&
        !item.photos.startsWith('http')
      ) {
        const base64 = extractBase64(item.photos);
        if (base64 && base64.length > 0) {
          const s3Key = await uploadBase64ImageToS3(base64);
          photoUrl = getS3ObjectUrl(s3Key);
        }
      }

      const commonData = {
        ...item,
        photos: photoUrl,
        category,
        subcategory,
        discountPercentage: item.discountPercentage || 0,
        businessType: creatorBusinessType || 'all',
        hasVariants: !!item.hasVariants,
        variants: normalizeVariants(item.variants),
      };

      menuItemsToCreate.push(
        new Menu({
          ...commonData,
          businessId: creatorBusinessId,
        })
      );

      if (String(creatorBusinessId) !== String(masterBusinessId)) {
        menuItemsToCreate.push(
          new Menu({
            ...commonData,
            businessId: masterBusinessId,
          })
        );
      }
    }

    const savedItems = [];

    for (const doc of menuItemsToCreate) {
      const saved = await doc.save();
      savedItems.push(saved);
    }

    const storeItems = savedItems.filter(
      (doc) => String(doc.businessId) === String(creatorBusinessId)
    );

    const io = req.app.get('io');
    if (io) {
      io.emit('bulkMenuUpdate', {
        businessId: creatorBusinessId,
        count: storeItems.length,
      });
    }

    clearAllMenuCaches();
    res.status(201).json(storeItems);
  } catch (error) {
    console.error('[menuController.js][bulkCreateMenuItems] Error:', error);
    res.status(400).json({
      message: 'Failed to create menu items',
      error: error.message,
      ...(error.errors && {
        details: Object.values(error.errors).map((e) => e.message),
      }),
    });
  }
};

/* ------------------------------ Clone endpoints ------------------------------ */

const cloneMenuItem = async (req, res) => {
  try {
    const targetBusinessId = req.restaurant?._id;
    if (!targetBusinessId) {
      return res.status(400).json({ message: 'Business ID is required' });
    }

    const sourceId = req.params.id;
    const sourceItem = await Menu.findById(sourceId).lean();
    if (!sourceItem) {
      return res
        .status(404)
        .json({ message: 'Source menu item not found' });
    }

    const masterId = sourceItem.masterId || sourceItem._id;

    const { _id, createdAt, updatedAt, businessId, __v, ...rest } = sourceItem;

    const cloneData = {
      ...rest,
      businessId: targetBusinessId,
      masterId,
    };

    const clonedItem = await Menu.create(cloneData);

    const io = req.app.get('io');
    if (io) {
      io.emit('menuUpdated', {
        businessId: targetBusinessId,
        menuItem: clonedItem,
      });
    }

    res.status(201).json(clonedItem);
  } catch (error) {
    console.error('[menuController.js][cloneMenuItem] Error:', error);
    res.status(500).json({
      message: 'Failed to clone menu item',
      error: error.message,
    });
  }
};

/* ------------------------------ Update / Delete (store) ------------------------------ */

const updateMenuItem = async (req, res) => {
  try {
    let updateData = { ...req.body };
    let oldPhotoKey = null;
    let oldPhotoUrl = null;

    const currentItem = await Menu.findOne({
      _id: req.params.id,
      businessId: req.restaurant._id,
    });

    if (!currentItem) {
      return res.status(404).json({ message: 'Menu item not found' });
    }

    if (updateData.hasVariants !== undefined) {
      updateData.hasVariants = !!updateData.hasVariants;
    }

    // ✅ FIX: Preserve variant quantities during update
    if (updateData.variants !== undefined && Array.isArray(updateData.variants)) {
      const existingVariants = currentItem.variants || [];

      updateData.variants = normalizeVariants(updateData.variants);

      // ✅ Restore quantities from existing variants if not provided in request
      const requestVariants = req.body.variants || [];
      updateData.variants = updateData.variants.map((newVar, idx) => {
        const existingVar = existingVariants.find(
          (ev) => String(ev._id) === String(newVar.variantId) ||
            String(ev.variantId) === String(newVar.variantId)
        );

        // Only preserve quantity if it was genuinely absent from the request
        // (not sent at all), NOT when it's explicitly set to 0 or any value
        const rawRequestVar = requestVariants[idx] || {};
        const quantityExplicitlyProvided = rawRequestVar.quantity !== undefined && rawRequestVar.quantity !== null;

        if (!quantityExplicitlyProvided && existingVar) {
          newVar.quantity = existingVar.quantity;
        }
        // If explicitly provided (even as 0), use the sent value - no override

        return newVar;
      });
    }

    if (updateData.discountPercentage !== undefined) {
      const discount = Number(updateData.discountPercentage);
      if (isNaN(discount) || discount < 0 || discount > 100) {
        return res.status(400).json({
          message: 'Discount must be a number between 0 and 100',
        });
      }

      const priceToUse =
        updateData.totalPrice !== undefined
          ? Number(updateData.totalPrice)
          : Number(currentItem.totalPrice || 0);

      if (priceToUse > 0 && priceToUse * (1 - discount / 100) <= 0) {
        return res.status(400).json({
          message: 'Discount would make the price zero or negative',
        });
      }
    }

    const effectiveTotalPrice = updateData.totalPrice !== undefined
      ? Number(updateData.totalPrice)
      : Number(currentItem.totalPrice || 0);

    const effectiveSalePrice = updateData.salePrice !== undefined
      ? Number(updateData.salePrice)
      : Number(currentItem.salePrice || 0);

    if (effectiveSalePrice > 0 && effectiveSalePrice > effectiveTotalPrice) {
      if (updateData.salePrice !== undefined && updateData.totalPrice === undefined) {
        return res.status(400).json({
          message: `Sale price (${updateData.salePrice}) cannot exceed total price (${effectiveTotalPrice})`,
        });
      }

      if (updateData.totalPrice !== undefined) {
        updateData.salePrice = effectiveTotalPrice;
        console.log(`[updateMenuItem] Auto-adjusted salePrice to match new totalPrice: ${effectiveTotalPrice}`);
      }
    }

    if (updateData.totalPrice !== undefined) {
      const newTotalPrice = Number(updateData.totalPrice);
      const discountType = updateData.discountType || currentItem.discountType || "none";
      const discountValue = updateData.discountValue !== undefined
        ? Number(updateData.discountValue)
        : Number(currentItem.discountValue || 0);

      if (discountType === "percentage" && discountValue > 0) {
        const discountAmt = (newTotalPrice * discountValue) / 100;
        updateData.discountPercentage = discountValue;
        updateData.discountAmountSaved = Math.round(discountAmt * 100) / 100;
        updateData.salePrice = Math.round((newTotalPrice - discountAmt) * 100) / 100;
      } else if (discountType === "amount" && discountValue > 0) {
        updateData.discountAmountSaved = discountValue;
        updateData.discountPercentage = newTotalPrice > 0
          ? Math.round((discountValue / newTotalPrice) * 10000) / 100
          : 0;
        updateData.salePrice = Math.round(Math.max(0, newTotalPrice - discountValue) * 100) / 100;
      } else if (discountType === "none" || discountValue === 0) {
        updateData.salePrice = newTotalPrice;
        updateData.discountPercentage = 0;
        updateData.discountAmountSaved = 0;
      }
    }

    if (
      req.body.photos &&
      typeof req.body.photos === 'string' &&
      !req.body.photos.startsWith('http')
    ) {
      if (currentItem.photos && currentItem.photos.length > 0) {
        oldPhotoUrl = Array.isArray(currentItem.photos)
          ? currentItem.photos[0]
          : currentItem.photos;
        const s3UrlPrefix = `https://${process.env.AWS_S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/`;
        if (oldPhotoUrl && oldPhotoUrl.startsWith(s3UrlPrefix)) {
          oldPhotoKey = oldPhotoUrl.replace(s3UrlPrefix, '');
        }
      }
      const base64 = extractBase64(req.body.photos);
      if (base64 && base64.length > 0) {
        const { saveBase64ImageLocally } = require('../utils/awsS3');
        updateData.photos = await saveBase64ImageLocally(base64, 'menu');
      }
    }

    let updatedItem = await Menu.findOneAndUpdate(
      { _id: req.params.id, businessId: req.restaurant._id },
      updateData,
      { new: true, runValidators: true }
    );

    if (updatedItem && updatedItem.hasVariants) {
      await updatedItem.save();
      updatedItem = await Menu.findById(updatedItem._id);
    }

    if (oldPhotoKey) {
      await deleteS3Object(oldPhotoKey).catch(err =>
        console.error('Failed to delete old photo:', err)
      );
    }

    if (!updatedItem) {
      return res.status(404).json({ message: 'Menu item not found' });
    }

    const io = req.app.get('io');
    if (io) {
      io.emit('menuUpdated', {
        businessId: req.restaurant._id,
        menuItem: updatedItem,
      });
    }

    clearAllMenuCaches();
    res.json(updatedItem);
  } catch (error) {
    console.error('[menuController.js][updateMenuItem]', error);
    res.status(400).json({
      message: error.message,
      ...(error.errors && {
        validationErrors: Object.values(error.errors).map((e) => e.message),
      }),
    });
  }
};

const deleteMenuItem = async (req, res) => {
  try {
    const deleted = await Menu.findOneAndDelete({
      _id: req.params.id,
      businessId: req.restaurant._id,
    });
    if (!deleted)
      return res.status(404).json({ message: 'Menu item not found' });
    if (deleted.photos) {
      const s3UrlPrefix = `https://${process.env.AWS_S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/`;
      if (deleted.photos.startsWith(s3UrlPrefix)) {
        const oldPhotoKey = deleted.photos.replace(s3UrlPrefix, '');
        deleteS3Object(oldPhotoKey);
      }
    }
    const io = req.app.get('io');
    if (io) {
      io.emit('menuUpdated', {
        businessId: req.restaurant._id,
        deletedItemId: req.params.id,
      });
    }
    clearAllMenuCaches();
    res.json({ message: 'Menu item deleted' });
  } catch (error) {
    console.error('[menuController.js][deleteMenuItem]', error);
    console.trace('[menuController.js][deleteMenuItem] Stack trace:');
    res.status(500).json({ message: error.message });
  }
};

const bulkDeleteMenuItems = async (req, res) => {
  try {
    const { itemIds } = req.body;
    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      return res.status(400).json({
        message: 'Item IDs array is required and must not be empty',
      });
    }

    const itemsToDelete = await Menu.find({
      _id: { $in: itemIds },
      businessId: req.restaurant._id,
    });

    const result = await Menu.deleteMany({
      _id: { $in: itemIds },
      businessId: req.restaurant._id,
    });

    const s3UrlPrefix = `https://${process.env.AWS_S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/`;
    itemsToDelete.forEach((item) => {
      if (item.photos && item.photos.startsWith(s3UrlPrefix)) {
        const oldPhotoKey = item.photos.replace(s3UrlPrefix, '');
        deleteS3Object(oldPhotoKey);
      }
    });

    if (result.deletedCount === 0) {
      return res
        .status(404)
        .json({ message: 'No menu items found to delete' });
    }

    clearAllMenuCaches();
    res.json({
      message: `${result.deletedCount} menu items deleted successfully`,
      deletedCount: result.deletedCount,
    });
  } catch (error) {
    console.error('[menuController.js][bulkDeleteMenuItems]', error);
    console.trace('[menuController.js][bulkDeleteMenuItems] Stack trace:');
    res.status(500).json({ message: error.message });
  }
};

const renameCategory = async (req, res) => {
  try {
    const { oldCategory, newCategory } = req.body;
    if (!oldCategory || !newCategory) {
      return res.status(400).json({
        message: 'Both oldCategory and newCategory are required',
      });
    }

    const oldCat = oldCategory.toString().trim().toLowerCase();
    const newCat = newCategory.toString().trim().toLowerCase();

    const result = await Menu.updateMany(
      { businessId: req.restaurant._id, category: oldCat },
      { $set: { category: newCat } }
    );
    res.json({
      message: `Category renamed from '${oldCat}' to '${newCat}'`,
      modifiedCount: result.modifiedCount,
    });
  } catch (error) {
    console.error('[menuController.js][renameCategory]', error);
    console.trace('[menuController.js][renameCategory] Stack trace:');
    res.status(500).json({ message: error.message });
  }
};

const renameSubcategory = async (req, res) => {
  try {
    const { category, oldSubcategory, newSubcategory } = req.body;
    if (!category || !oldSubcategory || !newSubcategory) {
      return res.status(400).json({
        message: 'category, oldSubcategory, and newSubcategory are required',
      });
    }

    const cat = category.toString().trim().toLowerCase();
    const oldSub = oldSubcategory.toString().trim().toLowerCase();
    const newSub = newSubcategory.toString().trim().toLowerCase();

    const result = await Menu.updateMany(
      {
        businessId: req.restaurant._id,
        category: cat,
        subcategory: oldSub,
      },
      { $set: { subcategory: newSub } }
    );
    res.json({
      message: `Subcategory renamed from '${oldSub}' to '${newSub}' in category '${cat}'`,
      modifiedCount: result.modifiedCount,
    });
  } catch (error) {
    console.error('[menuController.js][renameSubcategory]', error);
    console.trace('[menuController.js][renameSubcategory] Stack trace:');
    res.status(500).json({ message: error.message });
  }
};

/* ------------------------------ Admin endpoints ------------------------------ */

const getAllMenuItemsByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: 'ownerId is required' });

    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: 'Business not found for this owner' });
    const menuItems = await Menu.find({ businessId: business._id });
    res.json(menuItems);
  } catch (error) {
    console.error('[menuController.js][getAllMenuItemsByAdmin]', error);
    res.status(500).json({
      message: 'Error fetching menu items',
      error: error.message,
    });
  }
};

const createMenuItemByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: 'ownerId is required' });

    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: 'Business not found for this owner' });

    const storeBusinessType = getBusinessTypeFromDoc(business);
    const masterBusinessId = await getMasterBusinessId();

    if (req.body.discountPercentage !== undefined) {
      const discount = parseFloat(req.body.discountPercentage);
      if (isNaN(discount))
        return res
          .status(400)
          .json({ message: 'Discount must be a number' });
      if (discount < 0 || discount > 100)
        return res
          .status(400)
          .json({ message: 'Discount must be between 0-100%' });
      if (
        req.body.totalPrice &&
        req.body.totalPrice * (1 - discount / 100) <= 0
      ) {
        return res.status(400).json({
          message: 'Discount would make the price zero or negative',
        });
      }
    }

    let effectiveBusinessType =
      req.body.businessType || storeBusinessType || 'all';

    if (!ALLOWED_BUSINESS_TYPES.includes(effectiveBusinessType)) {
      return res.status(400).json({
        message: `Invalid businessType. Allowed: ${ALLOWED_BUSINESS_TYPES.join(
          ', '
        )}`,
      });
    }

    const category =
      req.body.category?.toString().trim().toLowerCase() || 'uncategorized';
    const subcategory =
      req.body.subcategory?.toString().trim().toLowerCase() || 'general';

    /* --- CATEGORY SYNC LOGIC FOR ADMIN --- */
    if (category !== 'uncategorized') {
      const categoryKey = category.replace(/\s+/g, '-');
      const catBusinessType = effectiveBusinessType || 'all';

      await Category.findOneAndUpdate(
        { key: categoryKey, businessType: catBusinessType },
        {
          $setOnInsert: {
            name: (req.body.category || category).toString().trim(),
            isCustom: true
          }
        },
        { upsert: true }
      );
      clearCategoryCache(catBusinessType);
    }
    /* --- END CATEGORY SYNC --- */

    let photoUrl = null;
    if (
      req.body.photos &&
      typeof req.body.photos === 'string' &&
      !req.body.photos.startsWith('http')
    ) {
      const base64 = extractBase64(req.body.photos);
      if (base64?.length > 0) {
        const s3Key = await uploadBase64ImageToS3(base64);
        photoUrl = getS3ObjectUrl(s3Key);
      }
    }

    const commonData = {
      ...req.body,
      photos: photoUrl,
      category,
      subcategory,
      discountPercentage: req.body.discountPercentage || 0,
      businessType: effectiveBusinessType,
    };

    const docsToSave = [];

    const storeItem = new Menu({
      ...commonData,
      businessId: business._id,
    });
    docsToSave.push(storeItem);

    if (String(business._id) !== String(masterBusinessId)) {
      const masterItem = new Menu({
        ...commonData,
        businessId: masterBusinessId,
      });
      docsToSave.push(masterItem);
    }

    const savedItems = await Menu.insertMany(docsToSave);

    const savedStoreItem =
      savedItems.find(
        (doc) => String(doc.businessId) === String(business._id)
      ) || savedItems[0];

    res.status(201).json(savedStoreItem);
  } catch (error) {
    console.error('[menuController.js][createMenuItemByAdmin]', error);
    res.status(400).json({
      message: error.message,
      ...(error.errors && {
        errors: Object.values(error.errors).map((e) => e.message),
      }),
    });
  }
};

const updateMenuItemByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: 'ownerId is required' });

    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: 'Business not found for this owner' });

    const currentItem = await Menu.findById(req.params.id);
    if (!currentItem) {
      return res.status(404).json({ message: 'Menu item not found' });
    }

    let updateData = { ...req.body };
    let oldPhotoKey = null;
    let oldPhotoUrl = null;

    // ✅ FIX: Preserve variant quantities during admin update
    if (updateData.variants !== undefined && Array.isArray(updateData.variants)) {
      const existingVariants = currentItem.variants || [];

      updateData.variants = normalizeVariants(updateData.variants);

      const requestVariants = req.body.variants || [];
      updateData.variants = updateData.variants.map((newVar, idx) => {
        const existingVar = existingVariants.find(
          (ev) => String(ev._id) === String(newVar.variantId) ||
            String(ev.variantId) === String(newVar.variantId)
        );

        const rawRequestVar = requestVariants[idx] || {};
        const quantityExplicitlyProvided = rawRequestVar.quantity !== undefined && rawRequestVar.quantity !== null;

        if (!quantityExplicitlyProvided && existingVar) {
          newVar.quantity = existingVar.quantity;
        }

        return newVar;
      });
    }

    if (updateData.discountPercentage !== undefined) {
      const discount = parseFloat(updateData.discountPercentage);
      if (isNaN(discount) || discount < 0 || discount > 100) {
        return res.status(400).json({
          message: 'Discount must be a number between 0 and 100',
        });
      }

      if (!updateData.totalPrice) {
        const currentItem = await Menu.findById(req.params.id).select(
          'totalPrice'
        );
        updateData.totalPrice = currentItem?.totalPrice;
      }

      if (
        updateData.totalPrice &&
        updateData.totalPrice * (1 - discount / 100) <= 0
      ) {
        return res.status(400).json({
          message: 'Discount would make the price zero or negative',
        });
      }
    }

    if (
      req.body.photos &&
      typeof req.body.photos === 'string' &&
      !req.body.photos.startsWith('http')
    ) {
      const existingItem = await Menu.findOne({
        _id: req.params.id,
        businessId: business._id,
      });

      if (existingItem?.photos) {
        oldPhotoUrl = existingItem.photos;
        const s3UrlPrefix = `https://${process.env.AWS_S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/`;
        if (oldPhotoUrl.startsWith(s3UrlPrefix)) {
          oldPhotoKey = oldPhotoUrl.replace(s3UrlPrefix, '');
        }
      }

      const base64 = extractBase64(req.body.photos);
      if (base64?.length > 0) {
        const s3Key = await uploadBase64ImageToS3(base64);
        updateData.photos = getS3ObjectUrl(s3Key);
      }
    }

    const updatedItem = await Menu.findOneAndUpdate(
      { _id: req.params.id, businessId: business._id },
      updateData,
      { new: true, runValidators: true }
    );

    if (oldPhotoKey) {
      await deleteS3Object(oldPhotoKey).catch((err) =>
        console.error('Failed to delete old photo:', err)
      );
    }

    if (!updatedItem)
      return res.status(404).json({ message: 'Menu item not found' });

    res.json(updatedItem);
  } catch (error) {
    console.error('[menuController.js][updateMenuItemByAdmin] Error:', error);
    res.status(400).json({
      message: 'Update failed',
      error: error.message,
      ...(error.errors && {
        validationErrors: Object.values(error.errors).map((e) => e.message),
      }),
    });
  }
};

const deleteMenuItemByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: 'ownerId is required' });

    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: 'Business not found for this owner' });

    const deleted = await Menu.findOneAndDelete({
      _id: req.params.id,
      businessId: business._id,
    });
    if (!deleted)
      return res.status(404).json({ message: 'Menu item not found' });
    res.json({ message: 'Menu item deleted' });
  } catch (error) {
    console.error('[menuController.js][deleteMenuItemByAdmin]', error);
    res.status(400).json({ message: error.message });
  }
};

const getInstoreMenuByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: 'ownerId is required' });

    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: 'Business not found for this owner' });
    const pageNum = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.limit, 10) || INSTORE_PAGE_SIZE_DEFAULT, 1), 100);
    const q = String(req.query.q || '').trim();
    const category = String(req.query.category || '').trim().toLowerCase();
    const cacheKey = getInstoreCacheKey(String(business._id), pageNum, pageSize, q, category);
    const cached = getCachedInstoreResponse(cacheKey);
    if (cached) {
      return res.json(cached);
    }

    const filter = { businessId: business._id };
    if (category) {
      filter.category = category;
    }
    if (q) {
      const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { name: regex },
        { category: regex },
        { subcategory: regex },
      ];
    }

    const shouldIncludeCategoryCounts = pageNum === 1 && !q && !category;

    const [totalItems, menuItems, categoryRows] = await Promise.all([
      Menu.countDocuments(filter),
      Menu.find(filter)
        .select(INSTORE_MENU_SELECT)
        .slice('photos', 1)
        .sort({ name: 1 })
        .skip((pageNum - 1) * pageSize)
        .limit(pageSize)
        .lean({ virtuals: true }),
      shouldIncludeCategoryCounts
        ? Menu.aggregate([
          { $match: { businessId: business._id } },
          {
            $group: {
              _id: { $ifNull: ['$category', 'uncategorized'] },
              count: { $sum: 1 },
            },
          },
          { $sort: { count: -1, _id: 1 } },
        ])
        : Promise.resolve([]),
    ]);

    const totalPages = Math.max(Math.ceil(totalItems / pageSize), 1);

    const payload = {
      menu: menuItems,
      pagination: {
        page: pageNum,
        limit: pageSize,
        totalItems,
        totalPages,
        hasNext: pageNum < totalPages,
        hasPrev: pageNum > 1,
      },
      categories: categoryRows.map((row) => ({
        key: row._id || 'uncategorized',
        originalValue: row._id || 'uncategorized',
        count: row.count,
      })),
    };
    setCachedInstoreResponse(cacheKey, payload);
    res.json(payload);
  } catch (error) {
    console.error('[menuController.js][getInstoreMenuByAdmin]', error);
    res.status(500).json({
      message: 'Error fetching in-store menu',
      error: error.message,
    });
  }
};

const bulkCreateMenuItemsByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: 'ownerId is required' });

    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: 'Business not found for this owner' });

    const storeBusinessType = getBusinessTypeFromDoc(business);
    const masterBusinessId = await getMasterBusinessId();

    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        message: 'Items array is required and must not be empty',
      });
    }

    const menuItemsToCreate = [];
    for (const [index, item] of items.entries()) {
      if (item.discountPercentage !== undefined) {
        const discount = parseFloat(item.discountPercentage);
        if (isNaN(discount)) {
          return res.status(400).json({
            message: `Item ${index + 1}: Discount must be a number`,
            itemIndex: index,
          });
        }
        if (discount < 0 || discount > 100) {
          return res.status(400).json({
            message: `Item ${index + 1}: Discount must be between 0-100%`,
            itemIndex: index,
          });
        }
        if (
          item.totalPrice &&
          item.totalPrice * (1 - discount / 100) <= 0
        ) {
          return res.status(400).json({
            message: `Item ${index + 1}: Discount would make price zero or negative`,
            itemIndex: index,
          });
        }
      }

      const category =
        item.category?.toString().trim().toLowerCase() || 'uncategorized';
      const subcategory =
        item.subcategory?.toString().trim().toLowerCase() || 'general';

      let photoUrl = null;
      if (
        item.photos &&
        typeof item.photos === 'string' &&
        !item.photos.startsWith('http')
      ) {
        const base64 = extractBase64(item.photos);
        if (base64?.length > 0) {
          const s3Key = await uploadBase64ImageToS3(base64);
          photoUrl = getS3ObjectUrl(s3Key);
        }
      }

      let effectiveBusinessType =
        item.businessType || storeBusinessType || 'all';

      if (!ALLOWED_BUSINESS_TYPES.includes(effectiveBusinessType)) {
        return res.status(400).json({
          message: `Item ${index + 1}: Invalid businessType. Allowed: ${ALLOWED_BUSINESS_TYPES.join(
            ', '
          )}`,
          itemIndex: index,
        });
      }

      const commonData = {
        ...item,
        photos: photoUrl,
        category,
        subcategory,
        discountPercentage: item.discountPercentage || 0,
        businessType: effectiveBusinessType,
      };

      menuItemsToCreate.push(
        new Menu({
          ...commonData,
          businessId: business._id,
        })
      );

      if (String(business._id) !== String(masterBusinessId)) {
        menuItemsToCreate.push(
          new Menu({
            ...commonData,
            businessId: masterBusinessId,
          })
        );
      }
    }

    const savedItems = await Menu.insertMany(menuItemsToCreate);

    const storeItems = savedItems.filter(
      (doc) => String(doc.businessId) === String(business._id)
    );

    res.status(201).json(storeItems);
  } catch (error) {
    console.error(
      '[menuController.js][bulkCreateMenuItemsByAdmin] Error:',
      error
    );
    res.status(400).json({
      message: 'Bulk creation failed',
      error: error.message,
      ...(error.errors && {
        validationErrors: Object.values(error.errors).map((e) => e.message),
      }),
    });
  }
};

const bulkDeleteMenuItemsByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: 'ownerId is required' });

    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: 'Business not found for this owner' });

    const { itemIds } = req.body;
    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      return res.status(400).json({
        message: 'Item IDs array is required and must not be empty',
      });
    }

    const itemsToDelete = await Menu.find({
      _id: { $in: itemIds },
      businessId: business._id,
    });
    const result = await Menu.deleteMany({
      _id: { $in: itemIds },
      businessId: business._id,
    });

    const s3UrlPrefix = `https://${process.env.AWS_S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com/`;
    itemsToDelete.forEach((item) => {
      if (item.photos && item.photos.startsWith(s3UrlPrefix)) {
        const oldPhotoKey = item.photos.replace(s3UrlPrefix, '');
        deleteS3Object(oldPhotoKey);
      }
    });

    if (result.deletedCount === 0) {
      return res
        .status(404)
        .json({ message: 'No menu items found to delete' });
    }
    res.json({
      message: `${result.deletedCount} menu items deleted successfully`,
      deletedCount: result.deletedCount,
    });
  } catch (error) {
    console.error(
      '[menuController.js][bulkDeleteMenuItemsByAdmin] Error:',
      error
    );
    res.status(500).json({ message: error.message });
  }
};

const cloneMenuItemByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: 'ownerId is required' });

    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: 'Business not found for this owner' });

    const sourceId = req.params.id;
    const sourceItem = await Menu.findById(sourceId).lean();
    if (!sourceItem) {
      return res
        .status(404)
        .json({ message: 'Source menu item not found' });
    }

    const masterId = sourceItem.masterId || sourceItem._id;
    const { _id, createdAt, updatedAt, businessId, __v, ...rest } = sourceItem;

    const cloneData = {
      ...rest,
      businessId: business._id,
      masterId,
    };

    const clonedItem = await Menu.create(cloneData);

    res.status(201).json(clonedItem);
  } catch (error) {
    console.error(
      '[menuController.js][cloneMenuItemByAdmin] Error:',
      error
    );
    res.status(500).json({
      message: 'Failed to clone menu item (admin)',
      error: error.message,
    });
  }
};

const getLowStockItemsByAdmin = async (req, res) => {
  try {
    const { ownerId, threshold = 10 } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: 'ownerId is required' });

    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: 'Business not found for this owner' });

    const thresholdNum = parseInt(threshold) || 10;
    const menuItems = await Menu.find({
      businessId: business._id,
      quantity: { $lte: thresholdNum },
      inStock: true,
    }).sort({ quantity: 1 });

    res.json({ success: true, data: menuItems });
  } catch (error) {
    console.error('[menuController.js][getLowStockItemsByAdmin]', error);
    res.status(500).json({
      message: 'Error fetching low stock items',
      error: error.message,
    });
  }
};

const getExpiringStockItemsByAdmin = async (req, res) => {
  try {
    const { ownerId, days = 90 } = req.query;
    if (!ownerId)
      return res.status(400).json({ message: 'ownerId is required' });

    const business = await Business.findOne({ owner: ownerId });
    if (!business)
      return res
        .status(404)
        .json({ message: 'Business not found for this owner' });

    const daysNum = parseInt(days) || 90;
    const futureDate = new Date();
    futureDate.setDate(futureDate.getDate() + daysNum);

    const menuItems = await Menu.find({
      businessId: business._id,
      expiryDate: { $exists: true, $ne: null, $lte: futureDate },
    }).sort({ expiryDate: 1 });

    res.json({ success: true, data: menuItems });
  } catch (error) {
    console.error('[menuController.js][getExpiringStockItemsByAdmin]', error);
    res.status(500).json({
      message: 'Error fetching expiring stock items',
      error: error.message,
    });
  }
};

/* ------------------------------ Global admin list ------------------------------ */

const getAllMenuItemsGlobalPaged = async (req, res) => {
  try {
    const result = await globalPagedQuery({
      category: req.query.category,
      subcategory: req.query.subcategory,
      page: req.query.page,
      limit: req.query.limit,
      sort: req.query.sort,
      q: req.query.q,
    });

    res.json(result);
  } catch (error) {
    console.error('[menuController.js][getAllMenuItemsGlobalPaged]', error);
    res.status(500).json({
      message: 'Error fetching global paged items',
      error: error.message,
    });
  }
};

/* ------------------------------ Restaurant-specific endpoints ------------------------------ */
/* Updated: portions & addon options now live inside variants[], not details.restaurant */

const updateNutritionInfo = async (req, res) => {
  try {
    const {
      calories, protein, carbohydrates, fat,
      fiber, sugar, sodium, servingSize, servingUnit,
    } = req.body;

    const item = await Menu.findOneAndUpdate(
      { _id: req.params.id, businessId: req.restaurant._id },
      {
        $set: {
          "details.restaurant.nutritionInfo": {
            calories: calories != null ? Number(calories) : null,
            protein: protein != null ? Number(protein) : null,
            carbohydrates: carbohydrates != null ? Number(carbohydrates) : null,
            fat: fat != null ? Number(fat) : null,
            fiber: fiber != null ? Number(fiber) : null,
            sugar: sugar != null ? Number(sugar) : null,
            sodium: sodium != null ? Number(sodium) : null,
            servingSize: String(servingSize || "").trim(),
            servingUnit: String(servingUnit || "").trim(),
          },
        },
      },
      { new: true, runValidators: true }
    ).lean();

    if (!item) return res.status(404).json({ message: "Menu item not found" });
    res.json({ success: true, data: item });
  } catch (err) {
    console.error("[menuController][updateNutritionInfo]", err);
    res.status(500).json({ message: err.message });
  }
};

/**
 * PUT /api/menu/:id/variants/:variantId/portions
 * Set/replace portions[] inside a specific variant.
 * Each portion can carry its own addon options[].
 */
// const updatePortions = async (req, res) => {
//   try {
//     const { variantId } = req.params;
//     const { portions } = req.body;

//     if (!variantId) {
//       return res.status(400).json({ message: "variantId is required" });
//     }

//     if (!Array.isArray(portions)) {
//       return res.status(400).json({ message: "portions must be an array" });
//     }

//     for (let i = 0; i < portions.length; i++) {
//       const p = portions[i];
//       if (!p.name || !String(p.name).trim()) {
//         return res.status(400).json({ message: `Portion ${i + 1}: name is required` });
//       }
//       const price = Number(p.price);
//       if (!Number.isFinite(price) || price < 0) {
//         return res.status(400).json({ message: `Portion ${i + 1}: price must be 0 or more` });
//       }
//       if (p.options !== undefined && !Array.isArray(p.options)) {
//         return res.status(400).json({ message: `Portion "${p.name}": options must be an array` });
//       }
//       if (Array.isArray(p.options)) {
//         for (let oi = 0; oi < p.options.length; oi++) {
//           const opt = p.options[oi];
//           if (!opt.name || !String(opt.name).trim()) {
//             return res.status(400).json({ message: `Portion "${p.name}" option ${oi + 1}: name is required` });
//           }
//           const optPrice = Number(opt.price ?? 0);
//           if (!Number.isFinite(optPrice) || optPrice < 0) {
//             return res.status(400).json({ message: `Portion "${p.name}" option "${opt.name}": price must be 0 or more` });
//           }
//         }
//       }
//     }

//     const item = await Menu.findOne({
//       _id: req.params.id,
//       businessId: req.restaurant._id,
//     });
//     if (!item) return res.status(404).json({ message: "Menu item not found" });

//     if (!item.hasVariants || !Array.isArray(item.variants)) {
//       return res.status(400).json({ message: "This item has no variants. Create a variant first." });
//     }

//     const variant = findVariantById(item, variantId);
//     if (!variant) {
//       return res.status(404).json({ message: `Variant "${variantId}" not found` });
//     }

//     variant.portions = portions.map((p) => ({
//       name:        String(p.name).trim(),
//       description: String(p.description || "").trim(),
//       price:       Number(p.price),
//       isDefault:   Boolean(p.isDefault),
//       options: Array.isArray(p.options)
//         ? p.options.map((o) => ({
//             name:      String(o.name).trim(),
//             price:     Number(o.price ?? 0),
//             isDefault: Boolean(o.isDefault),
//           }))
//         : [],
//     }));

//     // hasPortions / hasAddons auto-computed in pre-save hook
//     const saved = await item.save();
//     res.json({ success: true, data: saved });
//   } catch (err) {
//     console.error("[menuController][updatePortions]", err);
//     res.status(500).json({ message: err.message });
//   }
// };

/**
 * PUT /api/menu/:id/variants/:variantId/addon-options
 * Set/replace flat addon options[] on a specific variant
 * (used when variant has NO portions, or as default pool)
 */
// const updateAddonOptions = async (req, res) => {
//   try {
//     const { variantId } = req.params;
//     const { options } = req.body;

//     if (!variantId) {
//       return res.status(400).json({ message: "variantId is required" });
//     }

//     if (!Array.isArray(options)) {
//       return res.status(400).json({ message: "options must be an array" });
//     }

//     for (let i = 0; i < options.length; i++) {
//       const opt = options[i];
//       if (!opt.name || !String(opt.name).trim()) {
//         return res.status(400).json({ message: `Option ${i + 1}: name is required` });
//       }
//       const price = Number(opt.price ?? 0);
//       if (!Number.isFinite(price) || price < 0) {
//         return res.status(400).json({ message: `Option "${opt.name}": price must be 0 or more` });
//       }
//     }

//     const item = await Menu.findOne({
//       _id: req.params.id,
//       businessId: req.restaurant._id,
//     });
//     if (!item) return res.status(404).json({ message: "Menu item not found" });

//     if (!item.hasVariants || !Array.isArray(item.variants)) {
//       return res.status(400).json({ message: "This item has no variants. Create a variant first." });
//     }

//     const variant = findVariantById(item, variantId);
//     if (!variant) {
//       return res.status(404).json({ message: `Variant "${variantId}" not found` });
//     }

//     variant.options = options.map((o) => ({
//       name:      String(o.name).trim(),
//       price:     Number(o.price ?? 0),
//       isDefault: Boolean(o.isDefault),
//     }));

//     // hasAddons auto-computed in pre-save hook
//     const saved = await item.save();
//     res.json({ success: true, data: saved });
//   } catch (err) {
//     console.error("[menuController][updateAddonOptions]", err);
//     res.status(500).json({ message: err.message });
//   }
// };

/**
 * PUT /api/menu/:id/variants/:variantId/portions/:portionId/addon-options
 * Set/replace addon options on a specific portion inside a specific variant.
 */
// const updatePortionAddonOptions = async (req, res) => {
//   try {
//     const { variantId, portionId } = req.params;
//     const { options } = req.body;

//     if (!variantId) {
//       return res.status(400).json({ message: "variantId is required" });
//     }

//     if (!Array.isArray(options)) {
//       return res.status(400).json({ message: "options must be an array" });
//     }

//     for (let i = 0; i < options.length; i++) {
//       const opt = options[i];
//       if (!opt.name || !String(opt.name).trim()) {
//         return res.status(400).json({ message: `Option ${i + 1}: name is required` });
//       }
//       const price = Number(opt.price ?? 0);
//       if (!Number.isFinite(price) || price < 0) {
//         return res.status(400).json({ message: `Option "${opt.name}": price must be 0 or more` });
//       }
//     }

//     const item = await Menu.findOne({
//       _id: req.params.id,
//       businessId: req.restaurant._id,
//     });
//     if (!item) return res.status(404).json({ message: "Menu item not found" });

//     if (!item.hasVariants || !Array.isArray(item.variants)) {
//       return res.status(400).json({ message: "This item has no variants." });
//     }

//     const variant = findVariantById(item, variantId);
//     if (!variant) {
//       return res.status(404).json({ message: `Variant "${variantId}" not found` });
//     }

//     if (!Array.isArray(variant.portions) || variant.portions.length === 0) {
//       return res.status(400).json({
//         message: "This variant has no portions. Use /addon-options to set variant-level options instead.",
//       });
//     }

//     const portion = variant.portions.find((p) => p.portionId === portionId);
//     if (!portion) {
//       return res.status(404).json({ message: `Portion "${portionId}" not found in variant "${variantId}"` });
//     }

//     portion.options = options.map((o) => ({
//       name:      String(o.name).trim(),
//       price:     Number(o.price ?? 0),
//       isDefault: Boolean(o.isDefault),
//     }));

//     const saved = await item.save();
//     res.json({ success: true, data: saved });
//   } catch (err) {
//     console.error("[menuController][updatePortionAddonOptions]", err);
//     res.status(500).json({ message: err.message });
//   }
// };

const updateRestaurantMeta = async (req, res) => {
  try {
    const VALID_SPICE = ["none", "mild", "medium", "hot", "extra_hot"];
    const VALID_ALLERGENS = [
      "nuts", "peanuts", "dairy", "gluten", "soy", "egg",
      "shellfish", "fish", "sesame", "mustard", "celery",
      "lupin", "molluscs", "sulphites",
    ];

    const update = {};

    if (req.body.spiceLevel !== undefined) {
      if (!VALID_SPICE.includes(req.body.spiceLevel)) {
        return res.status(400).json({
          message: `Invalid spiceLevel. Valid: ${VALID_SPICE.join(", ")}`,
        });
      }
      update["details.restaurant.spiceLevel"] = req.body.spiceLevel;
    }

    if (req.body.prepTime !== undefined) {
      const pt = Number(req.body.prepTime);
      if (!Number.isFinite(pt) || pt < 0 || pt > 300) {
        return res.status(400).json({ message: "prepTime must be 0–300 minutes" });
      }
      update["details.restaurant.prepTime"] = pt;
    }

    if (req.body.allergens !== undefined) {
      if (!Array.isArray(req.body.allergens)) {
        return res.status(400).json({ message: "allergens must be an array" });
      }
      const invalid = req.body.allergens.filter((a) => !VALID_ALLERGENS.includes(a));
      if (invalid.length) {
        return res.status(400).json({ message: `Invalid allergens: ${invalid.join(", ")}` });
      }
      update["details.restaurant.allergens"] = req.body.allergens;
    }

    if (req.body.allergenNote !== undefined) {
      update["details.restaurant.allergenNote"] = String(req.body.allergenNote).substring(0, 300).trim();
    }

    if (req.body.foodType !== undefined) {
      update["details.restaurant.foodType"] = req.body.foodType;
    }

    if (Object.keys(update).length === 0) {
      return res.status(400).json({ message: "No valid fields provided" });
    }

    const item = await Menu.findOneAndUpdate(
      { _id: req.params.id, businessId: req.restaurant._id },
      { $set: update },
      { new: true, runValidators: true }
    ).lean();

    if (!item) return res.status(404).json({ message: "Menu item not found" });
    res.json({ success: true, data: item });
  } catch (err) {
    console.error("[menuController][updateRestaurantMeta]", err);
    res.status(500).json({ message: err.message });
  }
};

const updateVariantOptions = async (req, res) => {
  try {
    const { variantId } = req.params;
    const { options } = req.body;

    if (!variantId) {
      return res.status(400).json({ message: "variantId is required" });
    }

    if (!Array.isArray(options)) {
      return res.status(400).json({ message: "options must be an array" });
    }

    for (let i = 0; i < options.length; i++) {
      const opt = options[i];
      if (!opt.name || !String(opt.name).trim()) {
        return res.status(400).json({ message: `Option ${i + 1}: name is required` });
      }
      const price = Number(opt.price ?? 0);
      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({ message: `Option "${opt.name}": price must be 0 or more` });
      }
    }

    const item = await Menu.findOne({ _id: req.params.id, businessId: req.restaurant._id });
    if (!item) return res.status(404).json({ message: "Menu item not found" });

    if (!item.hasVariants || !Array.isArray(item.variants)) {
      return res.status(400).json({ message: "This item has no variants. Create a variant first." });
    }

    const variant = item.variants.find((v) => v.variantId === variantId);
    if (!variant) {
      return res.status(404).json({ message: `Variant "${variantId}" not found` });
    }

    variant.options = options.map((o) => ({
      optionId: o.optionId ? String(o.optionId).trim() : undefined,
      name: String(o.name).trim(),
      price: Number(o.price ?? 0),
      isDefault: Boolean(o.isDefault),
    }));

    const saved = await item.save();
    res.json({ success: true, data: saved });
  } catch (err) {
    console.error("[menuController][updateVariantOptions]", err);
    res.status(500).json({ message: err.message });
  }
};

/**
 * GET /api/menu/public/:businessId/filter
 * Filter menu items — updated to use variants.hasAddons / variants.hasPortions
 */
const getFilteredMenuItems = async (req, res) => {
  try {
    const { businessId } = req.params;
    const { spiceLevel, allergenFree, maxPrepTime, hasAddons } = req.query;

    const filter = { businessId };

    if (spiceLevel) {
      const VALID_SPICE = ["none", "mild", "medium", "hot", "extra_hot"];
      if (VALID_SPICE.includes(spiceLevel)) {
        filter["details.restaurant.spiceLevel"] = spiceLevel;
      }
    }

    if (allergenFree) {
      const excluded = allergenFree.split(",").map((a) => a.trim()).filter(Boolean);
      if (excluded.length) filter["details.restaurant.allergens"] = { $nin: excluded };
    }

    if (maxPrepTime) {
      const max = Number(maxPrepTime);
      if (Number.isFinite(max) && max > 0) {
        filter["details.restaurant.prepTime"] = { $lte: max };
      }
    }

    if (hasAddons === "true") filter["variants.hasAddons"] = true;

    const items = await Menu.find(filter).lean();
    res.json({ success: true, data: items, total: items.length });
  } catch (err) {
    console.error("[menuController][getFilteredMenuItems]", err);
    res.status(500).json({ message: err.message });
  }
};

/* ═══════════════════════════════════════════════════════════════════════════════
   PERFORMANCE: NEW - Lightweight Stats Endpoint
   ═══════════════════════════════════════════════════════════════════════════════ */

const getMenuStats = async (req, res) => {
  try {
    const businessId = req.restaurant?._id;
    if (!businessId) {
      return res.status(400).json({ message: 'Business ID is required' });
    }

    const stats = await Menu.getQuickStats(businessId);

    res.json({
      success: true,
      ...stats,
    });
  } catch (error) {
    console.error('[getMenuStats] Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch menu statistics',
      error: error.message
    });
  }
};

/* ═══════════════════════════════════════════════════════════════════════════════
   PERFORMANCE: NEW - Paginated Endpoint
   ═══════════════════════════════════════════════════════════════════════════════ */

const getMenuItemsPaginated = async (req, res) => {
  try {
    const businessId = req.restaurant?._id;
    if (!businessId) {
      return res.status(400).json({ message: 'Business ID is required' });
    }

    const {
      page,
      limit,
      category,
      subcategory,
      search,
      filter,
    } = req.query;

    const result = await Menu.paginatedQuery({
      businessId,
      page,
      limit,
      category,
      subcategory,
      search,
      filter,
    });

    res.json({
      success: true,
      ...result,
    });
  } catch (error) {
    console.error('[getMenuItemsPaginated] Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch paginated menu items',
      error: error.message
    });
  }
};

/* ═══════════════════════════════════════════════════════════════════════════════
   PERFORMANCE: NEW - Admin Versions
   ═══════════════════════════════════════════════════════════════════════════════ */

const getMenuStatsByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId) {
      return res.status(400).json({ message: 'ownerId is required' });
    }

    const business = await Business.findOne({ owner: ownerId });
    if (!business) {
      return res.status(404).json({ message: 'Business not found' });
    }

    const stats = await Menu.getQuickStats(business._id);

    res.json({
      success: true,
      ...stats,
    });
  } catch (error) {
    console.error('[getMenuStatsByAdmin] Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch menu statistics',
      error: error.message
    });
  }
};

const getMenuItemsPaginatedByAdmin = async (req, res) => {
  try {
    const { ownerId } = req.query;
    if (!ownerId) {
      return res.status(400).json({ message: 'ownerId is required' });
    }

    const business = await Business.findOne({ owner: ownerId });
    if (!business) {
      return res.status(404).json({ message: 'Business not found' });
    }

    const {
      page,
      limit,
      category,
      subcategory,
      search,
      filter,
    } = req.query;

    const result = await Menu.paginatedQuery({
      businessId: business._id,
      page,
      limit,
      category,
      subcategory,
      search,
      filter,
    });

    res.json({
      success: true,
      ...result,
    });
  } catch (error) {
    console.error('[getMenuItemsPaginatedByAdmin] Error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch paginated menu items',
      error: error.message
    });
  }
};


/* ------------------------------ Exports ------------------------------ */

module.exports = {
  getMenuStats,
  getMenuStatsByAdmin,
  getMenuItemsPaginated,
  getMenuItemsPaginatedByAdmin,

  // pagination & public
  getMenuItemsPaged,
  getMenuItemsPagedPublic,
  getCategoriesPagedPublic,
  getCategoryItemsPagedPublic,

  getMenuItemsByBusinessType,
  getSubcategoriesByBusinessType,

  // master inventory
  getMasterInventory,
  addItemFromMasterInventory,

  // global admin list
  getAllMenuItemsGlobalPaged,

  // grouped / older endpoints
  getAllMenuItemsOfPublic,
  getAllMenuItems,
  getMenuItem,
  getMenuItemPublicById,

  // store CRUD / bulk
  createMenuItem,
  updateMenuItem,
  deleteMenuItem,
  getAllMenuItemsInstore,
  bulkCreateMenuItems,
  bulkDeleteMenuItems,

  // rename helpers
  renameCategory,
  renameSubcategory,
  getAllProductsPublic,

  // restaurant-specific (details.restaurant stays for metadata only)
  updateNutritionInfo,
  updateRestaurantMeta,
  getFilteredMenuItems,

  // portions & addons now inside variants
  // updatePortions,
  // updateAddonOptions,
  // updatePortionAddonOptions,
  updateVariantOptions,

  // admin per-owner CRUD / bulk
  getAllMenuItemsByAdmin,
  createMenuItemByAdmin,
  updateMenuItemByAdmin,
  deleteMenuItemByAdmin,
  getInstoreMenuByAdmin,
  bulkCreateMenuItemsByAdmin,
  bulkDeleteMenuItemsByAdmin,
  getLowStockItemsByAdmin,
  getExpiringStockItemsByAdmin,

  // clone helpers
  cloneMenuItem,
  cloneMenuItemByAdmin,

  resolveVariantForProduct,
};

module.exports.clearByTypeCache = clearAllMenuCaches;
