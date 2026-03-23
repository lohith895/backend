const express = require('express');
const router = express.Router();

// ✅ Import controller functions
const { updateLocation, getOrderTrackingInfo, getPublicOrderTrackingInfo } = require('../controllers/locationController');

// ✅ Import middleware
const authenticate = require('../middleware/authMiddleware');
const deliveryPartnerMiddleware = require('../middleware/deliveryPartnerMiddleware');

// ✅ Routes with middleware chain
router.post('/update', authenticate, deliveryPartnerMiddleware, updateLocation);
router.get('/tracking/:orderId', authenticate, getOrderTrackingInfo);

// ✅ Public tracking route (no auth, validated by email)
router.get('/public-tracking/:orderId', getPublicOrderTrackingInfo);

module.exports = router;