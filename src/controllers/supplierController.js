// controllers/supplierController.js
const Business = require("../models/businessModel");
const { ensureFullUrl } = require("../utils/awsS3");

// Cache settings
const supplierCache = new Map();
const CACHE_TTL = 1 * 60 * 1000;
const MAX_CACHE_SIZE = 200;

const generateCacheKey = (prefix, params) => {
  const sortedParams = Object.keys(params)
    .sort()
    .map(key => `${key}:${params[key]}`)
    .join('|');
  return `${prefix}:${sortedParams}`;
};

const getCached = (key) => {
  const cached = supplierCache.get(key);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.data;
  }
  supplierCache.delete(key);
  return null;
};

const setCached = (key, data) => {
  if (supplierCache.size >= MAX_CACHE_SIZE) {
    const firstKey = supplierCache.keys().next().value;
    supplierCache.delete(firstKey);
  }
  supplierCache.set(key, { data, timestamp: Date.now() });
};

/* =====================================================
   TIME HELPERS
===================================================== */
const parseTimeToMinutes = (timeStr) => {
  if (!timeStr || typeof timeStr !== 'string') return null;

  let cleanTime = timeStr.trim().toUpperCase();
  let isPM = cleanTime.includes('PM');
  let isAM = cleanTime.includes('AM');
  cleanTime = cleanTime.replace(/\s*(AM|PM)\s*/gi, '');

  const parts = cleanTime.split(':').map(p => parseInt(p, 10));
  if (parts.some(isNaN)) return null;

  let hours = parts[0] || 0;
  const minutes = parts[1] || 0;

  if (isPM && hours < 12) hours += 12;
  if (isAM && hours === 12) hours = 0;

  return hours * 60 + minutes;
};

const isWithinTimeRange = (openMinutes, closeMinutes, currentMinutes) => {
  if (openMinutes === null || closeMinutes === null) return false;

  if (closeMinutes < openMinutes) {
    return currentMinutes >= openMinutes || currentMinutes <= closeMinutes;
  }

  return currentMinutes >= openMinutes && currentMinutes <= closeMinutes;
};

/* =====================================================
   CALCULATE ONLINE STATUS
===================================================== */
const calculateOnlineStatus = (store) => {
  try {
    const now = new Date();
    const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const currentDay = dayNames[now.getDay()];
    const currentMinutes = now.getHours() * 60 + now.getMinutes();

    const operatingHours = store.operatingHours;

    if (!operatingHours) {
      return store.online === true;
    }

    const timeSlots = operatingHours.timeSlots;
    const todaySlot = timeSlots?.[currentDay];

    if (todaySlot) {
      if (todaySlot.isOpen === false) {
        return false;
      }

      if (todaySlot.openTime && todaySlot.closeTime) {
        const openMinutes = parseTimeToMinutes(todaySlot.openTime);
        const closeMinutes = parseTimeToMinutes(todaySlot.closeTime);
        return isWithinTimeRange(openMinutes, closeMinutes, currentMinutes);
      }
    }

    const defaultOpen = operatingHours.defaultOpenTime;
    const defaultClose = operatingHours.defaultCloseTime;

    if (defaultOpen && defaultClose) {
      const openMinutes = parseTimeToMinutes(defaultOpen);
      const closeMinutes = parseTimeToMinutes(defaultClose);
      return isWithinTimeRange(openMinutes, closeMinutes, currentMinutes);
    }

    return store.online === true;
  } catch (error) {
    console.error(`Error calculating online status for ${store.name}:`, error);
    return store.online === true;
  }
};

/* =====================================================
   GET OPERATING HOURS FOR DISPLAY
===================================================== */
const getDisplayOperatingHours = (store) => {
  const operatingHours = store.operatingHours;

  if (!operatingHours) {
    return { openTime: null, closeTime: null };
  }

  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  const currentDay = dayNames[new Date().getDay()];
  const todaySlot = operatingHours.timeSlots?.[currentDay];

  const openTime = todaySlot?.openTime || operatingHours.defaultOpenTime || null;
  const closeTime = todaySlot?.closeTime || operatingHours.defaultCloseTime || null;

  return { openTime, closeTime };
};

