const Order = require("../models/orderModel");
const Menu = require("../models/menuModel");
const Business = require("../models/businessModel");
const mongoose = require("mongoose");
const { ensureFullUrl } = require("../utils/awsS3");

/**
 * Ensures all product photos have full URLs (S3 or local).
 */
const formatProductPhotos = (data) => {
  if (!data) return data;
  if (Array.isArray(data)) {
    return data.map(item => formatProductPhotos(item));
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

const cache = {
  data: new Map(),
  inflight: new Map(), // stampede protection — stores in-flight Promises

  get(key) {
    const item = this.data.get(key);
    if (!item) return undefined;
    if (Date.now() > item.expiry) {
      this.data.delete(key);
      return undefined;
    }
    return item.value;
  },

  // Returns data even if TTL has expired — used for stale-while-revalidate
  getStale(key) {
    const item = this.data.get(key);
    if (!item) return undefined;
    return item.value;
  },

  // Check if a key's TTL has passed (without deleting it)
  isExpired(key) {
    const item = this.data.get(key);
    if (!item) return true;
    return Date.now() > item.expiry;
  },

  set(key, value, ttlMs = 300000) {
    this.data.set(key, {
      value,
      expiry: Date.now() + ttlMs,
      setAt: Date.now(),
    });
  },

  clear() {
    this.data.clear();
  },
};

const FIVE_MINUTES_MS = 300000;

function applyPublicCacheHeaders(res, ttlSeconds = 300) {
  res.set("Cache-Control", `public, max-age=${ttlSeconds}, stale-while-revalidate=60`);
}

/* ===========================
   MASTER BUSINESS CACHE
   =========================== */
let MASTER_BUSINESS_ID = null;

async function getMasterBusinessId() {
  if (MASTER_BUSINESS_ID) return MASTER_BUSINESS_ID;

  try {
    const master = await Business.findOne({
      name: new RegExp("^master business$", "i"),
    }).select("_id").lean();

    MASTER_BUSINESS_ID = master?._id || null;
    return MASTER_BUSINESS_ID;
  } catch (err) {
    console.error("getMasterBusinessId error:", err);
    return null;
  }
}

/* ===========================
   GET PUBLISHED BUSINESS IDS
   =========================== */
async function getPublishedBusinessIds(type = null) {
  const cacheKey = `published_${type || "all"}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  try {
    const query = { status: "published", showToCustomers: { $ne: false } };
    if (type && type !== "all") {
      query.type = { $regex: new RegExp(`^${type}$`, "i") };
    }

    const businesses = await Business.find(query).select("_id").lean();
    const ids = businesses.map(b => b._id);

    cache.set(cacheKey, ids, 300000);
    return ids;
  } catch (err) {
    console.error("getPublishedBusinessIds error:", err);
    return [];
  }
}

/* ===========================
   CATEGORY SALES STATS - FIXED VERSION
   Returns: { restaurant: 150, grocery: 200, pharmacy: 80, cloth: 120 }
   
   This calculates total items sold grouped by business type
   =========================== */
const getCategorySalesStats = async (req, res) => {
  try {
    const cacheKey = "category_sales_stats_v2";
    const cached = cache.get(cacheKey);
    if (cached !== undefined) {
      console.log("📦 Returning cached category sales stats");
      return res.json({ success: true, data: cached });
    }

    console.log("🔍 Calculating category sales stats...");

    // Step 1: Get all completed orders with their items
    const stats = await Order.aggregate([
      // Match only delivered/picked up orders
      {
        $match: {
          status: { $in: ["ORDER_DELIVERED", "ORDER_PICKED_UP"] },
        },
      },

      // Lookup the business for each order
      {
        $lookup: {
          from: "businesses", // MongoDB collection name (usually lowercase plural)
          localField: "restaurantId",
          foreignField: "_id",
          as: "business",
        },
      },

      // Unwind business (each order has one business)
      {
        $unwind: {
          path: "$business",
          preserveNullAndEmptyArrays: false,
        },
      },

      // Only include published businesses
      {
        $match: {
          "business.status": "published",
        },
      },

      // Unwind items to count each item separately
      {
        $unwind: {
          path: "$items",
          preserveNullAndEmptyArrays: false,
        },
      },

      // Group by business type and sum quantities
      {
        $group: {
          _id: "$business.type",
          totalSold: {
            $sum: {
              $ifNull: ["$items.quantity", 1]
            }
          },
          totalOrders: { $sum: 1 },
        },
      },

      // Sort by totalSold descending
      {
        $sort: { totalSold: -1 },
      },
    ]).allowDiskUse(true);

    console.log("📊 Raw aggregation result:", stats);

    // Convert array to object format: { restaurant: 150, grocery: 200, ... }
    const salesData = {};

    // Initialize all categories with 0
    const validTypes = ["restaurant", "grocery", "pharmacy", "cloth"];
    validTypes.forEach(type => {
      salesData[type] = 0;
    });

    // Fill in actual values
    stats.forEach((stat) => {
      if (stat._id && validTypes.includes(stat._id)) {
        salesData[stat._id] = stat.totalSold || 0;
      }
    });

    console.log("✅ Final sales data:", salesData);

    // Cache for 10 minutes
    cache.set(cacheKey, salesData, 600000);

    res.json({ success: true, data: salesData });

  } catch (error) {
    console.error("❌ Error fetching category sales stats:", error);

    // Return default values on error
    res.status(500).json({
      success: false,
      message: "Failed to fetch category sales stats",
      error: error.message,
    });
  }
};

/* ===========================
   DEBUG: CATEGORY SALES STATS
   Use this to debug if the main function isn't working
   =========================== */
const debugCategorySalesStats = async (req, res) => {
  try {
    // Step 1: Check orders collection
    const totalOrders = await Order.countDocuments({});
    const completedOrders = await Order.countDocuments({
      status: { $in: ["ORDER_DELIVERED", "ORDER_PICKED_UP"] }
    });

    // Step 2: Check businesses collection
    const totalBusinesses = await Business.countDocuments({});
    const publishedBusinesses = await Business.countDocuments({ status: "published" });
    const businessTypes = await Business.distinct("type");

    // Step 3: Get a sample order
    const sampleOrder = await Order.findOne({
      status: { $in: ["ORDER_DELIVERED", "ORDER_PICKED_UP"] }
    }).lean();

    // Step 4: If sample order exists, get its business
    let sampleBusiness = null;
    if (sampleOrder?.restaurantId) {
      sampleBusiness = await Business.findById(sampleOrder.restaurantId)
        .select("_id name type status")
        .lean();
    }

    // Step 5: Manual count by type
    const manualStats = {};
    for (const type of ["restaurant", "grocery", "pharmacy", "cloth"]) {
      // Get business IDs of this type
      const businessIds = await Business.find({
        type,
        status: "published"
      }).select("_id").lean();

      const ids = businessIds.map(b => b._id);

      if (ids.length > 0) {
        // Count items sold for these businesses
        const result = await Order.aggregate([
          {
            $match: {
              restaurantId: { $in: ids },
              status: { $in: ["ORDER_DELIVERED", "ORDER_PICKED_UP"] },
            },
          },
          { $unwind: "$items" },
          {
            $group: {
              _id: null,
              totalSold: { $sum: { $ifNull: ["$items.quantity", 1] } },
            },
          },
        ]);

        manualStats[type] = {
          businessCount: ids.length,
          totalSold: result[0]?.totalSold || 0,
        };
      } else {
        manualStats[type] = {
          businessCount: 0,
          totalSold: 0,
        };
      }
    }

    res.json({
      success: true,
      debug: {
        orders: {
          total: totalOrders,
          completed: completedOrders,
        },
        businesses: {
          total: totalBusinesses,
          published: publishedBusinesses,
          types: businessTypes,
        },
        sampleOrder: sampleOrder ? {
          _id: sampleOrder._id,
          status: sampleOrder.status,
          restaurantId: sampleOrder.restaurantId,
          itemsCount: sampleOrder.items?.length || 0,
          items: sampleOrder.items?.slice(0, 2), // Show first 2 items
        } : null,
        sampleBusiness,
        manualStats,
        salesData: Object.fromEntries(
          Object.entries(manualStats).map(([type, data]) => [type, data.totalSold])
        ),
      },
    });
  } catch (error) {
    console.error("Debug error:", error);
    res.status(500).json({ success: false, error: error.message });
  }
};

/* ===========================
   SINGLE PRODUCT (PUBLIC)
   =========================== */
/* ===========================
   PRODUCT LIST (PUBLIC)
   =========================== */
const getProducts = async (req, res) => {
  try {
    const { type, limit = 20 } = req.query;
    const LIMIT = Math.min(Number(limit), 100);

    const products = await Menu.aggregate([
      { $match: { inStock: true } },
      { $sort: { createdAt: -1 } },
      { $limit: LIMIT * 2 },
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
        $match: {
          "business.status": "published",
          "business.showToCustomers": { $ne: false },
          ...(type && type !== "all" ? { "business.type": type } : {}),
        },
      },
      {
        $addFields: {
          businessName: "$business.name",
          businessType: "$business.type",
          type: "$business.type",
          businessCountry: BUSINESS_COUNTRY_EXPR,
          country: BUSINESS_COUNTRY_EXPR,
          currency: {
            $cond: {
              if: { $in: [BUSINESS_COUNTRY_LOWER_EXPR, ["usa", "us", "united states"]] },
              then: "USD",
              else: "INR",
            },
          },
        },
      },
      { $project: { business: 0 } },
      { $limit: LIMIT },
    ]).allowDiskUse(true);

    return res.json(formatProductPhotos(products));
  } catch (err) {
    console.error("Products list error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch products",
      error: err.message,
    });
  }
};

const getSingleProduct = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({
        success: false,
        message: "Invalid product ID format",
      });
    }

    const cacheKey = `product_${id}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) {
      return res.json(cached);
    }

    const product = await Menu.findById(id)
      .populate("businessId", "name type status country address")
      .lean();

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Product not found",
      });
    }

    // Determine currency from business country
    const businessCountry = product.businessId?.country || product.businessId?.address?.country || "india";
    const countryLower = String(businessCountry).trim().toLowerCase();
    const currency = (countryLower === "usa" || countryLower === "us" || countryLower === "united states") ? "USD" : "INR";

    const responseData = {
      ...product,
      businessName: product.businessId?.name || "",
      businessType: product.businessId?.type || "",
      businessCountry: businessCountry,
      country: businessCountry,
      currency: currency,
    };

    const finalResponse = {
      success: true,
      data: formatProductPhotos(responseData),
      business: product.businessId,
    };

    cache.set(cacheKey, finalResponse, 120000);

    res.json(finalResponse);
  } catch (err) {
    console.error("Single product error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to fetch product",
    });
  }
};

