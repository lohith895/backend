const mongoose = require("mongoose");

// ============================================
// PERFORMANCE: Pre-computed field projections
// ============================================
const ORDER_LIST_FIELDS = Object.freeze({
  _id: 1,
  status: 1,
  orderType: 1,
  totalAmount: 1,
  subtotalAmount: 1,
  deliveryCharge: 1,
  paymentMethod: 1,
  paymentStatus: 1,
  restaurantId: 1,
  restaurantName: 1,
  customerName: 1,
  itemCount: 1,
  itemsSummary: 1,
  createdAt: 1,
  updatedAt: 1,
  deliveredAt: 1,
  estimatedDeliveryTime: 1,
  deliveryPartner: 1,
  batchId: 1,
  batchMeta: 1,
  fulfilmentMode: 1,
  hasReturnRequest: 1,
  deliveryPartnerStatus: 1,
});

const ORDER_CARD_FIELDS = Object.freeze({
  ...ORDER_LIST_FIELDS,
  items: 1,
  deliveryAddress: 1,
  promoCode: 1,
  promoDiscount: 1,
});

const ORDER_TRACKING_FIELDS = Object.freeze({
  _id: 1,
  status: 1,
  orderType: 1,
  deliveryPartner: 1,
  deliveryPartnerId: 1,
  deliveryTrackingHistory: 1,
  estimatedDeliveryTime: 1,
  actualDeliveryTime: 1,
  deliveredAt: 1,
  deliveryAddress: 1,
  restaurantName: 1,
  restaurantLocation: 1,
  createdAt: 1,
  deliveryPartnerStatus: 1,
});
// ============================================
// PERFORMANCE: Status groups for efficient querying
// ============================================
const STATUS_GROUPS = Object.freeze({
  ACTIVE: ['ORDER_PLACED', 'ACCEPTED', 'ORDER_DELIVERY_READY', 'ORDER_DELIVERY_OWNER_READY', 
           'ORDER_PICKUP_READY', 'OUT_FOR_DELIVERY', 'INSTORE_ORDER', 'REQUEST_PLACED',
           'RESPONSETOCUSTOMER', 'REQUEST_ACCEPTED', 'PARTIALLY_ACCEPTED', 'CHAT_ACCEPTED',
           'BACK_ORDER_PENDING', 'PARTIAL_ORDER_PENDING'],
  COMPLETED: ['ORDER_DELIVERED', 'ORDER_PICKED_UP', 'BACK_ORDER_DISPATCHED', 'PARTIAL_ORDER_DISPATCHED'],
  CANCELLED: ['CANCELLED', 'REQUEST_CANCELLED'],
  PENDING_DELIVERY: ['ORDER_DELIVERY_READY', 'ORDER_DELIVERY_OWNER_READY', 'OUT_FOR_DELIVERY'],
  NEEDS_ACTION: ['ORDER_PLACED', 'REQUEST_PLACED', 'BACK_ORDER_PENDING', 'PARTIAL_ORDER_PENDING'],
});

