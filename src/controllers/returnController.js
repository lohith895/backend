const ReturnRequest = require("../models/returnRequestModel");
const Order = require("../models/orderModel");

/* ────────────────────────────────────────────────────────────────
   CUSTOMER ROUTES
──────────────────────────────────────────────────────────────── */

/**
 * POST /api/returns
 * Customer creates a return request
 */
exports.createReturnRequest = async (req, res) => {
  try {
    const customerId = req.user._id || req.user.id;
    const { orderId, items, reason, reasonNote, photos, refundMethod } = req.body;

    if (!orderId || !items?.length || !reason) {
      return res.status(400).json({ success: false, message: "orderId, items and reason are required" });
    }

    const order = await Order.findOne({ _id: orderId, user: customerId });
    if (!order) {
      const orderExists = await Order.findById(orderId);
      if (!orderExists) {
        return res.status(404).json({ success: false, message: "Order not found" });
      }
      if (String(orderExists.user) !== String(customerId)) {
        return res.status(403).json({ success: false, message: "You are not authorized to return this order" });
      }
    }

    const validOrder = await Order.findOne({ _id: orderId, user: customerId });
    if (!validOrder) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const DELIVERED_STATUSES = ["ORDER_DELIVERED", "ORDER_PICKED_UP", "delivered", "completed"];
    if (!DELIVERED_STATUSES.some(s => String(validOrder.status).toUpperCase().includes(s.toUpperCase()))) {
      return res.status(400).json({
        success: false,
        message: `Order must be delivered before requesting a return. Current status: ${validOrder.status}`,
      });
    }

    const deliveredAt = validOrder.deliveredAt || validOrder.updatedAt;
    for (const reqItem of items) {
      const orderItem = (validOrder.items || []).find(
        i => String(i.itemId || i._id) === String(reqItem.itemId)
      );
      if (!orderItem) {
        return res.status(400).json({
          success: false,
          message: `Item "${reqItem.name || reqItem.itemId}" was not found in this order`,
        });
      }
      if (!orderItem.returnPolicy?.isReturnable) {
        return res.status(400).json({
          success: false,
          message: `"${orderItem.name}" is not eligible for return`,
        });
      }
      const daysSince = (Date.now() - new Date(deliveredAt)) / (1000 * 60 * 60 * 24);
      const windowDays = orderItem.returnPolicy.returnWindowDays || 7;
      if (daysSince > windowDays) {
        return res.status(400).json({
          success: false,
          message: `Return window for "${orderItem.name}" has expired (${windowDays}-day policy)`,
        });
      }
    }

    const existing = await ReturnRequest.findOne({
      orderId,
      customerId,
      status: { $nin: ["rejected"] },
    });
    if (existing) {
      return res.status(400).json({
        success: false,
        message: "A return request for this order already exists",
        data: existing,
      });
    }

    const businessId = validOrder.restaurantId;
    if (!businessId) {
      return res.status(400).json({ success: false, message: "Could not determine business for this order" });
    }

    const returnRequest = await ReturnRequest.create({
      orderId,
      customerId,
      businessId,
      items,
      reason,
      reasonNote: String(reasonNote || "").substring(0, 500).trim(),
      photos: Array.isArray(photos) ? photos.slice(0, 5) : [],
      refundMethod: refundMethod || "original_payment",
    });

    await Order.findByIdAndUpdate(orderId, { hasReturnRequest: true });

    return res.status(201).json({ success: true, data: returnRequest });
  } catch (err) {
    console.error("createReturnRequest error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * GET /api/returns/order/:orderId
 */
exports.getReturnByOrder = async (req, res) => {
  try {
    const customerId = req.user._id || req.user.id;
    const { orderId } = req.params;

    const returnRequest = await ReturnRequest.findOne({ orderId, customerId })
      .sort({ createdAt: -1 });
    return res.json({ success: true, data: returnRequest || null });
  } catch (err) {
    console.error("getReturnByOrder error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * GET /api/returns
 */
exports.getMyReturns = async (req, res) => {
  try {
    const customerId = req.user._id || req.user.id;
    const { status, page = 1, limit = 20 } = req.query;

    const filter = { customerId };
    if (status) filter.status = status;

    const pageNum = Math.max(Number(page) || 1, 1);
    const pageSize = Math.min(Number(limit) || 20, 50);

    const [total, returns] = await Promise.all([
      ReturnRequest.countDocuments(filter),
      ReturnRequest.find(filter)
        .populate("orderId", "restaurantName totalAmount createdAt status deliveredAt")
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * pageSize)
        .limit(pageSize),
    ]);

    return res.json({
      success: true,
      data: returns,
      total,
      page: pageNum,
      totalPages: Math.ceil(total / pageSize),
    });
  } catch (err) {
    console.error("getMyReturns error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * GET /api/returns/:id
 */
exports.getReturnById = async (req, res) => {
  try {
    const { id } = req.params;
    const query = { _id: id };

    if (req.restaurant?._id) {
      query.businessId = req.restaurant._id;
    } else if (req.user?._id || req.user?.id) {
      query.customerId = req.user._id || req.user.id;
    }

    const returnRequest = await ReturnRequest.findOne(query)
      .populate("customerId", "name email phone")
      .populate("orderId", "totalAmount createdAt restaurantName items status");

    if (!returnRequest) {
      return res.status(404).json({ success: false, message: "Return request not found" });
    }
    return res.json({ success: true, data: returnRequest });
  } catch (err) {
    console.error("getReturnById error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/* ────────────────────────────────────────────────────────────────
   BUSINESS ROUTES
──────────────────────────────────────────────────────────────── */

/**
 * GET /api/returns/business
 */
exports.getBusinessReturns = async (req, res) => {
  try {
    const businessId = req.restaurant?._id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: "Business not found — make sure you are logged in as a business" });
    }

    const { status, page = 1, limit = 20 } = req.query;

    const filter = { businessId };
    if (status) filter.status = status;

    const pageNum = Math.max(Number(page) || 1, 1);
    const pageSize = Math.min(Number(limit) || 20, 50);

    const [total, returns] = await Promise.all([
      ReturnRequest.countDocuments(filter),
      ReturnRequest.find(filter)
        .populate("customerId", "name email phone")
        .populate("orderId", "totalAmount createdAt restaurantName status")
        .sort({ createdAt: -1 })
        .skip((pageNum - 1) * pageSize)
        .limit(pageSize),
    ]);

    return res.json({
      success: true,
      data: returns,
      total,
      page: pageNum,
      totalPages: Math.ceil(total / pageSize),
    });
  } catch (err) {
    console.error("getBusinessReturns error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * GET /api/returns/business/stats
 */
exports.getBusinessReturnStats = async (req, res) => {
  try {
    const businessId = req.restaurant?._id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: "Business not found" });
    }

    const [statusCounts, totalRefunded] = await Promise.all([
      ReturnRequest.aggregate([
        { $match: { businessId } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
      ReturnRequest.aggregate([
        { $match: { businessId, status: "refunded" } },
        { $group: { _id: null, total: { $sum: "$refundAmount" } } },
      ]),
    ]);

    const stats = Object.fromEntries(statusCounts.map(s => [s._id, s.count]));
    stats.totalRefunded = totalRefunded[0]?.total || 0;

    return res.json({ success: true, data: stats });
  } catch (err) {
    console.error("getBusinessReturnStats error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * PATCH /api/returns/:id/status
 */
const STATUS_TRANSITIONS = {
  requested: ["approved", "rejected"],
  approved: ["pickup_scheduled"],
  pickup_scheduled: ["picked_up"],
  picked_up: ["refunded", "completed"],
  completed: [],
  refunded: [],
  rejected: [],
};

exports.updateReturnStatus = async (req, res) => {
  try {
    const businessId = req.restaurant?._id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: "Business not found" });
    }

    const { id } = req.params;
    const { status, rejectionNote, refundAmount } = req.body;

    if (!status) {
      return res.status(400).json({ success: false, message: "status is required" });
    }

    const returnRequest = await ReturnRequest.findOne({ _id: id, businessId });
    if (!returnRequest) {
      return res.status(404).json({ success: false, message: "Return request not found" });
    }

    const allowed = STATUS_TRANSITIONS[returnRequest.status] || [];
    if (!allowed.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot transition from "${returnRequest.status}" to "${status}". Allowed: ${allowed.join(", ") || "none"}`,
      });
    }

    if (status === "rejected" && !String(rejectionNote || "").trim()) {
      return res.status(400).json({
        success: false,
        message: "rejectionNote is required when rejecting a return",
      });
    }

    const update = { status };
    const now = new Date();

    if (status === "rejected") update.rejectionNote = String(rejectionNote).trim();
    if (status === "approved") update.approvedAt = now;
    if (status === "pickup_scheduled") update.pickupScheduledAt = now;
    if (status === "picked_up") update.pickedUpAt = now;
    if (status === "refunded") {
      update.refundedAt = now;
      if (refundAmount != null) update.refundAmount = Number(refundAmount);
    }

    const updated = await ReturnRequest.findByIdAndUpdate(id, update, { new: true })
      .populate("customerId", "name email phone")
      .populate("orderId", "totalAmount createdAt restaurantName");

    if (status === "refunded") {
      await Order.findByIdAndUpdate(returnRequest.orderId, { returnStatus: "refunded" }).catch(() => { });
    }

    return res.json({ success: true, data: updated });
  } catch (err) {
    console.error("updateReturnStatus error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * GET /api/returns/pos/order/:orderId
 * Business fetches order by Bill Number to process an instore return.
 * Accepts either full MongoDB ID or last 6 digits.
 */
exports.getPosOrderForReturn = async (req, res) => {
  try {
    const businessId = req.restaurant?._id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: "Business not found" });
    }

    const { orderId } = req.params;
    let order;

    // Try full MongoDB ID first (24 chars)
    if (orderId.length === 24 && /^[0-9a-f]{24}$/.test(orderId)) {
      order = await Order.findOne({ _id: orderId, restaurantId: businessId });
    } else if (orderId.length <= 6) {
      // Search by last 6 digits of order ID
      const allOrders = await Order.find({ restaurantId: businessId });
      order = allOrders.find(o => String(o._id).slice(-6).toUpperCase() === String(orderId).toUpperCase());
    } else {
      // Try as full ID in case it's a custom format
      order = await Order.findOne({ _id: orderId, restaurantId: businessId });
    }

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found or does not belong to your store." });
    }

    // Verify order is eligible for instore return (delivered, picked up, or completed)
    const ELIGIBLE_STATUSES = [
      "ORDER_DELIVERED", "delivered", 
      "ORDER_PICKED_UP", "picked_up", "PICKED_UP",
      "completed", "ORDER_COMPLETED", "COMPLETED"
    ];
    if (!ELIGIBLE_STATUSES.some(s => String(order.status).toUpperCase().includes(s.toUpperCase()))) {
      return res.status(400).json({ 
        success: false, 
        message: `Order must be delivered or picked up to process return. Current status: ${order.status}` 
      });
    }

    return res.json({ success: true, data: order });
  } catch (err) {
    console.error("getPosOrderForReturn error:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * POST /api/returns/pos
 * Business processes an instore return instantly (bypassing approval flow -> straightforward to 'refunded').
 */
exports.createInstoreReturn = async (req, res) => {
  try {
    const businessId = req.restaurant?._id;
    if (!businessId) {
      return res.status(400).json({ success: false, message: "Business not found" });
    }

    const { orderId, items, reason, reasonNote, refundMethod, refundAmount } = req.body;

    if (!orderId || !items || !items.length || !reason) {
      return res.status(400).json({ success: false, message: "orderId, items, and reason are required." });
    }

    console.log("Creating instore return for:", { orderId, businessId, itemCount: items.length });

    const order = await Order.findOne({ _id: orderId, restaurantId: businessId });
    if (!order) {
      console.error("Order not found:", { orderId, businessId });
      return res.status(404).json({ success: false, message: "Order not found." });
    }

    console.log("Order found:", { _id: order._id, itemCount: order.items?.length });

    // Verify items exist in order with better error handling
    for (const reqItem of items) {
      if (!reqItem.itemId) {
        return res.status(400).json({
          success: false,
          message: "Each item must have an itemId."
        });
      }

      const orderItem = (order.items || []).find(
        i => String(i.itemId || i._id) === String(reqItem.itemId)
      );
      
      if (!orderItem) {
        console.error(`Item not found in order:`, {
          requestedItemId: reqItem.itemId,
          availableItems: (order.items || []).map(i => ({ 
            itemId: String(i.itemId || i._id), 
            _id: String(i._id),
            name: i.name 
          }))
        });
        return res.status(400).json({
          success: false,
          message: `Item "${reqItem.name || reqItem.itemId}" was not found in this order.`
        });
      }
    }

    // Validate refund amount
    if (refundAmount <= 0) {
      return res.status(400).json({
        success: false,
        message: "Refund amount must be greater than 0."
      });
    }

    // Create return request with explicit field assignment
    const returnData = {
      orderId: order._id,
      customerId: order.user || null,
      businessId: businessId,
      items: items,
      reason: reason,
      reasonNote: String(reasonNote || "").substring(0, 500).trim(),
      refundMethod: refundMethod || "cash",
      refundAmount: Number(refundAmount) || 0,
      status: "refunded",
      refundedAt: new Date(),
      approvedAt: new Date(),
      pickedUpAt: new Date(),
      pickupScheduledAt: new Date()
    };

    console.log("Creating return request with data:", returnData);

    const returnRequest = await ReturnRequest.create(returnData);

    console.log("Return request created:", returnRequest._id);

    // Mark order as having a return request
    await Order.findByIdAndUpdate(orderId, { hasReturnRequest: true });

    console.log("Instore return created successfully:", returnRequest._id);

    return res.status(201).json({ success: true, data: returnRequest });

  } catch (err) {
    console.error("createInstoreReturn error:", err);
    return res.status(500).json({ 
      success: false, 
      message: err.message || "Internal server error",
      error: process.env.NODE_ENV === 'development' ? err.toString() : undefined
    });
  }
};