/* ===========================
   POPULAR CATEGORIES
   =========================== */
const getPopularCategories = async (req, res) => {
  try {
    const cacheKey = "popular_categories";
    const cached = cache.get(cacheKey);
    if (cached !== undefined) {
      return res.json({ success: true, data: cached });
    }

    const data = await Order.aggregate([
      {
        $match: {
          status: { $in: ["ORDER_DELIVERED", "ORDER_PICKED_UP"] },
        },
      },
      {
        $lookup: {
          from: "businesses",
          localField: "restaurantId",
          foreignField: "_id",
          as: "business",
        },
      },
      { $unwind: "$business" },
      {
        $addFields: {
          category: {
            $cond: [
              {
                $in: [
                  "$business.type",
                  ["restaurant", "grocery", "pharmacy", "cloth"],
                ],
              },
              "$business.type",
              "restaurant",
            ],
          },
        },
      },
      {
        $group: {
          _id: "$category",
          orderCount: { $sum: 1 },
        },
      },
      { $sort: { orderCount: -1 } },
    ]);

    cache.set(cacheKey, data, 600000);

    res.json({ success: true, data });
  } catch (err) {
    console.error("Popular categories error:", err);
    res.status(500).json({ success: false, message: "Failed to fetch categories" });
  }
};

/* ===========================
   HOT SELLING PRODUCTS (BEST SELLERS)
   =========================== */
