const express = require('express');
const {
    placeOrder,
    placeCustomRequestOrder,
    getRequestOrdersForRestaurant,
    getRequestOrdersForCustomer,
    acceptOrderByCustomer,
    orderHistory,
    orderHistoryByUser,
    updateOrderStatus,
    acceptOrderWithProducts,
    createPartialOrder,
    getPartialOrders,
    getPaymentSummary,
    getPaymentSummaryByAdmin,
    instoreOrder,
    orderSuccess,
    postRestaurantOrderStatus,
    getRestaurantOrderStatus,
    getRestaurantOrderCounts,
    getAcceptedItemsSummary,
    getOrderDetails,
    getPublicOrderStatus,
    // getOrdersByBatchId, // TODO: not yet implemented in orderController
    getOrdersSummary,
    getOrdersSummaryByAdmin,
    getOrderCountsByAdmin,
    getOrderHistoryByAdmin,
    getRestaurantOrderStatusByAdmin,
    postRestaurantOrderStatusByAdmin,
    getAcceptedItemsSummaryByAdmin,
    postInstoreOrderByAdmin,
    assignDeliveryPartner,
    orderSummaryByType,
    getRequestOrdersForRestaurantByAdmin,
    getOrderById,
    getOrderByIdAdmin,
    // Delivery partner functions
    getDeliveryPartnerOrders,
    postDeliveryPartnerOrderStatus,        // ✅ actual export name in controller
    getAvailableDeliveryOrders,
    acceptDeliveryOrder,
    acceptMultipleDeliveryOrders,
    getAllBusinessNames,
    // pickupDeliveryOrder,
    getDeliveryPartnerBusinessNames,
    getCompletedDeliveryPartnerOrders,
    // Admin delivery partner functions
    getOrdersByDeliveryPartnerAdmin,
    getCompletedOrdersByDeliveryPartnerAdmin,
    postDeliveryPartnerOrderStatusByAdmin, // ✅ actual export name in controller
    getAvailableOrdersByAdmin,
    assignOrdersToDeliveryPartnerByAdmin,
} = require('../controllers/orderController');

const authMiddleware = require('../middleware/authMiddleware');
const restaurantMiddleware = require('../middleware/restaurantMiddleware');
const adminMiddleware = require('../middleware/adminMiddleware');
const deliveryPartnerMiddleware = require('../middleware/deliveryPartnerMiddleware');

const router = express.Router();
const multer = require('multer');
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024, files: 2 }
});

/* ══════════════════════════════════════════════════════════════════════════
   MAIN ROUTES
   ══════════════════════════════════════════════════════════════════════════ */

router.get('/summary', authMiddleware, restaurantMiddleware, getOrdersSummary);
router.get('/accepted-items-summary', authMiddleware, restaurantMiddleware, getAcceptedItemsSummary);
router.get('/counts', authMiddleware, restaurantMiddleware, getRestaurantOrderCounts);

router.get('/payment-summary', authMiddleware, restaurantMiddleware, getPaymentSummary);
router.get('/admin/payment-summary', authMiddleware, adminMiddleware, getPaymentSummaryByAdmin);

router.post('/place-order', authMiddleware, placeOrder);
router.post('/place-custom-request-order', authMiddleware, upload.array('images', 2), placeCustomRequestOrder);

router.get('/request-orders', authMiddleware, restaurantMiddleware, getRequestOrdersForRestaurant);
router.get('/customer-requests', authMiddleware, getRequestOrdersForCustomer);

router.get('/admin/:orderId', authMiddleware, adminMiddleware, getOrderByIdAdmin);
router.get('/restaurant/:orderId', authMiddleware, restaurantMiddleware, getOrderById);

router.put('/:orderId/accept', authMiddleware, acceptOrderByCustomer);

router.get('/summary-by-type', authMiddleware, restaurantMiddleware, orderSummaryByType);

router.get("/order-history/restaurant", authMiddleware, restaurantMiddleware, orderHistory);
router.patch('/status/:orderId', authMiddleware, restaurantMiddleware, postRestaurantOrderStatus);
router.patch('/assign-delivery-partner/:orderId', authMiddleware, restaurantMiddleware, assignDeliveryPartner);

router.get('/order-history', authMiddleware, orderHistoryByUser);

/* ══════════════════════════════════════════════════════════════════════════
   NEW ORDERS COUNT
   ══════════════════════════════════════════════════════════════════════════ */

router.get('/new-count', authMiddleware, restaurantMiddleware, async (req, res) => {
    try {
        const Order = require('../models/orderModel');
        const counts = await Order.aggregate([
            { $match: { restaurantId: req.restaurant._id, status: 'ORDER_PLACED' } },
            { $count: 'newCount' }
        ]);

        res.json({
            success: true,
            data: { newCount: counts[0]?.newCount || 0 }
        });
    } catch (error) {
        console.error('Error fetching new orders count:', error);
        res.status(500).json({ error: 'Failed to fetch new orders count' });
    }
});

/* ══════════════════════════════════════════════════════════════════════════
   ADMIN NEW COUNT
   ══════════════════════════════════════════════════════════════════════════ */

