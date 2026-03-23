const Category = require("../models/categoryModel");

// Business type normalization map (cached in memory)
const TYPE_MAP = Object.freeze({
  restaurants: "restaurant",
  cloths: "cloth",
  clothes: "cloth",
  clothing: "cloth",
  groceries: "grocery",
  pharmacies: "pharmacy",
});

// Helper function to normalize business type
const normalizeBusinessType = (businessType) => {
  if (!businessType) return null;
  const normalized = String(businessType).toLowerCase().trim();
  return TYPE_MAP[normalized] || normalized;
};

// In-memory cache for categories (optional - use Redis in production)
const categoryCache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

const getCacheKey = (businessType) => `categories:${businessType}`;

const getCachedCategories = (businessType) => {
  const key = getCacheKey(businessType);
  const cached = categoryCache.get(key);
  
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.data;
  }
  
  return null;
};

const setCachedCategories = (businessType, data) => {
  const key = getCacheKey(businessType);
  categoryCache.set(key, {
    data,
    timestamp: Date.now(),
  });
  
  // Auto-cleanup old cache entries
  if (categoryCache.size > 100) {
    const firstKey = categoryCache.keys().next().value;
    categoryCache.delete(firstKey);
  }
};

const getCategories = async (req, res) => {
  try {
    const { businessType } = req.query;

    if (process.env.NODE_ENV !== 'production') {
      console.log("📂 Category API called");
      console.log("📂 Query params:", req.query);
      console.log("📂 User from token:", req.user?._id);
    }

    if (!businessType) {
      return res.status(400).json({
        success: false,
        message: "businessType query parameter is required",
      });
    }

    const finalType = normalizeBusinessType(businessType);

    if (!finalType) {
      return res.status(400).json({
        success: false,
        message: "Invalid businessType provided",
      });
    }

    // Check cache first
    const cached = getCachedCategories(finalType);
    if (cached) {
      if (process.env.NODE_ENV !== 'production') {
        console.log(`📂 Returning cached categories for: "${finalType}"`);
      }
      return res.json({
        success: true,
        businessType: finalType,
        count: cached.length,
        data: cached,
        cached: true,
      });
    }

    if (process.env.NODE_ENV !== 'production') {
      console.log(`📂 Fetching categories for businessType: "${finalType}"`);
    }

    // Optimized query with lean() for better performance
    const categories = await Category.find({ businessType: finalType })
      .select('-__v') // Exclude version key
      .sort({ name: 1 })
      .lean() // Return plain JS objects (faster)
      .exec();

    if (process.env.NODE_ENV !== 'production') {
      console.log(`📂 Found ${categories.length} categories`);
      
      if (categories.length > 0) {
        console.log("📂 Sample categories:", 
          categories.slice(0, 3).map(c => ({ 
            key: c.key, 
            parentKey: c.parentKey 
          }))
        );
      }
    }

    // Cache the results
    setCachedCategories(finalType, categories);

    res.json({
      success: true,
      businessType: finalType,
      count: categories.length,
      data: categories,
      cached: false,
    });
  } catch (err) {
    console.error("❌ Get categories error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to fetch categories",
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  }
};

/* =====================================================
   GET CATEGORIES FOR LOGGED-IN USER'S RESTAURANT
   Route: GET /api/categories/my-business
   Uses restaurantMiddleware (req.restaurant available)
===================================================== */
const getCategoriesForMyBusiness = async (req, res) => {
  try {
    if (process.env.NODE_ENV !== 'production') {
      console.log("📂 My-Business Category API called");
      console.log("📂 Restaurant from middleware:", req.restaurant?._id, req.restaurant?.type);
    }

    const restaurant = req.restaurant;

    if (!restaurant) {
      return res.status(404).json({
        success: false,
        message: "No restaurant found. Make sure restaurantMiddleware is applied.",
      });
    }

    const businessType = normalizeBusinessType(restaurant.type);

    if (!businessType) {
      return res.status(400).json({
        success: false,
        message: "Business type not configured for your restaurant",
      });
    }

    // Check cache first
    const cached = getCachedCategories(businessType);
    if (cached) {
      if (process.env.NODE_ENV !== 'production') {
        console.log(`📂 Returning cached categories for: "${restaurant.name}"`);
      }
      return res.json({
        success: true,
        businessType,
        businessName: restaurant.name,
        count: cached.length,
        data: cached,
        cached: true,
      });
    }

    if (process.env.NODE_ENV !== 'production') {
      console.log(`📂 Fetching categories for: "${restaurant.name}", type: "${businessType}"`);
    }

    // Optimized query with lean()
    const categories = await Category.find({ businessType })
      .select('-__v')
      .sort({ name: 1 })
      .lean()
      .exec();

    if (process.env.NODE_ENV !== 'production') {
      console.log(`📂 Found ${categories.length} categories`);
    }

    // Cache the results
    setCachedCategories(businessType, categories);

    res.json({
      success: true,
      businessType,
      businessName: restaurant.name,
      count: categories.length,
      data: categories,
      cached: false,
    });
  } catch (err) {
    console.error("❌ Get categories for my business error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to fetch categories",
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  }
};

/* =====================================================
   DEBUG: List all categories in database
   Route: GET /api/categories/debug
===================================================== */
const debugCategories = async (req, res) => {
  try {
    // Use lean() for better performance
    const allCategories = await Category.find({})
      .select('businessType key parentKey')
      .lean()
      .exec();
    
    // Group by businessType using reduce (more efficient than forEach)
    const grouped = allCategories.reduce((acc, cat) => {
      if (!acc[cat.businessType]) {
        acc[cat.businessType] = { main: [], sub: [] };
      }
      
      if (cat.parentKey) {
        acc[cat.businessType].sub.push(cat.key);
      } else {
        acc[cat.businessType].main.push(cat.key);
      }
      
      return acc;
    }, {});

    res.json({
      success: true,
      totalCount: allCategories.length,
      byBusinessType: grouped,
    });
  } catch (err) {
    console.error("❌ Debug categories error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to debug categories",
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
  }
};

/* =====================================================
   CACHE MANAGEMENT (Optional utilities)
===================================================== */
const clearCategoryCache = (businessType) => {
  if (businessType) {
    const key = getCacheKey(normalizeBusinessType(businessType));
    categoryCache.delete(key);
  } else {
    categoryCache.clear();
  }
};

const getCacheStats = () => {
  return {
    size: categoryCache.size,
    keys: Array.from(categoryCache.keys()),
  };
};

module.exports = {
  getCategories,
  getCategoriesForMyBusiness,
  debugCategories,
  clearCategoryCache, // Export for use in update/delete operations
  getCacheStats, // Export for monitoring
};