/* ===========================
   HOT SELLING PRODUCTS (BEST SELLERS)
   Priority: 1. Manual best sellers (productTags includes "best_seller")
             2. Real best sellers from order data
   Always filters: inStock: true (published only)
   =========================== */
/* ===========================
   HOT SELLING PRODUCTS (BEST SELLERS)
   Priority: 1. Manual best sellers (productTags includes "best_seller")
             2. Real best sellers from order data
   Always filters: inStock: true (published only)
   =========================== */
const getHotSellingItems = async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 6, 50);
    const type = req.query.type;
    const category = req.query.category;
    const businessId = req.query.businessId;

    console.log("🔥 Hot Selling Request:", { limit, type, category, businessId });

    // ✅ DISABLE CACHE FOR NOW TO DEBUG
    // const cacheKey = `hot_v4_${limit}_${type || ""}_${category || ""}_${businessId || ""}`;
    // const cached = cache.get(cacheKey);
    // if (cached !== undefined) {
    //   return res.json({ success: true, data: cached });
    // }

    const masterBusinessId = await getMasterBusinessId();

    // ====== STEP 1: Get Manual Best Sellers (Toggle ON) - THESE GO FIRST ======
    const manualQuery = {
      inStock: true,
      productTags: { $in: ["best_seller"] },
    };

    if (businessId && mongoose.Types.ObjectId.isValid(businessId)) {
      manualQuery.businessId = new mongoose.Types.ObjectId(businessId);
    } else if (masterBusinessId) {
      manualQuery.businessId = { $ne: masterBusinessId };
    }

    if (category) {
      manualQuery.category = { $regex: new RegExp(`^${category}$`, "i") };
    }

    console.log("🔍 Manual Best Seller Query:", JSON.stringify(manualQuery));

    const manualBestSellers = await Menu.find(manualQuery)
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();

    console.log(`📦 Found ${manualBestSellers.length} manual best sellers (these go FIRST)`);
    if (manualBestSellers.length > 0) {
      console.log("📦 Manual Best Seller Names:", manualBestSellers.map(p => p.name));
    }

    // Get business info for manual best sellers
    let enrichedManualBestSellers = [];

    if (manualBestSellers.length > 0) {
      const manualBusinessIds = [...new Set(manualBestSellers.map(p => p.businessId?.toString()).filter(Boolean))];

      const businessQuery = {
        _id: { $in: manualBusinessIds.map(id => new mongoose.Types.ObjectId(id)) },
        status: "published",
        showToCustomers: { $ne: false },
      };
      if (type && type !== "all") {
        businessQuery.type = { $regex: new RegExp(`^${type}$`, "i") };
      }

      const manualBusinesses = await Business.find(businessQuery)
        .select("name type online operatingHours status country address")
        .lean();

      const manualBusinessMap = {};
      manualBusinesses.forEach(b => { manualBusinessMap[b._id.toString()] = b; });

      enrichedManualBestSellers = manualBestSellers
        .filter(item => manualBusinessMap[item.businessId?.toString()])
        .map(item => {
          const business = manualBusinessMap[item.businessId?.toString()] || {};
          return {
            ...item,
            businessName: business.name || "",
            businessType: business.type || "",
            type: business.type || "",
            online: business.online !== false,
            operatingHours: business.operatingHours || null,
            businessStatus: business.status || "published",
            totalPrice: item.totalPrice ?? item.price ?? item.mrp ?? 0,
            salePrice: item.salePrice ?? 0,
            discountPercentage: item.discountPercentage ?? 0,
            loose: item.loose === true,
            customQuantityOptions: item.customQuantityOptions || [],
            isManualBestSeller: true, // ✅ Mark as manual
            totalSold: 9999, // ✅ High number to indicate priority
            revenue: 0,
            orderCount: 0,
            businessCountry: business.address?.country || business.country || "india",
            country: business.address?.country || business.country || "india",
            currency: ["usa", "us", "united states"].includes(String(business.address?.country || business.country || "india").trim().toLowerCase()) ? "USD" : "INR",
          };
        });

      console.log(`✅ Enriched ${enrichedManualBestSellers.length} manual best sellers`);
    }

    // Track IDs to exclude from real best sellers
    const manualIds = enrichedManualBestSellers.map(item => item._id.toString());
    const remainingLimit = limit - enrichedManualBestSellers.length;

    console.log(`📊 Manual items: ${enrichedManualBestSellers.length}, Need ${remainingLimit} more from real best sellers`);

    // ====== STEP 2: Get Real Best Sellers (THESE GO AFTER MANUAL) ======
    let realBestSellers = [];

    if (remainingLimit > 0) {
      const businessMatch = {
        "business.status": "published",
        "business.showToCustomers": { $ne: false },
      };
      if (type && type !== "all") {
        businessMatch["business.type"] = { $regex: new RegExp(`^${type}$`, "i") };
      }

      const orderMatch = {
        status: { $in: ["ORDER_DELIVERED", "ORDER_PICKED_UP"] },
      };

      if (businessId && mongoose.Types.ObjectId.isValid(businessId)) {
        orderMatch.restaurantId = new mongoose.Types.ObjectId(businessId);
      }

      // Convert manual IDs to ObjectIds for exclusion
      const excludeIds = manualIds
        .map(id => {
          try { return new mongoose.Types.ObjectId(id); }
          catch (e) { return null; }
        })
        .filter(Boolean);

      const pipeline = [
        { $match: orderMatch },
        { $unwind: "$items" },
        {
          $group: {
            _id: "$items.itemId",
            totalSold: { $sum: "$items.quantity" },
            revenue: { $sum: "$items.lineTotal" },
            orderCount: { $sum: 1 },
          },
        },
        { $sort: { totalSold: -1 } },
        { $limit: limit * 3 },

        {
          $lookup: {
            from: "menus",
            localField: "_id",
            foreignField: "_id",
            as: "product",
          },
        },
        { $unwind: "$product" },
        { $match: { "product.inStock": true } },

        // ✅ Exclude manual best sellers
        ...(excludeIds.length > 0
          ? [{ $match: { "product._id": { $nin: excludeIds } } }]
          : []),

        ...(businessId && mongoose.Types.ObjectId.isValid(businessId)
          ? [{ $match: { "product.businessId": new mongoose.Types.ObjectId(businessId) } }]
          : []),

        ...(masterBusinessId && !businessId
          ? [{ $match: { "product.businessId": { $ne: masterBusinessId } } }]
          : []),

        ...(category
          ? [{ $match: { "product.category": { $regex: new RegExp(`^${category}$`, "i") } } }]
          : []),

        {
          $lookup: {
            from: "businesses",
            localField: "product.businessId",
            foreignField: "_id",
            as: "business",
          },
        },
        { $unwind: { path: "$business", preserveNullAndEmptyArrays: false } },
        { $match: businessMatch },
        { $limit: remainingLimit },

        {
          $project: {
            _id: "$product._id",
            name: "$product.name",
            description: "$product.description",
            category: "$product.category",
            subcategory: "$product.subcategory",
            photos: { $ifNull: ["$product.photos", []] },
            image: { $ifNull: ["$product.image", { $ifNull: ["$product.photos", []] }] },
            mrp: "$product.mrp",
            inStock: "$product.inStock",
            unit: "$product.unit",
            unitValue: "$product.unitValue",
            foodType: "$product.foodType",
            businessId: "$product.businessId",
            loose: { $ifNull: ["$product.loose", false] },
            customQuantityOptions: { $ifNull: ["$product.customQuantityOptions", []] },
            productTags: { $ifNull: ["$product.productTags", []] },

            totalSold: 1,
            revenue: 1,
            orderCount: 1,

            businessName: "$business.name",
            businessType: "$business.type",
            type: "$business.type",

            totalPrice: {
              $ifNull: [
                "$product.totalPrice",
                { $ifNull: ["$product.price", { $ifNull: ["$product.mrp", 0] }] },
              ],
            },
            salePrice: { $ifNull: ["$product.salePrice", 0] },
            discountPercentage: { $ifNull: ["$product.discountPercentage", 0] },

            online: {
              $cond: {
                if: { $eq: ["$business.online", false] },
                then: false,
                else: true
              }
            },
            operatingHours: { $ifNull: ["$business.operatingHours", null] },
            businessStatus: "$business.status",
            isManualBestSeller: { $literal: false }, // ✅ Not manual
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
      ];

      try {
        realBestSellers = await Order.aggregate(pipeline).allowDiskUse(true);
        console.log(`📊 Found ${realBestSellers.length} real best sellers (these go AFTER manual)`);
        if (realBestSellers.length > 0) {
          console.log("📊 Real Best Seller Names:", realBestSellers.slice(0, 3).map(p => p.name));
        }
      } catch (aggError) {
        console.error("Aggregation error:", aggError);
        realBestSellers = [];
      }
    }

    // ====== STEP 3: COMBINE - MANUAL FIRST, THEN REAL ======
    const combinedResults = [];

    // ✅ ADD MANUAL BEST SELLERS FIRST
    for (const item of enrichedManualBestSellers) {
      combinedResults.push(item);
    }

    // ✅ THEN ADD REAL BEST SELLERS
    for (const item of realBestSellers) {
      combinedResults.push(item);
    }

    // Limit to requested amount
    const finalResults = combinedResults.slice(0, limit);

    console.log(`🎯 FINAL ORDER (${finalResults.length} items):`);
    finalResults.forEach((item, idx) => {
      console.log(`   ${idx + 1}. ${item.name} - isManual: ${item.isManualBestSeller}`);
    });

    // ====== STEP 4: Fallback if no results ======
    if (finalResults.length === 0) {
      console.log("📦 Using fallback - getting any published products");

      const fallbackQuery = { inStock: true };
      if (masterBusinessId) {
        fallbackQuery.businessId = { $ne: masterBusinessId };
      }

      const globalFallback = await Menu.aggregate([
        { $match: fallbackQuery },
        { $sort: { createdAt: -1 } },
        { $limit: limit },
        {
          $lookup: {
            from: "businesses",
            localField: "businessId",
            foreignField: "_id",
            as: "business",
          },
        },
        { $unwind: { path: "$business", preserveNullAndEmptyArrays: true } },
        { $match: { "business.status": "published", "business.showToCustomers": { $ne: false } } },
        {
          $addFields: {
            businessName: "$business.name",
            businessType: "$business.type",
            type: "$business.type",
            online: { $ifNull: ["$business.online", true] },
            operatingHours: { $ifNull: ["$business.operatingHours", null] },
            businessStatus: "$business.status",
            isFallback: true,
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
      ]).allowDiskUse(true);

      return res.json({ success: true, data: formatProductPhotos(globalFallback) });
    }

    return res.json({ success: true, data: formatProductPhotos(finalResults) });

  } catch (error) {
    console.error("❌ Hot selling error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch hot selling items",
      error: error.message,
    });
  }
};

const getHighDiscountProducts = async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 4, 50);
    const type = req.query.type;
    const category = req.query.category;

    const cacheKey = `discount_${limit}_${type || ""}_${category || ""}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) {
      return res.json({ success: true, data: cached });
    }

    const masterBusinessId = await getMasterBusinessId();

    const initialMatch = {
      discountPercentage: { $gt: 0 },
      inStock: true,
    };

    if (masterBusinessId) {
      initialMatch.businessId = { $ne: masterBusinessId };
    }

    if (category) {
      initialMatch.category = { $regex: new RegExp(`^${category}$`, "i") };
    }

    const businessMatch = { "business.status": "published" };
    if (type && type !== "all") {
      businessMatch["business.type"] = { $regex: new RegExp(`^${type}$`, "i") };
    }

    const pipeline = [
      { $match: initialMatch },
      { $sort: { discountPercentage: -1 } },
      { $limit: limit * 3 },
      {
        $lookup: {
          from: "businesses",
          localField: "businessId",
          foreignField: "_id",
          as: "business",
        },
      },
      { $unwind: "$business" },
      { $match: businessMatch },
      { $limit: limit },
      {
        $addFields: {
          businessName: "$business.name",
          businessType: "$business.type",
        },
      },
      {
        $project: { business: 0 },
      },
    ];

    const products = await Menu.aggregate(pipeline).allowDiskUse(true);

    const formattedProducts = formatProductPhotos(products);
    cache.set(cacheKey, formattedProducts, 300000);

    res.json(formattedProducts);
  } catch (error) {
    console.error("High discount error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch high discount products",
    });
  }
};

/* ===========================
   STORE DEALS (BEST PER STORE)
   =========================== */
const getStoreDeals = async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 4, 50);

    const cacheKey = `store_deals_${limit}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) {
      return res.json({ success: true, data: cached });
    }

    const masterBusinessId = await getMasterBusinessId();

    const initialMatch = {
      discountPercentage: { $gt: 0 },
      inStock: true,
    };

    if (masterBusinessId) {
      initialMatch.businessId = { $ne: masterBusinessId };
    }

    const deals = await Menu.aggregate([
      { $match: initialMatch },
      { $sort: { discountPercentage: -1 } },
      {
        $group: {
          _id: "$businessId",
          maxDiscount: { $first: "$discountPercentage" },
          product: { $first: "$$ROOT" },
        },
      },
      { $sort: { maxDiscount: -1 } },
      {
        $lookup: {
          from: "businesses",
          localField: "_id",
          foreignField: "_id",
          as: "business",
        },
      },
      { $unwind: "$business" },
      { $match: { "business.status": "published" } },
      { $limit: limit },
    ]).allowDiskUse(true);

    const responseData = deals.map((d) => ({
      _id: d._id,
      businessId: d._id,
      businessName: d.business.name,
      type: d.business.type,

      imageUrl: ensureFullUrl(d.business.images?.profile || d.business.images?.logo || null),

      maxDiscount: d.maxDiscount,
      product: d.product,
    }));

    cache.set(cacheKey, responseData, 300000);

    res.json(formatProductPhotos(responseData));
  } catch (error) {
    console.error("Store deals error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch store deals",
    });
  }
};

