const MenuItem = require("../models/MenuItem");
const Restaurant = require("../models/Restaurant");
const levenshtein = require("fast-levenshtein");

// ============ HELPER FUNCTIONS ============

function compressPhonetic(str = "") {
  return str
    .toLowerCase()
    .replace(/[aeiou]/g, "") // remove vowels
    .replace(/(.)\1+/g, "$1") // remove repeats
    .slice(0, 6); // keep stable length
}

function normalizeSearch(text = "") {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\u0C00-\u0C7F ]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractCanonicalKeys(menuItems, query) {
  const q = query.toLowerCase();
  const qPhonetic = compressPhonetic(q);
  const canonicals = new Set();

  for (const item of menuItems) {
    for (const key of item.searchKeys || []) {
      const k = key.toLowerCase();
      const kPhonetic = compressPhonetic(k);

      let matched = false;

      // 1. Direct / substring match
      if (k.includes(q) || q.includes(k)) {
        matched = true;
      }

      // 2. Phonetic match for typo tolerance
      else if (
        qPhonetic &&
        kPhonetic &&
        Math.abs(qPhonetic.length - kPhonetic.length) <= 4 &&
        levenshtein.get(qPhonetic, kPhonetic) <= 1
      ) {
        matched = true;
      }

      if (matched) {
        for (const sk of item.searchKeys || []) {
          canonicals.add(sk.toLowerCase());
        }
      }
    }
  }

  return Array.from(canonicals);
}

// Build prefix regex based on word length
function buildPrefixRegexes(parts) {
  return parts.map((p) => {
    if (p.length <= 2) return p;
    if (p.length <= 4) return p.slice(0, 3);
    if (p.length <= 6) return p.slice(0, 4);
    return p.slice(0, 5);
  }).filter(Boolean);
}

// ============ SEARCH PRODUCTS ============

exports.searchProducts = async (req, res) => {
  try {
    const { query, limit = 20, page = 1, category, restaurantId } = req.query;

    if (!query || query.trim().length < 1) {
      return res.status(200).json({
        success: true,
        data: {
          items: [],
          total: 0,
          page: parseInt(page),
          limit: parseInt(limit),
        },
      });
    }

    const keyword = normalizeSearch(query);
    const parts = keyword.split(" ").filter(Boolean);
    const prefixRegexes = buildPrefixRegexes(parts);
    const regexPattern = prefixRegexes.join("|");
    const skip = (parseInt(page) - 1) * parseInt(limit);

    // Build initial filter
    const baseFilter = {
      isAvailable: { $ne: false },
      isDeleted: { $ne: true },
    };

    if (category) {
      baseFilter.category = { $regex: category, $options: "i" };
    }

    if (restaurantId) {
      baseFilter.restaurantId = restaurantId;
    }

    // Search with searchKeys if available, fallback to basic fields
    const menuItems = await MenuItem.find({
      ...baseFilter,
      $or: [
        { searchKeys: { $elemMatch: { $regex: regexPattern, $options: "i" } } },
        { name: { $regex: keyword, $options: "i" } },
        { description: { $regex: keyword, $options: "i" } },
        { category: { $regex: keyword, $options: "i" } },
        { brand: { $regex: keyword, $options: "i" } },
        { tags: { $regex: keyword, $options: "i" } },
      ],
    })
      .select("name price photos category description restaurantId brand tags displayPrice searchKeys")
      .populate("restaurantId", "businessName logo")
      .limit(100) // Get more for filtering
      .lean();

    // Extract canonical keys
    const canonicalKeys = extractCanonicalKeys(menuItems, keyword);

    // Direct exact matches
    const directMatches = menuItems.filter((item) =>
      item.searchKeys?.some((k) => k.toLowerCase() === keyword)
    );

    // Canonical matches
    const canonicalMatches = menuItems.filter((item) =>
      item.searchKeys?.some((k) => canonicalKeys.includes(k.toLowerCase()))
    );

    // Fallback matches (name/description based)
    const fallbackMatches = menuItems.filter((item) => {
      const nameMatch = item.name?.toLowerCase().includes(keyword);
      const descMatch = item.description?.toLowerCase().includes(keyword);
      const categoryMatch = item.category?.toLowerCase().includes(keyword);
      const brandMatch = item.brand?.toLowerCase().includes(keyword);
      return nameMatch || descMatch || categoryMatch || brandMatch;
    });

    // Merge & dedupe
    const allMatches = Array.from(
      new Map(
        [...directMatches, ...canonicalMatches, ...fallbackMatches].map((i) => [
          String(i._id),
          i,
        ])
      ).values()
    );

    const total = allMatches.length;
    const paginatedItems = allMatches.slice(skip, skip + parseInt(limit));

    const formattedItems = paginatedItems.map((item) => ({
      _id: item._id,
      name: item.name,
      price: item.displayPrice || item.price,
      photos: item.photos || [],
      category: item.category,
      description: item.description,
      restaurantId: item.restaurantId?._id || item.restaurantId,
      restaurantName: item.restaurantId?.businessName,
      restaurantLogo: item.restaurantId?.logo,
      brand: item.brand,
      tags: item.tags,
    }));

    return res.status(200).json({
      success: true,
      data: {
        items: formattedItems,
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        hasMore: skip + paginatedItems.length < total,
      },
    });
  } catch (error) {
    console.error("Search Products Error:", error);
    return res.status(500).json({
      success: false,
      message: "Error searching products",
      error: error.message,
    });
  }
};

