const express = require('express');
const router = express.Router();

const partnerCtrl = require('../controllers/partnerController');
const auth = require('../middleware/authMiddleware');
const adminMiddleware = require('../middleware/adminMiddleware');

// Business: Request Razorpay partner integration
router.post('/request', auth, partnerCtrl.requestPartner);

// Get partner connection status
router.get('/status', auth, partnerCtrl.getPartnerStatus);

// Start OAuth: redirect to Razorpay authorization page
router.get('/razorpay/connect', auth, partnerCtrl.startOAuth);

// OAuth callback: Razorpay redirects here with authorization code
// No auth middleware - user returns from Razorpay
router.get('/razorpay/callback', partnerCtrl.oauthCallback);

// Refresh access token
router.post('/refresh-token', auth, partnerCtrl.refreshToken);

// Admin: Get all partner requests
router.get('/requests', auth, adminMiddleware, partnerCtrl.getPartnerRequests);

// Admin: Approve partner request and add client_id/secret
router.put('/approve/:id', auth, adminMiddleware, partnerCtrl.approvePartner);

module.exports = router;