/* ===========================
   NEW ARRIVALS — CORE FETCH LOGIC
   =========================== */
async function fetchAndCacheNewArrivals(cacheKey, limit, skip, type, businessId) {
  const masterBusinessId = await getMasterBusinessId().catch(() => null);

  const bizQuery = {
    status: "published",
    showToCustomers: { $ne: false },
  };
  if (type && type !== "all") {
    bizQuery.type = { $regex: new RegExp(`^${type}$`, "i") };
  }
  if (businessId && mongoose.Types.ObjectId.isValid(businessId)) {
    bizQuery._id = new mongoose.Types.ObjectId(businessId);
  } else if (masterBusinessId) {
    bizQuery._id = { $ne: masterBusinessId };
  }

  const businesses = await Business.find(bizQuery)
    .select("name type online operatingHours country address status")
    .lean();

  if (businesses.length === 0) {
    cache.set(cacheKey, [], 300000);
    return [];
  }

  const businessIds = businesses.map((b) => b._id);
  const businessMap = new Map(businesses.map((b) => [b._id.toString(), b]));

  const query = {
    productStatus: "published",
    inStock: true,
    status: { $ne: "deleted" },
    businessId: { $in: businessIds },
  };

  const products = await Menu.find(query)
    .sort({ _id: -1 })
    .limit(limit * 2) 
    .lean();

  const twoMonthsAgo = new Date();
  twoMonthsAgo.setMonth(twoMonthsAgo.getMonth() - 2);

  const formatted = products.map((p) => {
    const b = businessMap.get(p.businessId?.toString());
    if (!b) return null;

    const country = b.address?.country || b.country || "india";
    const countryLower = String(country).trim().toLowerCase();
    const currency = (countryLower === "usa" || countryLower === "us") ? "USD" : "INR";

    const isNew = 
        (p.createdAt && new Date(p.createdAt) >= twoMonthsAgo) ||
        (Array.isArray(p.productTags) && p.productTags.includes("new_arrival"));

    let finalImage = p.image;
    let finalPhotos = p.photos || [];
    if (!finalImage && finalPhotos.length > 0) finalImage = finalPhotos[0];

    if (!finalImage) {
      const bType = (b.type || "").toLowerCase();
      if (bType.includes("restaurant")) finalImage = "uploads/category-restaurant.jpeg";
      else if (bType.includes("grocery")) finalImage = "uploads/category-grocery.jpeg";
      else if (bType.includes("pharmacy")) finalImage = "uploads/category-pharmacy.jpg";
      else if (bType.includes("cloth")) finalImage = "uploads/category-clothing.jpeg";
      else finalImage = "uploads/generic_image.jpeg";
    }

    return {
      _id: p._id,
      name: p.name,
      photos: finalPhotos.slice(0, 1),
      image: finalImage,
      totalPrice: p.totalPrice ?? p.price ?? p.mrp ?? 0,
      salePrice: p.salePrice ?? 0,
      unit: p.unit,
      unitValue: p.unitValue,
      inStock: p.inStock,
      loose: p.loose,
      businessId: p.businessId,
      businessName: b.name,
      businessType: b.type,
      type: b.type,
      online: b.online !== false,
      operatingHours: b.operatingHours || null,
      country,
      currency,
      isNew,
      createdAt: p.createdAt,
    };
  }).filter(Boolean);

  const finalResults = formatted.slice(skip, skip + limit);
  cache.set(cacheKey, finalResults, 300000);
  return finalResults;
}