/* =====================================================
   FIX: NORMALIZE ADDRESS - Handle string/object/null
===================================================== */
const normalizeAddress = (address) => {
  // If null or undefined
  if (!address) {
    return {
      streetAddress: "",
      city: "",
      state: "",
      country: "",
      pinCode: "",
      formatted: ""
    };
  }

  // If address is a STRING (old data format)
  if (typeof address === 'string') {
    return {
      streetAddress: address,
      city: "",
      state: "",
      country: "",
      pinCode: "",
      formatted: address.trim()
    };
  }

  // If address is an OBJECT
  if (typeof address === 'object') {
    const streetAddress = address.streetAddress || address.street || address.line1 || "";
    const city = address.city || address.town || "";
    const state = address.state || "";
    const country = address.country || "";
    const pinCode = address.pinCode || address.pincode || address.zip || "";

    // Build formatted address string
    const parts = [streetAddress, city, state, country, pinCode]
      .map(p => (typeof p === 'string' ? p.trim() : String(p || '')))
      .filter(Boolean);

    return {
      streetAddress,
      city,
      state,
      country,
      pinCode,
      formatted: parts.length > 0 ? parts.join(", ") : ""
    };
  }

  // Fallback
  return {
    streetAddress: "",
    city: "",
    state: "",
    country: "",
    pinCode: "",
    formatted: ""
  };
};

/* =====================================================
   FIX: PROCESS SUPPLIERS - Properly convert to plain object
===================================================== */
const processSuppliers = (suppliers) => {
  return suppliers.map(supplier => {
    // IMPORTANT: Convert to plain object first!
    const plainSupplier = JSON.parse(JSON.stringify(supplier));
    
    const calculatedOnline = calculateOnlineStatus(plainSupplier);
    const displayHours = getDisplayOperatingHours(plainSupplier);
    const normalizedAddress = normalizeAddress(plainSupplier.address);

    return {
      _id: plainSupplier._id,
      name: plainSupplier.name,
      displayName: plainSupplier.displayName,
      description: plainSupplier.description,
      type: plainSupplier.type,
      serviceType: plainSupplier.serviceType,
      
      // FIX: Use normalized address
      address: normalizedAddress,
      
      // Location
      location: plainSupplier.location || { lat: null, lng: null },
      
      // Contact
      contact: plainSupplier.contact || {},
      
      // Images
      images: {
        ...plainSupplier.images,
        profile: ensureFullUrl(plainSupplier.images?.profile),
        logo: ensureFullUrl(plainSupplier.images?.logo),
      },
      imageUrl: ensureFullUrl(plainSupplier.imageUrl || plainSupplier.images?.profile),
      
      // Status
      online: calculatedOnline,
      status: plainSupplier.status,
      
      // Operating hours
      operatingHours: {
        ...(plainSupplier.operatingHours || {}),
        openTime: displayHours.openTime,
        closeTime: displayHours.closeTime,
      },
      
      // Counts from aggregation
      productCount: plainSupplier.productCount || 0,
      orderCount: plainSupplier.orderCount || 0,
      rating: plainSupplier.rating || null,
      
      // Other fields
      subdomain: plainSupplier.subdomain,
      country: plainSupplier.country,
      createdAt: plainSupplier.createdAt,
      updatedAt: plainSupplier.updatedAt,
    };
  });
};

/* =====================================================
   BUILD AGGREGATION PIPELINE
===================================================== */
const buildSupplierPipeline = (match, options = {}) => {
  const { skip, limit, sort } = options;

  const pipeline = [
    { $match: match },
    {
      $lookup: {
        from: "menus",
        localField: "_id",
        foreignField: "businessId",
        pipeline: [{ $project: { _id: 1 } }],
        as: "products",
      },
    },
    {
      $lookup: {
        from: "orders",
        localField: "_id",
        foreignField: "restaurantId",
        pipeline: [{ $project: { _id: 1 } }],
        as: "orders",
      },
    },
    {
      $addFields: {
        productCount: { $size: "$products" },
        orderCount: { $size: "$orders" },
        rating: {
          $cond: [{ $gt: [{ $size: "$orders" }, 0] }, 4.5, null],
        },
        imageUrl: {
          $ifNull: ["$images.profile", "$images.logo", null]
        },
      },
    },
    {
      $project: {
        products: 0,
        orders: 0,
      }
    }
  ];

  if (sort) pipeline.push({ $sort: sort });
  if (skip !== undefined) pipeline.push({ $skip: skip });
  if (limit !== undefined) pipeline.push({ $limit: Number(limit) });

  return pipeline;
};