const OrderItemSchema = new mongoose.Schema(
  {
    itemId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Menu",
      required: true,
    },
    name: { type: String, required: true },
    quantity: { type: Number, required: true, default: 1, min: 1 },
    totalPrice: { type: Number, required: true, min: 0 },
    photos: [{ type: String }],
    foodType: { type: String, required: true },

    lineKind: {
      type: String,
      enum: ["standard", "offer"],
      default: "standard",
    },

    unitPrice: { type: Number, min: 0 },
    offerType: { type: String, default: null },
    offerPrice: { type: Number, min: 0 },
    packQty: { type: Number, min: 0 },
    pricingType: { type: String, default: "regular" },
    offerId: { type: mongoose.Schema.Types.ObjectId, ref: "CartOffer", required: false },

    hasVariants: { type: Boolean, default: false },
    variantId: { type: mongoose.Schema.Types.ObjectId, required: false },
    variantAttributes: { type: Object, default: null },

    deductQty: { type: Number, required: false, min: 0 },

    sellUnit: { type: String, default: null },
    tabletsSold: { type: Number, default: null },
    stripsUsed: { type: Number, default: null },
    unitsPerStrip: { type: Number, default: null },
    lineKind2: { type: String, default: null },

    lineTotal: { type: Number, min: 0 },

    loose: { type: Boolean, default: false },
    unit: { type: String, default: null },
    unitValue: { type: Number, default: null },
    quantityValue: { type: Number, default: null },
    quantityLabel: { type: String, default: null },

    isFlashSale: { type: Boolean, default: false },
    flashSaleId: { type: mongoose.Schema.Types.ObjectId, ref: "FlashSale", default: null },
    flashSalePrice: { type: Number, default: null },

    returnPolicy: {
      isReturnable: { type: Boolean, default: false },
      returnWindowDays: { type: Number, default: 0 },
      returnCondition: { type: String, default: "" },
    },

    meta: { type: Object, default: {} },
    fulfilmentStatus: {
      type: String,
      enum: ['fulfilled', 'unfulfilled', 'dispatched', 'delivered'],
      default: 'fulfilled',
    },
    billedInLeg: {
      type: String,
      enum: ['primary', 'pending', null],
      default: 'primary',
    },
  },
  { _id: false, minimize: true }
);

// Validation
OrderItemSchema.path("quantity").validate(function (v) {
  if (this.loose) return v >= 1;
  return Number.isInteger(v) && v >= 1;
});

// Pre-validate hook (optimized)
OrderItemSchema.pre("validate", function (next) {
  let qty = Number(this.quantity ?? 1);
  qty = Number.isInteger(qty) && qty >= 1 ? qty : 1;
  this.quantity = qty;

  if (this.deductQty == null) {
    const sellUnit = String(this.sellUnit || "").toUpperCase();

    if (sellUnit === "PCS" || sellUnit === "STRP") {
      this.deductQty = Number.isFinite(Number(this.stripsUsed))
        ? Number(this.stripsUsed)
        : qty;
    } else {
      this.deductQty = qty;
    }
  }

  if (this.lineTotal == null) {
    if (this.lineKind === "offer") {
      const offerPrice = this.offerPrice != null
        ? Number(this.offerPrice)
        : Number(this.totalPrice ?? 0);

      this.lineTotal = Math.max(0, Number.isFinite(offerPrice) ? offerPrice : 0);

      if (this.offerPrice != null && this.offerPrice !== this.totalPrice) {
        this.totalPrice = this.offerPrice;
      }
    } else {
      const unitPrice = Number(this.totalPrice ?? 0);
      this.lineTotal = Math.max(0, unitPrice * qty);
    }
  }

  next();
});

const DeliveryPartnerInfoSchema = new mongoose.Schema(
  {
    partnerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "DeliveryPartner",
      required: false,
    },
    name: { type: String, default: null },
    phone: { type: String, default: null },
    vehicleNumber: { type: String, default: null },
    assignedAt: { type: Date, default: null },
  },
  { _id: false, minimize: true }
);