/* ===========================
   NEW ARRIVALS — ROUTE HANDLER
   =========================== */
const getNewArrivals = async (req, res) => {
  try {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(Number(req.query.limit) || 30, 200);
    const skip = (page - 1) * limit;
    const type = req.query.category; 
    const businessId = req.query.businessId;
    const refresh = req.query.refresh === "true";

    const cacheKey = `new_arrivals_v11_${limit}_${page}_${type || "all"}_${businessId || "global"}`;

    if (!refresh) {
      const freshData = cache.get(cacheKey);
      if (freshData !== undefined) {
        applyPublicCacheHeaders(res);
        return res.json({ success: true, data: formatProductPhotos(freshData) });
      }
    }

    if (!refresh) {
      const staleData = cache.getStale(cacheKey);
      if (staleData !== undefined) {
        applyPublicCacheHeaders(res);
        res.json({ success: true, data: formatProductPhotos(staleData) });

        if (!cache.inflight.has(cacheKey)) {
          const bgPromise = fetchAndCacheNewArrivals(cacheKey, limit, skip, type, businessId)
            .catch((err) => console.error("Background revalidate error:", err))
            .finally(() => cache.inflight.delete(cacheKey));
          cache.inflight.set(cacheKey, bgPromise);
        }
        return;
      }
    }

    if (cache.inflight.has(cacheKey)) {
      try {
        const result = await cache.inflight.get(cacheKey);
        applyPublicCacheHeaders(res);
        return res.json({ success: true, data: formatProductPhotos(result || []) });
      } catch { }
    }

    const fetchPromise = fetchAndCacheNewArrivals(cacheKey, limit, skip, type, businessId);
    cache.inflight.set(cacheKey, fetchPromise);

    try {
      const result = await fetchPromise;
      applyPublicCacheHeaders(res);
      return res.json({ success: true, data: formatProductPhotos(result) });
    } finally {
      cache.inflight.delete(cacheKey);
    }
  } catch (error) {
    console.error("❌ Fast New Arrivals Error:", error);
    return res.status(500).json({ success: false, message: "Error fetching data" });
  }
};