/* =====================================================
   GET SUPPLIERS
===================================================== */
const getSuppliers = async (req, res) => {
  try {
    const { type, city, verified, page = 1, limit = 12 } = req.query;

    const skip = (page - 1) * limit;

    const match = {
      status: "published",
      showToCustomers: { $ne: false },
      ...(type && { type }),
      ...(verified && { verified: verified === "true" }),
      ...(city && { "address.city": city }),
    };

    const pipeline = buildSupplierPipeline(match, { skip, limit });

    const [suppliers, total] = await Promise.all([
      Business.aggregate(pipeline).allowDiskUse(true).exec(),
      Business.countDocuments(match),
    ]);

    const processedSuppliers = processSuppliers(suppliers);

    res.json({
      success: true,
      data: processedSuppliers,
      pagination: {
        page: Number(page),
        total,
        pages: Math.ceil(total / limit),
      },
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    console.error("❌ Supplier list error:", err);
    res.status(500).json({
      success: false,
      message: err.message,
    });
  }
};

/* =====================================================
   GET NEW STORES
===================================================== */
const getNewStores = async (req, res) => {
  try {
    const { limit = 12, type } = req.query;

    const match = { 
      status: "published",
      showToCustomers: { $ne: false },
      ...(type && { type }),
    };

    const pipeline = buildSupplierPipeline(match, {
      limit,
      sort: { createdAt: -1 },
    });

    const newStores = await Business.aggregate(pipeline).allowDiskUse(true).exec();

    // Debug log
    if (newStores.length > 0) {
      console.log("📍 Raw store address:", {
        name: newStores[0].name,
        addressType: typeof newStores[0].address,
        address: newStores[0].address
      });
    }

    const processedStores = processSuppliers(newStores);

    // Debug log after processing
    if (processedStores.length > 0) {
      console.log("✅ Processed store address:", {
        name: processedStores[0].name,
        address: processedStores[0].address
      });
    }

    res.json({
      success: true,
      data: processedStores,
      count: processedStores.length,
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    console.error("❌ New stores error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/* =====================================================
   GET ALL BUSINESSES
===================================================== */
const getAllBusinesses = async (req, res) => {
  try {
    const { limit = 50, type } = req.query;

    const match = { 
      status: "published",
      showToCustomers: { $ne: false },
      ...(type && { type }),
    };

    const pipeline = buildSupplierPipeline(match, { limit });

    const businesses = await Business.aggregate(pipeline).allowDiskUse(true).exec();
    const processedBusinesses = processSuppliers(businesses);

    res.json({
      success: true,
      data: processedBusinesses,
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    console.error("❌ All businesses error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/* =====================================================
   DEBUG ENDPOINT - Check raw data
===================================================== */
const debugSupplierStatus = async (req, res) => {
  try {
    const { id } = req.params;

    let suppliers;
    if (id) {
      const supplier = await Business.findById(id).lean();
      suppliers = supplier ? [supplier] : [];
    } else {
      suppliers = await Business.find({ status: "published", showToCustomers: { $ne: false } }).limit(5).lean();
    }

    if (!suppliers.length) {
      return res.status(404).json({ message: 'No suppliers found' });
    }

    // Show raw and processed address
    const debugResults = suppliers.map(supplier => ({
      name: supplier.name,
      id: supplier._id,
      
      // RAW address from DB
      rawAddress: supplier.address,
      rawAddressType: typeof supplier.address,
      
      // Normalized address
      normalizedAddress: normalizeAddress(supplier.address),
      
      // Other debug info
      hasAddressField: 'address' in supplier,
      addressKeys: supplier.address && typeof supplier.address === 'object' 
        ? Object.keys(supplier.address) 
        : 'N/A',
    }));

    res.json({
      success: true,
      message: 'Address debug info',
      suppliers: debugResults,
    });
  } catch (err) {
    console.error("Debug error:", err);
    res.status(500).json({ error: err.message });
  }
};

/* =====================================================
   CACHE UTILITIES
===================================================== */
const clearSupplierCache = (pattern) => {
  if (pattern) {
    for (const key of supplierCache.keys()) {
      if (key.includes(pattern)) supplierCache.delete(key);
    }
  } else {
    supplierCache.clear();
  }
};

const getCacheStats = () => ({
  size: supplierCache.size,
  keys: Array.from(supplierCache.keys()),
  ttl: CACHE_TTL,
});

module.exports = {
  getSuppliers,
  getNewStores,
  getAllBusinesses,
  debugSupplierStatus,
  clearSupplierCache,
  getCacheStats,
  calculateOnlineStatus,
};