const orderSchema = new mongoose.Schema(
  {
    // Kept: compound { user, createdAt } covers all user-scoped queries
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    customerName: { type: String, default: "Customer" },
    customerPhone: { type: Number, default: 0 },
    customerEmail: { type: String, default: null, trim: true, index: true, sparse: true },

    items: {
      type: [OrderItemSchema],
      default: [],
      validate: {
        validator: function (arr) {
          if (this && this.requestId) return true;
          return Array.isArray(arr) && arr.length > 0;
        },
        message: "Items required",
      },
    },

    // PERFORMANCE: Pre-computed item count for list views
    itemCount: { type: Number, default: 0, min: 0 },
    
    // PERFORMANCE: Pre-computed items summary for list views (first 3 items)
    itemsSummary: { type: String, default: "" },

    customerAddress: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CustomerAddress",
      required: false,
    },

    subtotalAmount: { type: Number, required: true },
    deliveryCharge: { type: Number, required: true, default: 0 },
    paymentGatewaySurcharge: { type: Number, required: false, default: 0 },
    paymentGatewaySurchargePercent: { type: Number, required: false, default: 2 },
    gstOnPaymentSurcharge: { type: Number, required: false, default: 0 },
    gstOnPaymentSurchargePercent: { type: Number, required: false, default: 18 },
    gstAmount: { type: Number, required: true, default: 0 },
    gstPercentage: { type: Number, required: true, default: 5 },
    totalAmount: { type: Number, required: true, index: true },

    promoCodeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'PromoCode',
      default: null,
    },

    // CHANGED: removed index:true — compound { batchId, createdAt } below covers this better
    batchId: {
      type: String,
      default: null,
      description: "Groups orders placed together from multiple stores"
    },

    batchMeta: {
      totalStores: { type: Number, default: 1 },
      storeIndex: { type: Number, default: 1 },
      combinedTotal: { type: Number, default: 0 },
    },
    promoCode: {
      type: String,
      default: null,
      trim: true,
    },
    promoDiscount: {
      type: Number,
      default: 0,
      min: 0,
    },
    promoDescription: {
      type: String,
      default: null,
      trim: true,
    },

    currency: {
      type: String,
      enum: ["INR", "USD"],
      default: "INR",
    },

    // CHANGED: removed index:true — compound { paymentStatus, paymentMethod } below covers both
    paymentMethod: {
      type: String,
      required: true,
      enum: ["PICKUP_COD", "PICKUP_ONLINE", "DELIVERY_COD", "DELIVERY_ONLINE"],
    },
    // CHANGED: removed index:true — compound { paymentStatus, paymentMethod } below covers both
    paymentStatus: {
      type: String,
      required: true,
      enum: ["PENDING", "COMPLETED", "FAILED"],
    },
    // KEPT: status alone is needed for global admin queries not scoped to user/restaurant
    status: {
      type: String,
      required: true,
      enum: [
        "ORDER_PLACED",
        "ACCEPTED",
        "ORDER_DELIVERY_READY",
        "ORDER_DELIVERY_OWNER_READY",
        "ORDER_PICKUP_READY",
        "OUT_FOR_DELIVERY",
        "ORDER_DELIVERED",
        "CANCELLED",
        "ORDER_PICKED_UP",
        "INSTORE_ORDER",
        "REQUEST_PLACED",
        "RESPONSETOCUSTOMER",
        "REQUEST_ACCEPTED",
        "REQUEST_CANCELLED",
        "PARTIALLY_ACCEPTED",
        "CHAT_ACCEPTED",
        "BACK_ORDER_PENDING",
        "BACK_ORDER_DISPATCHED",
        "PARTIAL_ORDER_PENDING",
        "PARTIAL_ORDER_DISPATCHED",
      ],
      default: "ORDER_PLACED",
      index: true,
    },

    // CHANGED: removed index:true — compound { statusGroup, createdAt } below covers this
    // PERFORMANCE: Pre-computed status group for faster filtering
    statusGroup: {
      type: String,
      enum: ['ACTIVE', 'COMPLETED', 'CANCELLED'],
      default: 'ACTIVE',
    },

    // CHANGED: removed index:true — compound { restaurantId, createdAt } below covers this
    restaurantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Business",
      required: true,
    },
    restaurantName: { type: String, required: true },
    restaurantDisplayName: { type: Object, default: {} },

    // KEPT: used as 2nd field in compound #9; also useful standalone for orderType-only queries
    orderType: {
      type: String,
      required: true,
      enum: ["pickup", "delivery", "dineOut"],
      index: true,
    },

    deliveryAddress: {
      street: { type: String, default: "" },
      area: { type: String, default: "" },
      city: { type: String, default: "" },
      pincode: { type: String, default: "" },
      landmark: { type: String, default: "" },
      fullAddress: { type: String, default: "" },
    },

    deliveryTime: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
      max: 120,
    },

    salesTax: { type: Number, default: 0 },
    taxLabel: { type: String, default: "" },

    deliveryPartner: {
      type: DeliveryPartnerInfoSchema,
      default: null,
    },

    // CHANGED: removed index:true — compound { deliveryPartnerId, status, createdAt } covers this
    deliveryPartnerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "DeliveryPartner",
      required: false,
    },

    restaurantLocation: {},