/* ===========================
   RELATED PRODUCTS
   =========================== */
const getRelatedProducts = async (req, res) => {
  try {
    const { productId, limit = 10 } = req.query;
    const LIMIT = Math.min(Number(limit), 50);

    if (!productId || !mongoose.Types.ObjectId.isValid(productId)) {
      return res.json({ success: true, data: [] });
    }

    const cacheKey = `related_${productId}_${LIMIT}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) {
      return res.json({ success: true, data: cached });
    }

    const currentProduct = await Menu.findById(productId)
      .select("name category businessId")
      .lean();

    if (!currentProduct) {
      return res.json({ success: true, data: [] });
    }

    const business = await Business.findById(currentProduct.businessId)
      .select("type status")
      .lean();

    if (!business || business.status !== "published") {
      return res.json({ success: true, data: [] });
    }

    const excludedId = new mongoose.Types.ObjectId(productId);
    const currentProductName = currentProduct.name.toLowerCase().trim();

    const publishedBusinessIds = await getPublishedBusinessIds(business.type);

    if (!publishedBusinessIds.length) {
      return res.json({ success: true, data: [] });
    }

    const relatedProducts = [];
    const usedNames = new Set([currentProductName]);

    const hasValidCategory =
      currentProduct.category &&
      currentProduct.category.toLowerCase() !== "uncategorized";

    if (hasValidCategory) {
      const categoryProducts = await Menu.aggregate([
        {
          $match: {
            _id: { $ne: excludedId },
            inStock: true,
            businessId: { $in: publishedBusinessIds },
            category: { $regex: `^${currentProduct.category}$`, $options: "i" },
          },
        },
        {
          $addFields: {
            normalizedName: { $toLower: { $trim: { input: "$name" } } },
          },
        },
        { $match: { normalizedName: { $ne: currentProductName } } },
        {
          $group: {
            _id: "$normalizedName",
            product: { $first: "$$ROOT" },
          },
        },
        { $replaceRoot: { newRoot: "$product" } },
        { $sort: { createdAt: -1 } },
        { $limit: LIMIT },
        { $project: { normalizedName: 0 } },
      ]);

      for (const p of categoryProducts) {
        usedNames.add(p.name.toLowerCase().trim());
        relatedProducts.push(p);
      }
    }

    const remaining = LIMIT - relatedProducts.length;

    if (remaining > 0) {
      const fallbackProducts = await Menu.aggregate([
        {
          $match: {
            _id: { $ne: excludedId },
            inStock: true,
            businessId: { $in: publishedBusinessIds },
          },
        },
        {
          $addFields: {
            normalizedName: { $toLower: { $trim: { input: "$name" } } },
          },
        },
        { $match: { normalizedName: { $nin: Array.from(usedNames) } } },
        {
          $group: {
            _id: "$normalizedName",
            product: { $first: "$$ROOT" },
          },
        },
        { $replaceRoot: { newRoot: "$product" } },
        { $sort: { createdAt: -1 } },
        { $limit: remaining },
        { $project: { normalizedName: 0 } },
      ]);

      relatedProducts.push(...fallbackProducts);
    }

    cache.set(cacheKey, relatedProducts, 180000);

    res.json(formatProductPhotos(relatedProducts));
  } catch (err) {
    console.error("Related products error:", err);
    res.status(500).json({ success: false, message: "Failed to fetch related products" });
  }
};

/* ===========================
   POPULAR SUBCATEGORIES (PER STORE)
   =========================== */
const getPopularSubcategoriesByBusiness = async (req, res) => {
  try {
    const { businessId, type, parentKey } = req.query;
    const limit = Math.min(Number(req.query.limit) || 20, 50);

    if (!businessId || !mongoose.Types.ObjectId.isValid(businessId)) {
      return res.status(400).json({
        success: false,
        message: "Valid businessId is required",
      });
    }

    const cacheKey = `pop_subcats_${businessId}_${type || ""}_${parentKey || ""}_${limit}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) {
      return res.json({ success: true, data: cached });
    }

    const orderMatch = {
      restaurantId: new mongoose.Types.ObjectId(businessId),
      status: { $in: ["ORDER_DELIVERED", "ORDER_PICKED_UP"] },
    };

    const businessMatch = {
      "business._id": new mongoose.Types.ObjectId(businessId),
      "business.status": "published",
    };
    if (type && type !== "all") {
      businessMatch["business.type"] = { $regex: new RegExp(`^${type}$`, "i") };
    }

    const pipeline = [
      { $match: orderMatch },
      { $unwind: "$items" },
      {
        $lookup: {
          from: "menus",
          localField: "items.itemId",
          foreignField: "_id",
          as: "product",
        },
      },
      { $unwind: "$product" },
      {
        $lookup: {
          from: "businesses",
          localField: "product.businessId",
          foreignField: "_id",
          as: "business",
        },
      },
      { $unwind: "$business" },
      { $match: businessMatch },
      {
        $lookup: {
          from: "categories",
          localField: "product.category",
          foreignField: "key",
          as: "cat",
        },
      },
      { $unwind: "$cat" },
      { $match: { "cat.parentKey": { $ne: null } } },
      ...(parentKey ? [{ $match: { "cat.parentKey": parentKey } }] : []),
      {
        $group: {
          _id: "$cat.key",
          soldCount: { $sum: "$items.quantity" },
          orderCount: { $sum: 1 },
          name: { $first: "$cat.name" },
          parentKey: { $first: "$cat.parentKey" },
          categoryId: { $first: "$cat._id" },
          emoji: { $first: "$cat.emoji" },
          icon: { $first: "$cat.icon" },
        },
      },
      { $sort: { soldCount: -1, orderCount: -1 } },
      { $limit: limit },
      {
        $project: {
          _id: 0,
          key: "$_id",
          name: 1,
          parentKey: 1,
          soldCount: 1,
          orderCount: 1,
          categoryId: 1,
          emoji: 1,
          icon: 1,
        },
      },
    ];

    const data = await Order.aggregate(pipeline).allowDiskUse(true);

    cache.set(cacheKey, data, 600000);
    return res.json({ success: true, data });
  } catch (err) {
    console.error("Popular subcategories (business) error:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch popular subcategories",
    });
  }
};