// ============ SEARCH SUPPLIERS ============

exports.searchSuppliers = async (req, res) => {
  try {
    const { query, limit = 10, page = 1, category, city } = req.query;

    if (!query || query.trim().length < 1) {
      return res.status(200).json({
        success: true,
        data: {
          suppliers: [],
          total: 0,
          page: parseInt(page),
          limit: parseInt(limit),
        },
      });
    }

    const searchQuery = normalizeSearch(query);
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const filter = {
      $or: [
        { businessName: { $regex: searchQuery, $options: "i" } },
        { description: { $regex: searchQuery, $options: "i" } },
        { category: { $regex: searchQuery, $options: "i" } },
        { businessType: { $regex: searchQuery, $options: "i" } },
        { "address.city": { $regex: searchQuery, $options: "i" } },
        { tags: { $regex: searchQuery, $options: "i" } },
      ],
      isActive: { $ne: false },
      isDeleted: { $ne: true },
    };

    if (category) {
      filter.category = { $regex: category, $options: "i" };
    }

    if (city) {
      filter["address.city"] = { $regex: city, $options: "i" };
    }

    const [suppliers, total] = await Promise.all([
      Restaurant.find(filter)
        .select("businessName logo category businessType description address rating reviewCount photos")
        .sort({ rating: -1, businessName: 1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      Restaurant.countDocuments(filter),
    ]);

    const formattedSuppliers = suppliers.map((supplier) => ({
      _id: supplier._id,
      name: supplier.businessName,
      businessName: supplier.businessName,
      logo: supplier.logo,
      photos: supplier.photos || [],
      category: supplier.category,
      businessType: supplier.businessType,
      description: supplier.description,
      address: supplier.address,
      city: supplier.address?.city,
      rating: supplier.rating,
      reviewCount: supplier.reviewCount,
    }));

    return res.status(200).json({
      success: true,
      data: {
        suppliers: formattedSuppliers,
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        hasMore: skip + suppliers.length < total,
      },
    });
  } catch (error) {
    console.error("Search Suppliers Error:", error);
    return res.status(500).json({
      success: false,
      message: "Error searching suppliers",
      error: error.message,
    });
  }
};

// ============ AUTOCOMPLETE WITH REAL-TIME SUGGESTIONS ============

exports.searchAutocomplete = async (req, res) => {
  try {
    const { query, type = "all", limit = 10 } = req.query;

    // When search is clicked (empty query) - show popular/recent items
    if (!query || query.trim().length < 1) {
      const [recentProducts, topSuppliers, popularKeywords] = await Promise.all([
        // Recent/Popular products
        MenuItem.find({
          isAvailable: { $ne: false },
          isDeleted: { $ne: true },
        })
          .select("name price photos category restaurantId displayPrice searchKeys")
          .populate("restaurantId", "businessName logo")
          .sort({ createdAt: -1 })
          .limit(parseInt(limit))
          .lean(),
        
        // Top rated suppliers
        Restaurant.find({
          isActive: { $ne: false },
          isDeleted: { $ne: true },
        })
          .select("businessName logo category businessType rating")
          .sort({ rating: -1 })
          .limit(5)
          .lean(),
        
        // Get popular search keywords from products
        MenuItem.aggregate([
          { $match: { isAvailable: { $ne: false }, isDeleted: { $ne: true } } },
          { $unwind: "$searchKeys" },
          { $group: { _id: "$searchKeys", count: { $sum: 1 } } },
          { $sort: { count: -1 } },
          { $limit: 10 },
        ]),
      ]);

      return res.status(200).json({
        success: true,
        data: {
          products: recentProducts.map((p) => ({
            _id: p._id,
            name: p.name,
            price: p.displayPrice || p.price,
            photos: p.photos || [],
            category: p.category,
            restaurantId: p.restaurantId?._id || p.restaurantId,
            restaurantName: p.restaurantId?.businessName,
            restaurantLogo: p.restaurantId?.logo,
            type: "product",
          })),
          suppliers: topSuppliers.map((s) => ({
            _id: s._id,
            name: s.businessName,
            businessName: s.businessName,
            logo: s.logo,
            category: s.category,
            businessType: s.businessType,
            rating: s.rating,
            type: "supplier",
          })),
          suggestions: popularKeywords.map((k) => k._id).filter(Boolean),
          isDefaultResults: true,
        },
      });
    }

    // Real-time search as user types
    const keyword = normalizeSearch(query);
    const parts = keyword.split(" ").filter(Boolean);
    const prefixRegexes = buildPrefixRegexes(parts);
    const regexPattern = prefixRegexes.join("|");

    let products = [];
    let suppliers = [];
    let keywordSuggestions = new Set();

    // Search products
    if (type === "all" || type === "products") {
      const menuItems = await MenuItem.find({
        $or: [
          { searchKeys: { $elemMatch: { $regex: regexPattern, $options: "i" } } },
          { name: { $regex: keyword, $options: "i" } },
          { category: { $regex: keyword, $options: "i" } },
          { brand: { $regex: keyword, $options: "i" } },
        ],
        isAvailable: { $ne: false },
        isDeleted: { $ne: true },
      })
        .select("name price photos category restaurantId displayPrice searchKeys brand")
        .populate("restaurantId", "businessName logo")
        .limit(50)
        .lean();

      // Extract canonical keys for better matching
      const canonicalKeys = extractCanonicalKeys(menuItems, keyword);

      // Filter and collect suggestions
      const filteredItems = menuItems.filter((item) => {
        const nameMatch = item.name?.toLowerCase().includes(keyword);
        const categoryMatch = item.category?.toLowerCase().includes(keyword);
        const brandMatch = item.brand?.toLowerCase().includes(keyword);
        const keyMatch = item.searchKeys?.some(
          (k) =>
            canonicalKeys.includes(k.toLowerCase()) ||
            k.toLowerCase().includes(keyword) ||
            k.toLowerCase().startsWith(keyword)
        );

        // Collect keyword suggestions
        if (item.searchKeys) {
          item.searchKeys.forEach((key) => {
            const lowerKey = key.toLowerCase();
            if (lowerKey.startsWith(keyword) || lowerKey.includes(keyword)) {
              keywordSuggestions.add(key);
            }
          });
        }
        
        // Also add matching product names as suggestions
        if (nameMatch && item.name) {
          keywordSuggestions.add(item.name);
        }

        return nameMatch || categoryMatch || brandMatch || keyMatch;
      });

      products = filteredItems.slice(0, parseInt(limit));
    }

    // Search suppliers
    if (type === "all" || type === "suppliers") {
      suppliers = await Restaurant.find({
        $or: [
          { businessName: { $regex: keyword, $options: "i" } },
          { category: { $regex: keyword, $options: "i" } },
          { businessType: { $regex: keyword, $options: "i" } },
          { tags: { $regex: keyword, $options: "i" } },
        ],
        isActive: { $ne: false },
        isDeleted: { $ne: true },
      })
        .select("businessName logo category businessType rating")
        .limit(type === "suppliers" ? parseInt(limit) : 5)
        .lean();

      // Add supplier names to suggestions
      suppliers.forEach((s) => {
        if (s.businessName?.toLowerCase().includes(keyword)) {
          keywordSuggestions.add(s.businessName);
        }
      });
    }

    // Sort suggestions - prioritize those starting with the query
    const sortedSuggestions = Array.from(keywordSuggestions)
      .sort((a, b) => {
        const aStarts = a.toLowerCase().startsWith(keyword);
        const bStarts = b.toLowerCase().startsWith(keyword);
        if (aStarts && !bStarts) return -1;
        if (!aStarts && bStarts) return 1;
        return a.length - b.length; // Shorter suggestions first
      })
      .slice(0, 8);

    return res.status(200).json({
      success: true,
      data: {
        products: products.map((p) => ({
          _id: p._id,
          name: p.name,
          price: p.displayPrice || p.price,
          photos: p.photos || [],
          category: p.category,
          restaurantId: p.restaurantId?._id || p.restaurantId,
          restaurantName: p.restaurantId?.businessName,
          restaurantLogo: p.restaurantId?.logo,
          type: "product",
        })),
        suppliers: suppliers.map((s) => ({
          _id: s._id,
          name: s.businessName,
          businessName: s.businessName,
          logo: s.logo,
          category: s.category,
          businessType: s.businessType,
          rating: s.rating,
          type: "supplier",
        })),
        suggestions: sortedSuggestions,
        query: keyword,
        isDefaultResults: false,
      },
    });
  } catch (error) {
    console.error("Search Autocomplete Error:", error);
    return res.status(500).json({
      success: false,
      message: "Error in autocomplete search",
      error: error.message,
    });
  }
};

// ============ GET SEARCH SUGGESTIONS ONLY (Lightweight) ============

exports.getSearchSuggestions = async (req, res) => {
  try {
    const { query, limit = 10 } = req.query;

    if (!query || query.trim().length < 1) {
      // Return popular keywords when no query
      const popularKeywords = await MenuItem.aggregate([
        { $match: { isAvailable: { $ne: false }, isDeleted: { $ne: true } } },
        { $unwind: "$searchKeys" },
        { $group: { _id: "$searchKeys", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: parseInt(limit) },
      ]);

      return res.status(200).json({
        success: true,
        suggestions: popularKeywords.map((k) => k._id).filter(Boolean),
      });
    }

    const keyword = normalizeSearch(query);
    
    // Get matching searchKeys
    const matchingItems = await MenuItem.find({
      $or: [
        { searchKeys: { $elemMatch: { $regex: `^${keyword}`, $options: "i" } } },
        { name: { $regex: `^${keyword}`, $options: "i" } },
        { category: { $regex: `^${keyword}`, $options: "i" } },
      ],
      isAvailable: { $ne: false },
      isDeleted: { $ne: true },
    })
      .select("name searchKeys category")
      .limit(30)
      .lean();

    const suggestions = new Set();

    matchingItems.forEach((item) => {
      // Add matching searchKeys
      if (item.searchKeys) {
        item.searchKeys.forEach((key) => {
          if (key.toLowerCase().startsWith(keyword)) {
            suggestions.add(key);
          }
        });
      }
      
      // Add matching names
      if (item.name?.toLowerCase().startsWith(keyword)) {
        suggestions.add(item.name);
      }
      
      // Add matching categories
      if (item.category?.toLowerCase().startsWith(keyword)) {
        suggestions.add(item.category);
      }
    });

    const sortedSuggestions = Array.from(suggestions)
      .sort((a, b) => a.length - b.length)
      .slice(0, parseInt(limit));

    return res.status(200).json({
      success: true,
      suggestions: sortedSuggestions,
    });
  } catch (error) {
    console.error("Get Suggestions Error:", error);
    return res.status(500).json({
      success: false,
      message: "Error getting suggestions",
      error: error.message,
    });
  }
};

// ============ TRENDING SEARCHES ============

exports.getTrendingSearches = async (req, res) => {
  try {
    const { limit = 10 } = req.query;

    // Get categories with product counts
    const trendingCategories = await MenuItem.aggregate([
      { $match: { isAvailable: { $ne: false }, isDeleted: { $ne: true } } },
      { $group: { _id: "$category", count: { $sum: 1 } } },
      { $match: { _id: { $ne: null } } },
      { $sort: { count: -1 } },
      { $limit: parseInt(limit) },
    ]);

    // Get popular search keys
    const trendingKeywords = await MenuItem.aggregate([
      { $match: { isAvailable: { $ne: false }, isDeleted: { $ne: true } } },
      { $unwind: "$searchKeys" },
      { $group: { _id: "$searchKeys", count: { $sum: 1 } } },
      { $match: { _id: { $ne: null } } },
      { $sort: { count: -1 } },
      { $limit: parseInt(limit) },
    ]);

    return res.status(200).json({
      success: true,
      data: {
        categories: trendingCategories.map((c) => ({
          name: c._id,
          count: c.count,
        })),
        keywords: trendingKeywords.map((k) => ({
          name: k._id,
          count: k.count,
        })),
      },
    });
  } catch (error) {
    console.error("Trending Searches Error:", error);
    return res.status(500).json({
      success: false,
      message: "Error getting trending searches",
      error: error.message,
    });
  }
};