estimatedDeliveryTime: { type: String, default: null, index: true },
    actualDeliveryTime: { type: Date, default: null },
    deliveryDistance: { type: Number, default: null },

    deliveryTrackingHistory: [{
      coordinates: {
        type: [Number],
        required: true
      },
      timestamp: {
        type: Date,
        default: Date.now
      },
      heading: { type: Number, default: 0 },
      speed: { type: Number, default: 0 }
    }],

    // CHANGED: removed index:true — compound { deliveredAt: -1 } sparse below is better
    // (most orders never have deliveredAt set, sparse saves significant index space)
    deliveredAt: { type: Date, default: null },

    hasReturnRequest: { type: Boolean, default: false },

    requestId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CustomerRequest",
      required: false,
    },
    responseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CustomerRequest",
      required: false,
    },
    // CHANGED: removed index:true — compound { parentOrderId } sparse below is better
    // (most orders don't have a parentOrderId, sparse saves index space)
    parentOrderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: false,
    },
    childOrderIds: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: false,
    }],
    unavailableProducts: {
      type: String,
      default: null,
    },
    fulfilmentMode: {
      type: String,
      enum: ['normal', 'back-order', 'partial-order'],
      default: 'normal',
    },
    fulfilmentLeg: {
      type: String,
      enum: ['primary', 'pending', null],
      default: null,
    },
    pendingDispatchStatus: {
      type: String,
      enum: ['waiting-stock', 'ready-to-ship', 'shipped', 'delivered', null],
      default: null,
    },
    backOrderMeta: {
      totalItemsBackOrdered: { type: Number, default: 0 },
      itemsDelivered: { type: Number, default: 0 },
      backOrderClearedAt: { type: Date, default: null },
    },

    linkedOrderNote: {
      type: String,
      default: null,
    },

    deliveryPartnerStatus: {
      type: String,
      enum: ['Accepted', 'On the way', 'Ready to Pickup', 'Delivered', 'Cancelled', null],
      default: null,
    },


    inventoryDeducted: { type: Boolean, default: false },
    inventoryDeductedAt: { type: Date, default: null },
    
    // PERFORMANCE: Cache invalidation helper
    lastStatusChangeAt: { type: Date, default: Date.now },
  },
  { 
    timestamps: true,
    minimize: true,
    read: 'secondaryPreferred',
  }
);

// ============================================
// PERFORMANCE: Pre-compute fields on save
// ============================================
orderSchema.pre("validate", function (next) {
  if (Array.isArray(this.items) && this.items.length) {
    // Compute itemCount
    this.itemCount = this.items.reduce((sum, item) => sum + (item.quantity || 1), 0);
    
    // Compute itemsSummary (first 3 items)
    const summaryItems = this.items.slice(0, 3).map(item => item.name);
    const remaining = this.items.length - 3;
    this.itemsSummary = summaryItems.join(', ') + (remaining > 0 ? ` +${remaining} more` : '');

    // Compute subtotal
    const subtotal = this.items.reduce(
      (sum, it) => sum + Number(it.lineTotal ?? 0),
      0
    );

    if (this.isModified("items") && !this.isModified("subtotalAmount")) {
      this.subtotalAmount = Number(this.subtotalAmount ?? subtotal);
    }
    if (!this.isModified("totalAmount")) {
      const delivery = Number(this.deliveryCharge ?? 0);
      const gst = Number(this.gstAmount ?? 0);
      this.totalAmount = Number(this.totalAmount ?? subtotal + delivery + gst);
    }
  }
  
  // Compute statusGroup
  if (this.isModified('status')) {
    this.lastStatusChangeAt = new Date();
    
    if (STATUS_GROUPS.COMPLETED.includes(this.status)) {
      this.statusGroup = 'COMPLETED';
    } else if (STATUS_GROUPS.CANCELLED.includes(this.status)) {
      this.statusGroup = 'CANCELLED';
    } else {
      this.statusGroup = 'ACTIVE';
    }
  }
  
  next();
});