/* ===========================
   CACHE MANAGEMENT
   =========================== */
const clearCache = (req, res) => {
  cache.clear();
  MASTER_BUSINESS_ID = null;
  res.json({ success: true, message: "Cache cleared" });
};

/* ===========================
   SERVER WARM-UP
   =========================== */
async function warmUpCache() {
  console.log("🔥 Warming up new arrivals cache...");

  const tasks = [
    fetchAndCacheNewArrivals("new_arrivals_v11_30_1_all", 30, 0, null, null),
    fetchAndCacheNewArrivals("new_arrivals_v11_30_1_restaurant", 30, 0, "restaurant", null),
    fetchAndCacheNewArrivals("new_arrivals_v11_30_1_grocery", 30, 0, "grocery", null),
    fetchAndCacheNewArrivals("new_arrivals_v11_30_1_pharmacy", 30, 0, "pharmacy", null),
  ];

  const results = await Promise.allSettled(tasks);
  const succeeded = results.filter((r) => r.status === "fulfilled").length;
  const failed = results.filter((r) => r.status === "rejected").length;
  console.log(`✅ Cache warm-up done — ${succeeded} succeeded, ${failed} failed`);
}

// Delay first warm-up by 3 s to let Mongoose finish connecting
setTimeout(warmUpCache, 3000);

// Re-warm every 4 min (TTL is 5 min) — cache never goes cold
setInterval(warmUpCache, 4 * 60 * 1000);

/* ===========================
   EXPORTS
   =========================== */
module.exports = {
  // Core product endpoints
  getProducts,
  getSingleProduct,
  getHotSellingItems,
  getHighDiscountProducts,
  getStoreDeals,
  getNewArrivals,
  getRelatedProducts,
  getPopularSubcategoriesByBusiness,

  // Category endpoints
  getPopularCategories,
  getCategorySalesStats,
  debugCategorySalesStats,

  // Cache management
  clearCache,
};
