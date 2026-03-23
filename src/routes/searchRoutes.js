const express = require('express');
const router = express.Router();
const Restaurant = require('../models/businessModel.js');
const Menu = require('../models/menuModel.js');
const moment = require('moment-timezone');
const geolib = require('geolib');
const levenshtein = require("fast-levenshtein");

// ============ HELPER FUNCTIONS ============

function compressPhonetic(str = "") {
  return str
    .toLowerCase()
    .replace(/[aeiou]/g, "")
    .replace(/(.)\1+/g, "$1")
    .slice(0, 6);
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

      if (k.includes(q) || q.includes(k)) {
        matched = true;
      } else if (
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

function buildPrefixRegexes(parts) {
  return parts.map((p) => {
    if (p.length <= 2) return p;
    if (p.length <= 4) return p.slice(0, 3);
    if (p.length <= 6) return p.slice(0, 4);
    return p.slice(0, 5);
  }).filter(Boolean);
}

function getRestaurantStatus(restaurant, currentDay, currentTime) {
  let isOnline = false;
  if (restaurant.operatingHours && restaurant.operatingHours.timeSlots) {
    const todaySchedule = restaurant.operatingHours.timeSlots[currentDay];
    if (todaySchedule && todaySchedule.isOpen) {
      const openTime = todaySchedule.openTime;
      const closeTime = todaySchedule.closeTime;
      
      const currentTimeMoment = moment(currentTime, 'HH:mm');
      const openTimeMoment = moment(openTime, 'HH:mm');
      const closeTimeMoment = moment(closeTime, 'HH:mm');

      isOnline = currentTimeMoment.isBetween(openTimeMoment, closeTimeMoment, null, '[]');
    }
  }
  return isOnline;
}

function calculateDistance(lat, lng, restaurantLat, restaurantLng) {
  if (lat && lng && restaurantLat && restaurantLng) {
    const distanceInMeters = geolib.getDistance(
      { latitude: parseFloat(lat), longitude: parseFloat(lng) },
      { latitude: restaurantLat, longitude: restaurantLng }
    );
    return distanceInMeters / 1000;
  }
  return null;
}

// ============ MAIN SEARCH ROUTE ============

router.get('/', async (req, res) => {
  try {
    const { query, type, lat, lng } = req.query;
    
    if (!query) {
      return res.status(400).json({ message: 'Search query is required' });
    }

    console.log('Search query:', query, 'Type:', type);

    const now = moment().tz('Asia/Kolkata');
    const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const currentDay = days[now.day()];
    const currentTime = now.format('HH:mm');

    if (type === 'products') {
      const keyword = normalizeSearch(query);
      const parts = keyword.split(" ").filter(Boolean);
      const prefixRegexes = buildPrefixRegexes(parts);
      const regexPattern = prefixRegexes.join("|");

      const menuItems = await Menu.aggregate([
        {
          $match: {
            searchKeys: {
              $elemMatch: {
                $regex: regexPattern,
                $options: "i",
              },
            },
          },
        },
        {
          $lookup: {
            from: "businesses",
            localField: "businessId",
            foreignField: "_id",
            as: "restaurant",
          },
        },
        { $unwind: "$restaurant" },
        {
          $match: {
            "restaurant.status": "published",
            "restaurant.type": { $ne: "all" },
          },
        },
        { $limit: 80 }
      ]);

      console.log('Found menu items:', menuItems.length);

      // Direct exact matches
      const directMatches = menuItems.filter(item =>
        item.searchKeys?.some(k => k.toLowerCase() === keyword)
      );

      // Canonical expansion
      const canonicalKeys = extractCanonicalKeys(menuItems, keyword);

      // Canonical matches
      const canonicalMatches = menuItems.filter(item =>
        item.searchKeys?.some(k =>
          canonicalKeys.includes(k.toLowerCase())
        )
      );

      // Merge & dedupe
      const filteredMenuItems = Array.from(
        new Map(
          [...directMatches, ...canonicalMatches].map(i => [String(i._id), i])
        ).values()
      );

      const formattedResults = filteredMenuItems.map(item => ({
        type: 'product',
        id: item._id,
        name: item.name,
        description: item.description,
        price: item.totalPrice,
        image: item.photos || null,
        foodType: item.foodType,
        category: item.category,
        subcategory: item.subcategory,
        inStock: item.inStock,
        quantity: item.quantity,
        expiryDate: item.expiryDate,
        storageZone: item.storageZone,
        requiresPrescription: item.requiresPrescription,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        loose: item.loose,
        unit: item.unit,
        unitValue: item.unitValue,
        discountPercentage: item.discountPercentage,
        currentPrice: item.currentPrice,
        discountAmount: item.discountAmount,
        isOnDiscount: item.isOnDiscount,
        businessId: item.businessId,
        restaurant: item.restaurant ? {
          id: item.restaurant._id,
          name: item.restaurant.name,
          displayName: item.restaurant.displayName || {},
          online: true,
          distance: null,
          serviceType: item.restaurant.serviceType,
          address: item.restaurant.address,
          operatingHours: item.restaurant.operatingHours,
          subdomain: item.restaurant.subdomain,
          type: item.restaurant.type
        } : null
      }));

      return res.json({ results: formattedResults });
    } else {
      // Search for restaurants/businesses
      const restaurants = await Restaurant.aggregate([
        {
          $match: {
            $and: [
              { status: 'published' },
              { showToCustomers: { $ne: false } },
              {
                $or: [
                  { name: { $regex: query, $options: 'i' } },
                  { type: { $regex: query, $options: 'i' } },
                  { 'address.locality': { $regex: query, $options: 'i' } },
                  { 'address.city': { $regex: query, $options: 'i' } },
                  { 'address.landmark': { $regex: query, $options: 'i' } },
                  { name: { $regex: `\\b${query}\\b`, $options: 'i' } },
                  { type: { $regex: `\\b${query}\\b`, $options: 'i' } },
                  { 'address.locality': { $regex: `\\b${query}\\b`, $options: 'i' } },
                  { 'address.city': { $regex: `\\b${query}\\b`, $options: 'i' } },
                  { name: { $regex: query.split('').join('.*'), $options: 'i' } },
                  { type: { $regex: query.split('').join('.*'), $options: 'i' } },
                  { 'address.locality': { $regex: query.split('').join('.*'), $options: 'i' } },
                  { 'address.city': { $regex: query.split('').join('.*'), $options: 'i' } }
                ]
              }
            ]
          }
        },
        {
          $addFields: {
            matchScore: {
              $add: [
                { $cond: [{ $regexMatch: { input: '$name', regex: new RegExp(`^${query}$`, 'i') } }, 10, 0] },
                { $cond: [{ $regexMatch: { input: '$type', regex: new RegExp(`^${query}$`, 'i') } }, 8, 0] },
                { $cond: [{ $regexMatch: { input: '$address.locality', regex: new RegExp(`^${query}$`, 'i') } }, 7, 0] },
                { $cond: [{ $regexMatch: { input: '$name', regex: new RegExp(`\\b${query}\\b`, 'i') } }, 6, 0] },
                { $cond: [{ $regexMatch: { input: '$type', regex: new RegExp(`\\b${query}\\b`, 'i') } }, 4, 0] },
                { $cond: [{ $regexMatch: { input: '$address.locality', regex: new RegExp(`\\b${query}\\b`, 'i') } }, 3, 0] },
                { $cond: [{ $regexMatch: { input: '$name', regex: new RegExp(query, 'i') } }, 2, 0] },
                { $cond: [{ $regexMatch: { input: '$type', regex: new RegExp(query, 'i') } }, 1, 0] }
              ]
            }
          }
        },
        { $sort: { matchScore: -1 } }
      ]);

      const formattedResults = restaurants.map(restaurant => {
        const distance = calculateDistance(lat, lng, restaurant.location?.lat, restaurant.location?.lng);
        const isOnline = getRestaurantStatus(restaurant, currentDay, currentTime);

        return {
          type: 'business',
          id: restaurant._id,
          name: restaurant.name,
          type: restaurant.type,
          serviceType: restaurant.serviceType,
          subdomain: restaurant.subdomain,
          address: {
            fullAddress: restaurant.address.fullAddress,
            locality: restaurant.address.locality,
            city: restaurant.address.city,
            landmark: restaurant.address.landmark
          },
          contact: {
            phone: restaurant.contact?.primaryPhone,
            whatsapp: restaurant.contact?.whatsappNumber,
            email: restaurant.contact?.email
          },
          operatingHours: {
            openTime: restaurant.operatingHours?.defaultOpenTime,
            closeTime: restaurant.operatingHours?.defaultCloseTime
          },
          image: restaurant.images?.profile,
          status: restaurant.status,
          online: isOnline,
          distance: distance !== null ? parseFloat(distance.toFixed(2)) : null
        };
      });

      if (lat && lng) {
        const filteredResults = formattedResults.filter(r =>
          r.distance !== null && r.distance <= 50
        );
        filteredResults.sort((a, b) => a.distance - b.distance);
        return res.json({ results: filteredResults });
      }

      return res.json({ results: formattedResults });
    }
  } catch (error) {
    console.error('Search error:', error);
    res.status(500).json({ error: 'Error performing search', message: error.message });
  }
});

// ============ SEARCH PRODUCTS (Enhanced) ============

router.get('/products', async (req, res) => {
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

    // Build match conditions
    const matchConditions = {
      $or: [
        { searchKeys: { $elemMatch: { $regex: regexPattern, $options: "i" } } },
        { name: { $regex: keyword, $options: "i" } },
        { description: { $regex: keyword, $options: "i" } },
        { category: { $regex: keyword, $options: "i" } },
        { brand: { $regex: keyword, $options: "i" } },
        { tags: { $regex: keyword, $options: "i" } },
      ],
    };

    if (category) {
      matchConditions.category = { $regex: category, $options: "i" };
    }

    if (restaurantId) {
      matchConditions.businessId = restaurantId;
    }

    const menuItems = await Menu.aggregate([
      { $match: matchConditions },
      {
        $lookup: {
          from: "businesses",
          localField: "businessId",
          foreignField: "_id",
          as: "restaurant",
        },
      },
      { $unwind: { path: "$restaurant", preserveNullAndEmptyArrays: true } },
      {
        $match: {
          "restaurant.status": "published",
        },
      },
      { $limit: 100 }
    ]);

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

    // Fallback matches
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
      price: item.currentPrice || item.totalPrice,
      photos: item.photos || [],
      category: item.category,
      description: item.description,
      businessId: item.businessId,
      restaurantId: item.restaurant?._id || item.businessId,
      restaurantName: item.restaurant?.name,
      restaurantLogo: item.restaurant?.images?.profile,
      brand: item.brand,
      tags: item.tags,
      inStock: item.inStock,
      isOnDiscount: item.isOnDiscount,
      discountPercentage: item.discountPercentage,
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
});

// ============ SEARCH SUPPLIERS/BUSINESSES ============

router.get('/suppliers', async (req, res) => {
  try {
    const { query, limit = 10, page = 1, category, city, lat, lng } = req.query;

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

    const now = moment().tz('Asia/Kolkata');
    const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const currentDay = days[now.day()];
    const currentTime = now.format('HH:mm');

    const filter = {
      $or: [
        { name: { $regex: searchQuery, $options: "i" } },
        { description: { $regex: searchQuery, $options: "i" } },
        { category: { $regex: searchQuery, $options: "i" } },
        { type: { $regex: searchQuery, $options: "i" } },
        { "address.city": { $regex: searchQuery, $options: "i" } },
        { "address.locality": { $regex: searchQuery, $options: "i" } },
        { tags: { $regex: searchQuery, $options: "i" } },
      ],
      status: "published",
    };

    if (category) {
      filter.category = { $regex: category, $options: "i" };
    }

    if (city) {
      filter["address.city"] = { $regex: city, $options: "i" };
    }

    const [suppliers, total] = await Promise.all([
      Restaurant.find(filter)
        .sort({ rating: -1, name: 1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      Restaurant.countDocuments(filter),
    ]);

    const formattedSuppliers = suppliers.map((supplier) => {
      const distance = calculateDistance(lat, lng, supplier.location?.lat, supplier.location?.lng);
      const isOnline = getRestaurantStatus(supplier, currentDay, currentTime);

      return {
        _id: supplier._id,
        name: supplier.name,
        businessName: supplier.name,
        logo: supplier.images?.profile,
        photos: supplier.images?.gallery || [],
        category: supplier.category,
        businessType: supplier.type,
        description: supplier.description,
        address: supplier.address,
        city: supplier.address?.city,
        rating: supplier.rating,
        reviewCount: supplier.reviewCount,
        online: isOnline,
        distance: distance !== null ? parseFloat(distance.toFixed(2)) : null,
        subdomain: supplier.subdomain,
        serviceType: supplier.serviceType,
      };
    });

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
});

// ============ AUTOCOMPLETE WITH REAL-TIME SUGGESTIONS ============

router.get('/autocomplete', async (req, res) => {
  try {
    const { query, type = "all", limit = 10 } = req.query;

    // When search is clicked (empty query) - show popular/recent items
    if (!query || query.trim().length < 1) {
      const [recentProducts, topSuppliers, popularKeywords] = await Promise.all([
        // Recent/Popular products
        Menu.aggregate([
          { $match: {} },
          {
            $lookup: {
              from: "businesses",
              localField: "businessId",
              foreignField: "_id",
              as: "restaurant",
            },
          },
          { $unwind: { path: "$restaurant", preserveNullAndEmptyArrays: true } },
          { $match: { "restaurant.status": "published" } },
          { $sort: { createdAt: -1 } },
          { $limit: parseInt(limit) },
        ]),
        
        // Top rated suppliers
        Restaurant.find({ status: "published" })
          .select("name images category type rating subdomain")
          .sort({ rating: -1 })
          .limit(5)
          .lean(),
        
        // Get popular search keywords from products
        Menu.aggregate([
          { $match: {} },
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
            price: p.currentPrice || p.totalPrice,
            photos: p.photos || [],
            category: p.category,
            businessId: p.businessId,
            restaurantId: p.restaurant?._id,
            restaurantName: p.restaurant?.name,
            restaurantLogo: p.restaurant?.images?.profile,
            type: "product",
          })),
          suppliers: topSuppliers.map((s) => ({
            _id: s._id,
            name: s.name,
            businessName: s.name,
            logo: s.images?.profile,
            category: s.category,
            businessType: s.type,
            rating: s.rating,
            subdomain: s.subdomain,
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
      const menuItems = await Menu.aggregate([
        {
          $match: {
            $or: [
              { searchKeys: { $elemMatch: { $regex: regexPattern, $options: "i" } } },
              { name: { $regex: keyword, $options: "i" } },
              { category: { $regex: keyword, $options: "i" } },
              { brand: { $regex: keyword, $options: "i" } },
            ],
          },
        },
        {
          $lookup: {
            from: "businesses",
            localField: "businessId",
            foreignField: "_id",
            as: "restaurant",
          },
        },
        { $unwind: { path: "$restaurant", preserveNullAndEmptyArrays: true } },
        { $match: { "restaurant.status": "published" } },
        { $limit: 50 },
      ]);

      // Extract canonical keys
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
        
        // Add matching product names as suggestions
        if (nameMatch && item.name) {
          keywordSuggestions.add(item.name);
        }

        return nameMatch || categoryMatch || brandMatch || keyMatch;
      });

      products = filteredItems.slice(0, parseInt(limit));
    }

    // Search suppliers
    if (type === "all" || type === "suppliers") {
      const supplierResults = await Restaurant.find({
        $or: [
          { name: { $regex: keyword, $options: "i" } },
          { category: { $regex: keyword, $options: "i" } },
          { type: { $regex: keyword, $options: "i" } },
          { tags: { $regex: keyword, $options: "i" } },
        ],
        status: "published",
      })
        .select("name images category type rating subdomain")
        .limit(type === "suppliers" ? parseInt(limit) : 5)
        .lean();

      suppliers = supplierResults;

      // Add supplier names to suggestions
      suppliers.forEach((s) => {
        if (s.name?.toLowerCase().includes(keyword)) {
          keywordSuggestions.add(s.name);
        }
      });
    }

    // Sort suggestions
    const sortedSuggestions = Array.from(keywordSuggestions)
      .sort((a, b) => {
        const aStarts = a.toLowerCase().startsWith(keyword);
        const bStarts = b.toLowerCase().startsWith(keyword);
        if (aStarts && !bStarts) return -1;
        if (!aStarts && bStarts) return 1;
        return a.length - b.length;
      })
      .slice(0, 8);

    return res.status(200).json({
      success: true,
      data: {
        products: products.map((p) => ({
          _id: p._id,
          name: p.name,
          price: p.currentPrice || p.totalPrice,
          photos: p.photos || [],
          category: p.category,
          businessId: p.businessId,
          restaurantId: p.restaurant?._id,
          restaurantName: p.restaurant?.name,
          restaurantLogo: p.restaurant?.images?.profile,
          type: "product",
        })),
        suppliers: suppliers.map((s) => ({
          _id: s._id,
          name: s.name,
          businessName: s.name,
          logo: s.images?.profile,
          category: s.category,
          businessType: s.type,
          rating: s.rating,
          subdomain: s.subdomain,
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
});

// ============ GET SEARCH SUGGESTIONS ONLY (Lightweight) ============

router.get('/suggestions', async (req, res) => {
  try {
    const { query, limit = 10 } = req.query;

    if (!query || query.trim().length < 1) {
      // Return popular keywords when no query
      const popularKeywords = await Menu.aggregate([
        { $match: {} },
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
    const matchingItems = await Menu.find({
      $or: [
        { searchKeys: { $elemMatch: { $regex: `^${keyword}`, $options: "i" } } },
        { name: { $regex: `^${keyword}`, $options: "i" } },
        { category: { $regex: `^${keyword}`, $options: "i" } },
      ],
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
});

// ============ TRENDING SEARCHES ============

router.get('/trending', async (req, res) => {
  try {
    const { limit = 10 } = req.query;

    // Get categories with product counts
    const trendingCategories = await Menu.aggregate([
      { $match: {} },
      { $group: { _id: "$category", count: { $sum: 1 } } },
      { $match: { _id: { $ne: null } } },
      { $sort: { count: -1 } },
      { $limit: parseInt(limit) },
    ]);

    // Get popular search keys
    const trendingKeywords = await Menu.aggregate([
      { $match: {} },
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
});

module.exports = router;