// ============================================
// OPTIMIZED COMPOUND INDEXES
// Single-field indexes that were made redundant by these compounds
// have had index:true removed from their schema field definitions above.
// ============================================

// ── Customer order lookups ────────────────────────────────────────────────────
// #1: All orders for a user (no status filter) — also prefix of #2 and #3
orderSchema.index({ user: 1, createdAt: -1 });
// #2: User orders filtered by statusGroup (ACTIVE/COMPLETED/CANCELLED tabs)
orderSchema.index({ user: 1, statusGroup: 1, createdAt: -1 });
// #3: User orders filtered by specific status
orderSchema.index({ user: 1, status: 1, createdAt: -1 });

// ── Restaurant order lookups ──────────────────────────────────────────────────
// #4: All orders for a restaurant (no status filter) — prefix of #5 and #6
orderSchema.index({ restaurantId: 1, createdAt: -1 });
// #5: Restaurant orders by specific status
orderSchema.index({ restaurantId: 1, status: 1, createdAt: -1 });
// #6: Restaurant orders by statusGroup
orderSchema.index({ restaurantId: 1, statusGroup: 1, createdAt: -1 });

// ── Delivery partner lookups ──────────────────────────────────────────────────
// #7: Partner orders by status + time (also makes deliveryPartnerId single index redundant)
orderSchema.index({ deliveryPartnerId: 1, status: 1, createdAt: -1 });
// #8: Lookup via embedded sub-doc partnerId (different field from deliveryPartnerId)
orderSchema.index({ "deliveryPartner.partnerId": 1, status: 1 });

// ── Global / admin queries ────────────────────────────────────────────────────
// #9: Admin queries by status + orderType
orderSchema.index({ status: 1, orderType: 1, createdAt: -1 });
// #10: Admin queries by statusGroup (makes single statusGroup index redundant)
orderSchema.index({ statusGroup: 1, createdAt: -1 });

// ── Payment ───────────────────────────────────────────────────────────────────
// #11: Makes both paymentStatus and paymentMethod single indexes redundant
orderSchema.index({ paymentStatus: 1, paymentMethod: 1 });

// ── Batch orders ──────────────────────────────────────────────────────────────
// #12: Makes single batchId index redundant
orderSchema.index({ batchId: 1, createdAt: 1 });

// ── Date-based ────────────────────────────────────────────────────────────────
// #13: Global time-based sort (admin dashboards)
orderSchema.index({ createdAt: -1 });
// #14: Sparse — most orders never have deliveredAt, saves significant index space
orderSchema.index({ deliveredAt: -1 }, { sparse: true });

// ── Geo ───────────────────────────────────────────────────────────────────────
orderSchema.index({ 'restaurantLocation': '2dsphere' });
orderSchema.index({ 'deliveryLocation': '2dsphere' });

// ── Parent/child orders ───────────────────────────────────────────────────────
// Sparse — only child orders have this field set
orderSchema.index({ parentOrderId: 1 }, { sparse: true });

// ============================================
// PERFORMANCE: Static methods for optimized queries
// ============================================

