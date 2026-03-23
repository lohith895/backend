const express = require('express');
const router = express.Router();
const customerRequestController = require('../controllers/customerRequestController');
const authMiddleware = require('../middleware/authMiddleware');
const adminMiddleware = require('../middleware/adminMiddleware');

// Create a new customer request (with file upload support)
router.post('/', authMiddleware, customerRequestController.createCustomerRequest[0], customerRequestController.createCustomerRequest[1]);

// Get customer requests received by user (business owner)
router.get('/received', authMiddleware, customerRequestController.getCustomerRequestsByBusiness);

// Get customer's own requests (sent by user)
router.get('/my-requests', authMiddleware, customerRequestController.getMyCustomerRequests);

// Update request status (receiver)
router.patch('/:requestId/status', authMiddleware, customerRequestController.updateRequestStatus);

// Update request with response (receiver) - allow images via multipart
router.put('/:requestId/response', authMiddleware, customerRequestController.createCustomerRequest[0], customerRequestController.updateRequestResponse);

// Delete a customer request
router.delete('/:requestId', authMiddleware, customerRequestController.deleteCustomerRequest);

// Get chat messages for an order (on-demand)
router.get('/order/:orderId/messages', authMiddleware, customerRequestController.getOrderChatMessages);

// Get unread message count for current user
router.get('/unread-count', authMiddleware, customerRequestController.getUnreadMessageCount);

// Get customer request counts by status
router.get('/counts', authMiddleware, customerRequestController.getCustomerRequestCounts);

// Admin routes
router.get('/admin/unread-count', authMiddleware, adminMiddleware, customerRequestController.getUnreadMessageCountByAdmin);
router.get('/admin/received', authMiddleware, adminMiddleware, customerRequestController.getCustomerRequestsByAdmin);

module.exports = router;