router.get('/admin/new-count', authMiddleware, adminMiddleware, async (req, res) => {
    try {
        const { ownerId } = req.query;
        if (!ownerId) {
            return res.status(400).json({ success: false, message: 'ownerId is required' });
        }

        const Business = require('../models/businessModel');
        const business = await Business.findOne({ owner: ownerId });
        if (!business) {
            return res.status(404).json({ success: false, message: 'Business not found for this owner' });
        }

        const Order = require('../models/orderModel');
        const counts = await Order.aggregate([
            { $match: { restaurantId: business._id, status: 'ORDER_PLACED' } },
            { $count: 'newCount' }
        ]);

        res.json({
            success: true,
            data: { newCount: counts[0]?.newCount || 0 }
        });
    } catch (error) {
        console.error('Error fetching new orders count by admin:', error);
        res.status(500).json({ success: false, message: 'Failed to fetch new orders count', error: error.message });
    }
});

/* ══════════════════════════════════════════════════════════════════════════
   OTHER FIXED ROUTES
   ══════════════════════════════════════════════════════════════════════════ */

router.put('/:orderId/accept-with-products', authMiddleware, restaurantMiddleware, upload.array('images', 2), acceptOrderWithProducts);

router.post('/create-partial-order', authMiddleware, restaurantMiddleware, upload.array('images', 2), createPartialOrder);
router.get('/partial-orders/:parentOrderId', authMiddleware, restaurantMiddleware, getPartialOrders);

router.post('/instore-order', authMiddleware, restaurantMiddleware, instoreOrder);

router.get('/success/:orderId', authMiddleware, orderSuccess);
router.get('/status/:status', authMiddleware, restaurantMiddleware, getRestaurantOrderStatus);
router.get('/order-status/:orderId', getPublicOrderStatus);

// ✅ NEW: Get all orders in a multi-store batch
// router.get("/batch/:batchId", authMiddleware, getOrdersByBatchId); // TODO: not yet implemented in orderController

/* ══════════════════════════════════════════════════════════════════════════
   ADMIN ROUTES
   ══════════════════════════════════════════════════════════════════════════ */

router.get('/admin/summary', authMiddleware, adminMiddleware, getOrdersSummaryByAdmin);
router.get('/admin/counts', authMiddleware, adminMiddleware, getOrderCountsByAdmin);
router.get('/admin/order-history', authMiddleware, adminMiddleware, getOrderHistoryByAdmin);

router.get('/admin/status/:status', authMiddleware, adminMiddleware, getRestaurantOrderStatusByAdmin);

router.patch('/admin/status/:orderId', authMiddleware, adminMiddleware, postRestaurantOrderStatusByAdmin);

router.get('/admin/accepted-items-summary', authMiddleware, adminMiddleware, getAcceptedItemsSummaryByAdmin);

router.post('/admin/instore-order', authMiddleware, adminMiddleware, postInstoreOrderByAdmin);

router.get('/admin/request-orders', authMiddleware, adminMiddleware, getRequestOrdersForRestaurantByAdmin);

// Admin delivery partner management
router.get('/admin/delivery-partner/:id/orders', authMiddleware, adminMiddleware, getOrdersByDeliveryPartnerAdmin);
router.get('/admin/delivery-partner/:id/completed-orders', authMiddleware, adminMiddleware, getCompletedOrdersByDeliveryPartnerAdmin);
router.patch('/admin/delivery-partner/order-status/:orderId', authMiddleware, adminMiddleware, postDeliveryPartnerOrderStatusByAdmin); // ✅ matches controller

router.get('/admin/available-orders', authMiddleware, adminMiddleware, getAvailableOrdersByAdmin);
router.post('/admin/assign-orders', authMiddleware, adminMiddleware, assignOrdersToDeliveryPartnerByAdmin);

router.get('/admin/business-names', authMiddleware, adminMiddleware, getAllBusinessNames);

/* ══════════════════════════════════════════════════════════════════════════
   DELIVERY PARTNER ROUTES
   ══════════════════════════════════════════════════════════════════════════ */

// Get orders assigned to current delivery partner (active)
router.get('/delivery-partner/orders', authMiddleware, deliveryPartnerMiddleware, getDeliveryPartnerOrders);

// Update delivery order status (mark as delivered, etc.)
router.patch('/delivery-partner/status/:orderId', authMiddleware, deliveryPartnerMiddleware, postDeliveryPartnerOrderStatus); // ✅ matches controller

// Get available orders for delivery partners to accept
router.get('/delivery-partner/available-orders', authMiddleware, deliveryPartnerMiddleware, getAvailableDeliveryOrders);

// Get all business names (for filter dropdown)
router.get('/delivery-partner/business-names', authMiddleware, deliveryPartnerMiddleware, getAllBusinessNames);

// Get business names from partner's order history
router.get('/delivery-partner/my-business-names', authMiddleware, deliveryPartnerMiddleware, getDeliveryPartnerBusinessNames);

// Accept single delivery order
router.patch('/delivery-partner/accept-order/:orderId', authMiddleware, deliveryPartnerMiddleware, acceptDeliveryOrder);

// Accept multiple delivery orders
router.post('/delivery-partner/accept-multiple-orders', authMiddleware, deliveryPartnerMiddleware, acceptMultipleDeliveryOrders);

// router.patch(
//   "/delivery-partner/pickup/:orderId",
//   authMiddleware,
//   deliveryPartnerMiddleware,
//   pickupDeliveryOrder
// );

// Get completed orders for current delivery partner
router.get('/delivery-partner/completed-orders', authMiddleware, deliveryPartnerMiddleware, getCompletedDeliveryPartnerOrders);

/* ══════════════════════════════════════════════════════════════════════════
   GENERIC ORDER ROUTES (Keep at bottom - catch-all patterns)
   ══════════════════════════════════════════════════════════════════════════ */

router.get('/:orderId', authMiddleware, getOrderDetails);
router.patch('/:orderId', authMiddleware, upload.array('images', 2), updateOrderStatus);

module.exports = router;