// Get customer orders with pagination (MOST USED)
orderSchema.statics.getCustomerOrders = async function(userId, options = {}) {
  const {
    page = 1,
    limit = 10,
    status = null,
    statusGroup = null,
    sortBy = 'createdAt',
    sortOrder = -1,
  } = options;

  const query = { user: new mongoose.Types.ObjectId(userId) };
  
  if (status) {
    query.status = status;
  } else if (statusGroup) {
    query.statusGroup = statusGroup;
  }

  const skip = (page - 1) * limit;

  // Run count and find in parallel
  const [total, orders] = await Promise.all([
    this.countDocuments(query),
    this.find(query, ORDER_LIST_FIELDS)
      .sort({ [sortBy]: sortOrder })
      .skip(skip)
      .limit(limit)
      .lean()
  ]);

  return {
    orders,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      hasNextPage: page * limit < total,
      hasPrevPage: page > 1,
    },
  };
};

// Get customer orders with items (for detailed list)
orderSchema.statics.getCustomerOrdersWithItems = async function(userId, options = {}) {
  const {
    page = 1,
    limit = 10,
    status = null,
    statusGroup = null,
  } = options;

  const query = { user: new mongoose.Types.ObjectId(userId) };
  
  if (status) {
    query.status = status;
  } else if (statusGroup) {
    query.statusGroup = statusGroup;
  }

  const skip = (page - 1) * limit;

  const [total, orders] = await Promise.all([
    this.countDocuments(query),
    this.find(query, ORDER_CARD_FIELDS)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean()
  ]);

  return {
    orders,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      hasNextPage: page * limit < total,
      hasPrevPage: page > 1,
    },
  };
};

// Get order by ID with minimal data
orderSchema.statics.getOrderSummary = function(orderId) {
  return this.findById(orderId, ORDER_LIST_FIELDS).lean();
};

// Get order for tracking
orderSchema.statics.getOrderForTracking = function(orderId) {
  return this.findById(orderId, ORDER_TRACKING_FIELDS).lean();
};

// Get recent orders (last 24 hours)
orderSchema.statics.getRecentOrders = function(userId, limit = 5) {
  const oneDayAgo = new Date();
  oneDayAgo.setDate(oneDayAgo.getDate() - 1);

  return this.find(
    { 
      user: new mongoose.Types.ObjectId(userId), 
      createdAt: { $gte: oneDayAgo } 
    },
    ORDER_LIST_FIELDS
  )
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();
};

// Get active orders (for header badge)
orderSchema.statics.getActiveOrdersCount = function(userId) {
  return this.countDocuments({
    user: new mongoose.Types.ObjectId(userId),
    statusGroup: 'ACTIVE',
  });
};

// Get order counts by status group
orderSchema.statics.getOrderCountsByStatus = async function(userId) {
  const result = await this.aggregate([
    { $match: { user: new mongoose.Types.ObjectId(userId) } },
    {
      $group: {
        _id: '$statusGroup',
        count: { $sum: 1 },
      },
    },
  ]);

  const counts = { ACTIVE: 0, COMPLETED: 0, CANCELLED: 0, total: 0 };
  result.forEach(r => {
    counts[r._id] = r.count;
    counts.total += r.count;
  });

  return counts;
};

// Get restaurant orders with pagination
orderSchema.statics.getRestaurantOrders = async function(restaurantId, options = {}) {
  const {
    page = 1,
    limit = 20,
    status = null,
    statusGroup = null,
    dateFrom = null,
    dateTo = null,
  } = options;

  const query = { restaurantId: new mongoose.Types.ObjectId(restaurantId) };
  
  if (status) {
    query.status = status;
  } else if (statusGroup) {
    query.statusGroup = statusGroup;
  }

  if (dateFrom || dateTo) {
    query.createdAt = {};
    if (dateFrom) query.createdAt.$gte = new Date(dateFrom);
    if (dateTo) query.createdAt.$lte = new Date(dateTo);
  }

  const skip = (page - 1) * limit;

  const [total, orders] = await Promise.all([
    this.countDocuments(query),
    this.find(query, ORDER_CARD_FIELDS)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean()
  ]);

  return {
    orders,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      hasNextPage: page * limit < total,
      hasPrevPage: page > 1,
    },
  };
};

// Get delivery partner orders
orderSchema.statics.getDeliveryPartnerOrders = async function(partnerId, options = {}) {
  const {
    page = 1,
    limit = 20,
    status = null,
    activeOnly = false,
  } = options;

  const query = { deliveryPartnerId: new mongoose.Types.ObjectId(partnerId) };
  
  if (status) {
    query.status = status;
  } else if (activeOnly) {
    query.status = { $in: STATUS_GROUPS.PENDING_DELIVERY };
  }

  const skip = (page - 1) * limit;

  const [total, orders] = await Promise.all([
    this.countDocuments(query),
    this.find(query, ORDER_TRACKING_FIELDS)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean()
  ]);

  return {
    orders,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
      hasNextPage: page * limit < total,
      hasPrevPage: page > 1,
    },
  };
};

// Get batch orders
orderSchema.statics.getBatchOrders = function(batchId) {
  return this.find({ batchId }, ORDER_LIST_FIELDS)
    .sort({ 'batchMeta.storeIndex': 1 })
    .lean();
};

// ============================================
// PERFORMANCE: Aggregation methods
// ============================================

// Get order statistics for a user
orderSchema.statics.getUserOrderStats = async function(userId) {
  const result = await this.aggregate([
    { $match: { user: new mongoose.Types.ObjectId(userId) } },
    {
      $group: {
        _id: null,
        totalOrders: { $sum: 1 },
        completedOrders: { 
          $sum: { $cond: [{ $eq: ['$statusGroup', 'COMPLETED'] }, 1, 0] } 
        },
        cancelledOrders: { 
          $sum: { $cond: [{ $eq: ['$statusGroup', 'CANCELLED'] }, 1, 0] } 
        },
        activeOrders: { 
          $sum: { $cond: [{ $eq: ['$statusGroup', 'ACTIVE'] }, 1, 0] } 
        },
        totalSpent: { 
          $sum: { $cond: [{ $eq: ['$statusGroup', 'COMPLETED'] }, '$totalAmount', 0] } 
        },
        avgOrderValue: { $avg: '$totalAmount' },
      },
    },
  ]);

  return result[0] || {
    totalOrders: 0,
    completedOrders: 0,
    cancelledOrders: 0,
    activeOrders: 0,
    totalSpent: 0,
    avgOrderValue: 0,
  };
};

// Get restaurant order statistics
orderSchema.statics.getRestaurantOrderStats = async function(restaurantId, dateFrom = null, dateTo = null) {
  const match = { restaurantId: new mongoose.Types.ObjectId(restaurantId) };
  
  if (dateFrom || dateTo) {
    match.createdAt = {};
    if (dateFrom) match.createdAt.$gte = new Date(dateFrom);
    if (dateTo) match.createdAt.$lte = new Date(dateTo);
  }

  const result = await this.aggregate([
    { $match: match },
    {
      $group: {
        _id: null,
        totalOrders: { $sum: 1 },
        completedOrders: { 
          $sum: { $cond: [{ $eq: ['$statusGroup', 'COMPLETED'] }, 1, 0] } 
        },
        totalRevenue: { 
          $sum: { $cond: [{ $eq: ['$statusGroup', 'COMPLETED'] }, '$totalAmount', 0] } 
        },
        avgOrderValue: { 
          $avg: { $cond: [{ $eq: ['$statusGroup', 'COMPLETED'] }, '$totalAmount', null] } 
        },
        deliveryOrders: { 
          $sum: { $cond: [{ $eq: ['$orderType', 'delivery'] }, 1, 0] } 
        },
        pickupOrders: { 
          $sum: { $cond: [{ $eq: ['$orderType', 'pickup'] }, 1, 0] } 
        },
      },
    },
  ]);

  return result[0] || {
    totalOrders: 0,
    completedOrders: 0,
    totalRevenue: 0,
    avgOrderValue: 0,
    deliveryOrders: 0,
    pickupOrders: 0,
  };
};

// ============================================
// PERFORMANCE: Bulk operations
// ============================================

// Bulk update order status
orderSchema.statics.bulkUpdateStatus = async function(orderIds, newStatus) {
  const statusGroup = STATUS_GROUPS.COMPLETED.includes(newStatus) 
    ? 'COMPLETED' 
    : STATUS_GROUPS.CANCELLED.includes(newStatus) 
      ? 'CANCELLED' 
      : 'ACTIVE';

  return this.updateMany(
    { _id: { $in: orderIds } },
    { 
      $set: { 
        status: newStatus, 
        statusGroup,
        lastStatusChangeAt: new Date(),
      } 
    }
  );
};

// Mark orders as delivered
orderSchema.statics.markAsDelivered = function(orderId) {
  return this.findByIdAndUpdate(
    orderId,
    {
      $set: {
        status: 'ORDER_DELIVERED',
        statusGroup: 'COMPLETED',
        deliveredAt: new Date(),
        actualDeliveryTime: new Date(),
        lastStatusChangeAt: new Date(),
      },
    },
    { new: true, projection: ORDER_LIST_FIELDS }
  ).lean();
};

// Add tracking point
orderSchema.statics.addTrackingPoint = function(orderId, coordinates, heading = 0, speed = 0) {
  return this.updateOne(
    { _id: orderId },
    {
      $push: {
        deliveryTrackingHistory: {
          $each: [{
            coordinates,
            timestamp: new Date(),
            heading,
            speed,
          }],
          $slice: -100, // Keep last 100 points
        },
      },
    }
  );
};

// ============================================
// PERFORMANCE: Query helpers
// ============================================

orderSchema.query.byUser = function(userId) {
  return this.where({ user: userId });
};

orderSchema.query.byRestaurant = function(restaurantId) {
  return this.where({ restaurantId });
};

orderSchema.query.byStatus = function(status) {
  return this.where({ status });
};

orderSchema.query.byStatusGroup = function(group) {
  return this.where({ statusGroup: group });
};

orderSchema.query.activeOnly = function() {
  return this.where({ statusGroup: 'ACTIVE' });
};

orderSchema.query.completedOnly = function() {
  return this.where({ statusGroup: 'COMPLETED' });
};

orderSchema.query.recentFirst = function() {
  return this.sort({ createdAt: -1 });
};

orderSchema.query.selectList = function() {
  return this.select(ORDER_LIST_FIELDS);
};

orderSchema.query.selectCard = function() {
  return this.select(ORDER_CARD_FIELDS);
};

orderSchema.query.selectTracking = function() {
  return this.select(ORDER_TRACKING_FIELDS);
};

// ============================================
// VIRTUALS
// ============================================

orderSchema.virtual('isActive').get(function() {
  return this.statusGroup === 'ACTIVE';
});

orderSchema.virtual('isCompleted').get(function() {
  return this.statusGroup === 'COMPLETED';
});

orderSchema.virtual('isCancelled').get(function() {
  return this.statusGroup === 'CANCELLED';
});

orderSchema.virtual('canTrack').get(function() {
  return STATUS_GROUPS.PENDING_DELIVERY.includes(this.status);
});

// ============================================
// EXPORT
// ============================================

const Order = mongoose.model("Order", orderSchema);

module.exports = Order;
module.exports.ORDER_LIST_FIELDS = ORDER_LIST_FIELDS;
module.exports.ORDER_CARD_FIELDS = ORDER_CARD_FIELDS;
module.exports.ORDER_TRACKING_FIELDS = ORDER_TRACKING_FIELDS;
module.exports.STATUS_GROUPS = STATUS_GROUPS;