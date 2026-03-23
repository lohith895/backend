const CustomerRequest = require('../models/customerRequestModel');
const Business = require('../models/businessModel');
const Order = require('../models/orderModel');
const { uploadBase64ImageToS3, getS3ObjectUrl, deleteS3Object } = require('../utils/awsS3');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

// Configure multer for image uploads (memory storage for S3)
const storage = multer.memoryStorage();

const fileFilter = (req, file, cb) => {
  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  if (allowedTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Invalid file type. Only JPEG, PNG, WebP, and GIF images are allowed.'), false);
  }
};

const upload = multer({
  storage: storage,
  limits: {
    fileSize: 15 * 1024 * 1024, // 15MB limit
    files: 2 // Maximum 2 files
  },
  fileFilter: fileFilter
});

// Create a new customer request
const createCustomerRequest = async (req, res) => {
  try {
    const { receiverId, text, orderId } = req.body;
    const userId = req.user.id;

    // Validate required fields
    if (!receiverId) {
      return res.status(400).json({
        success: false,
        message: 'Receiver ID is required'
      });
    }

    // Either text or images must be provided
    if (!text && (!req.files || req.files.length === 0)) {
      return res.status(400).json({
        success: false,
        message: 'Either text or images are required'
      });
    }

    // Handle file uploads if any
    let imageUrls = [];
    if (req.files && req.files.length > 0) {
      // Upload each file to S3
      for (const file of req.files) {
        try {
          // Convert buffer to base64 data URL
          const base64Data = `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
          const s3Key = await uploadBase64ImageToS3(base64Data);
          const s3Url = getS3ObjectUrl(s3Key);
          imageUrls.push(s3Url);
        } catch (uploadError) {
          console.error('Error uploading file to S3:', uploadError);
          // Continue with other files even if one fails
        }
      }
    }

    // Create customer request
    const customerRequest = new CustomerRequest({
      orderId: orderId || null,
      senderId: userId,
      receiverId: receiverId,
      text: text ? text.trim() : (imageUrls.length > 0 ? "Image message" : ""),
      images: imageUrls,
      status: 'sent'
    });

    await customerRequest.save();

    // Emit real-time notification to receiver
    const io = req.app.get('io');
    if (io) {
      io.emit('newCustomerRequest', {
        requestId: customerRequest._id,
        senderId: userId,
        receiverId: receiverId,
        message: text ? text.trim() : (imageUrls.length > 0 ? "Image message" : ""),
        images: imageUrls,
        createdAt: customerRequest.createdAt
      });
    }

    res.status(201).json({
      success: true,
      message: 'Customer request submitted successfully',
      data: customerRequest
    });

  } catch (error) {
    console.error('Error creating customer request:', error);

    // Handle multer errors
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({
        success: false,
        message: 'File size too large. Maximum size is 5MB per file.'
      });
    }

    if (error.code === 'LIMIT_FILE_COUNT') {
      return res.status(400).json({
        success: false,
        message: 'Too many files. Maximum 2 files allowed.'
      });
    }

    res.status(500).json({
      success: false,
      message: 'Failed to create customer request',
      error: error.message
    });
  }
};

// Get customer requests received by user (business owner)
const getCustomerRequestsByBusiness = async (req, res) => {
  try {
    const userId = req.user.id;

    const requests = await CustomerRequest.find({ receiverId: userId })
      .populate('senderId', 'username email')
      .populate('orderId', 'status restaurantName')
      .sort({ createdAt: -1 });

    res.json({
      success: true,
      data: requests
    });

  } catch (error) {
    console.error('Error fetching customer requests:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch customer requests',
      error: error.message
    });
  }
};

// Get customer's own requests (sent by user)
const getMyCustomerRequests = async (req, res) => {
  try {
    const userId = req.user.id;

    const requests = await CustomerRequest.find({ senderId: userId })
      .populate('receiverId', 'username email')
      .populate('orderId', 'status restaurantName')
      .sort({ createdAt: -1 });

    res.json({
      success: true,
      data: requests
    });

  } catch (error) {
    console.error('Error fetching my customer requests:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch your requests',
      error: error.message
    });
  }
};

// Update request status (receiver)
const updateRequestStatus = async (req, res) => {
  try {
    const { requestId } = req.params;
    const { status } = req.body;
    const userId = req.user.id;

    // Validate status
    const validStatuses = ['sent', 'delivered', 'seen'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid status. Must be one of: sent, delivered, seen'
      });
    }

    // Find the request and check ownership
    const request = await CustomerRequest.findById(requestId);
    if (!request) {
      return res.status(404).json({
        success: false,
        message: 'Request not found'
      });
    }

    // Check if user is the receiver
    if (request.receiverId.toString() !== userId) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. You are not the receiver of this request.'
      });
    }

    // Update status
    request.status = status;
    await request.save();

    res.json({
      success: true,
      message: 'Request status updated successfully',
      data: request
    });

  } catch (error) {
    console.error('Error updating request status:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update request status',
      error: error.message
    });
  }
};

// Update request with response (business owner)
const updateRequestResponse = async (req, res) => {
  try {
    const { requestId } = req.params;
    let { orderId, response, estimatedPrice, estimatedDeliveryTime, selectedProducts, receiverId } = req.body;
    const userId = req.user.id;

    // Upload response images if any and create a new CustomerRequest message addressed to receiverId
    let imageUrls = [];
    let responseMessage = null;
    if (req.files && req.files.length > 0) {
      for (const file of req.files) {
        try {
          const base64Data = `data:${file.mimetype};base64,${file.buffer.toString('base64')}`;
          const s3Key = await uploadBase64ImageToS3(base64Data);
          const s3Url = getS3ObjectUrl(s3Key);
          imageUrls.push(s3Url);
        } catch (uploadError) {
          console.error('Error uploading response image to S3:', uploadError);
        }
      }
    }

    // Create a new customer request entry as a response message (sender = business owner)
    if (receiverId && (response || (req.files && req.files.length > 0))) {
      try {
        responseMessage = new CustomerRequest({
          orderId: orderId || null,
          senderId: userId,
          receiverId: receiverId,
          text: String(response).trim(),
          images: imageUrls,
          status: 'sent'
        });
        await responseMessage.save();

        const io = req.app.get('io');
        if (io) {
          io.emit('newCustomerRequest', {
            requestId: responseMessage._id,
            senderId: userId,
            receiverId: receiverId,
            message: String(response).trim(),
            images: imageUrls,
            createdAt: responseMessage.createdAt
          });
        }
      } catch (msgErr) {
        console.error('Error creating response message:', msgErr);
      }
    }
    // Find the order by orderId and update it (do not change logic of adding items)
    if (orderId) {
      console.log('Looking for order by orderId:', orderId);
      const order = await Order.findById(orderId);

      console.log('Order found:', order ? order._id : 'No order found');
      console.log('Order details:', order ? {
        _id: order._id,
        status: order.status,
        items: selectedProducts,
        subtotalAmount: order.subtotalAmount,
        totalAmount: order.totalAmount,
        requestId: order.requestId,
        responseId: order.responseId
      } : 'No order');

      if (order) {
        console.log('Updating existing order...');

        // Update order with selected products and pricing
        const orderUpdateData = {
          status: 'RESPONSETOCUSTOMER', // Set status to RESPONSETOCUSTOMER
          ...(responseMessage?._id ? { responseId: responseMessage._id } : {}),
          updatedAt: new Date()
        };

        // If selectedProducts are provided, update items and calculate totals
        if (selectedProducts) {
          if (typeof selectedProducts === 'string') {
            try { selectedProducts = JSON.parse(selectedProducts); } catch (_) { }
          }
        }
        if (Array.isArray(selectedProducts) && selectedProducts.length > 0) {
          console.log('Updating order with selected products:', selectedProducts);

          // Transform selectedProducts to order items format (mirror instoreOrder semantics)
          const orderItems = selectedProducts.map(product => {
            const quantity = Number(product.quantity) || 1;
            const unitPrice = Number(
              product.unitPrice ?? product.price ?? product.totalPrice ?? 0
            );
            const lineTotal = unitPrice * quantity;

            return {
              itemId: product.itemId || product._id || product.id,
              name: product.name,
              quantity,
              unitPrice, // per-unit price
              totalPrice: unitPrice, // keep compatibility: totalPrice stores unit price like instoreOrder
              lineTotal, // pre-calculate line total like instoreOrder
              lineKind: "standard",
              photos: product.photos || [],
              foodType: product.foodType,
              category: product.category,
              subcategory: product.subcategory
            };
          });

          // Calculate totals from line totals
          const subtotalAmount = orderItems.reduce((sum, it) => sum + (Number(it.lineTotal) || 0), 0);
          const gstAmount = 0;
          const totalAmount = subtotalAmount + (order.deliveryCharge || 0);

          orderUpdateData.items = orderItems;
          orderUpdateData.subtotalAmount = subtotalAmount;
          orderUpdateData.gstAmount = gstAmount;
          orderUpdateData.gstPercentage = 0;
          orderUpdateData.totalAmount = totalAmount;

          console.log('Order update data:', {
            items: orderItems.length,
            subtotalAmount,
            gstAmount,
            totalAmount
          });
        } else if (estimatedPrice) {
          console.log('Updating order with estimated price only:', estimatedPrice);

          // If no selectedProducts but estimatedPrice is provided, mirror instore: no GST
          const gstAmount = 0;
          const totalAmount = Number(estimatedPrice) + (order.deliveryCharge || 0);

          orderUpdateData.subtotalAmount = Number(estimatedPrice);
          orderUpdateData.gstAmount = gstAmount;
          orderUpdateData.gstPercentage = 0;
          orderUpdateData.totalAmount = totalAmount;
        }

        const updatedOrder = await Order.findByIdAndUpdate(
          order._id,
          orderUpdateData,
          { new: true }
        );

        console.log('Order updated successfully:', updatedOrder._id);
        console.log('Updated order totals:', {
          subtotalAmount: updatedOrder.subtotalAmount,
          totalAmount: updatedOrder.totalAmount,
          items: updatedOrder.items.length,
          status: updatedOrder.status
        });
      } else {
        console.log('No order found with orderId:', orderId);
        return res.status(404).json({ success: false, message: "Order not found" });
      }
    }

    console.log('=== updateRequestResponse Complete ===');

    res.json({
      success: true,
      message: 'Response sent to customer successfully',
      data: {
        responseMessage: responseMessage || null,
        order: typeof updatedOrder !== 'undefined' ? updatedOrder : null,
      }
    });

  } catch (error) {
    console.error('Error updating request response:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to send response',
      error: error.message
    });
  }
};

// Delete a customer request
const deleteCustomerRequest = async (req, res) => {
  try {
    const { requestId } = req.params;
    const userId = req.user.id;

    const request = await CustomerRequest.findById(requestId);
    if (!request) {
      return res.status(404).json({
        success: false,
        message: 'Request not found'
      });
    }

    // Check if user is the sender or receiver
    const isAuthorized = request.senderId.toString() === userId ||
      request.receiverId.toString() === userId;

    if (!isAuthorized) {
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    // Delete associated images from S3
    if (request.images && request.images.length > 0) {
      for (const imageUrl of request.images) {
        try {
          // Extract S3 key from URL
          const urlParts = imageUrl.split('/');
          const s3Key = urlParts[urlParts.length - 1];
          await deleteS3Object(s3Key);
        } catch (deleteError) {
          console.error('Error deleting S3 object:', deleteError);
          // Continue with deletion even if S3 cleanup fails
        }
      }
    }

    await CustomerRequest.findByIdAndDelete(requestId);

    res.json({
      success: true,
      message: 'Request deleted successfully'
    });

  } catch (error) {
    console.error('Error deleting customer request:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete request',
      error: error.message
    });
  }
};

// Handle customer response to business message
const handleCustomerResponse = async (req, res) => {
  try {
    const { requestId } = req.params;
    const { customerMessage } = req.body;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ success: false, message: "User not authenticated" });
    }

    // Find the customer request
    const request = await CustomerRequest.findById(requestId);
    if (!request) {
      return res.status(404).json({ success: false, message: "Request not found" });
    }

    // Check if the user owns this request
    if (request.userId.toString() !== userId) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    // Add customer message to the request
    if (!request.customerMessages) {
      request.customerMessages = [];
    }
    request.customerMessages.push({
      message: customerMessage,
      timestamp: new Date()
    });

    await request.save();

    res.json({
      success: true,
      message: "Customer message sent successfully",
      data: request
    });

  } catch (error) {
    console.error("Error handling customer response:", error);
    res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// Get chat messages for a specific order (on-demand)
const getOrderChatMessages = async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!orderId) return res.status(400).json({ success: false, message: 'orderId required' });

    const messages = await CustomerRequest.find({ orderId })
      .select('orderId senderId receiverId text images createdAt status')
      .sort({ createdAt: 1 })
      .lean();

    return res.json({ success: true, data: messages });
  } catch (error) {
    console.error('Error fetching chat messages:', error);
    return res.status(500).json({ success: false, message: 'Failed to load messages', error: error.message });
  }
};

// Get unread message count for a user
const getUnreadMessageCount = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;

    let unreadCount = 0;

    if (userRole === 'business' || userRole === 'restaurant') {
      // For business users, count messages where they are the receiver and status is not 'seen'
      unreadCount = await CustomerRequest.countDocuments({
        receiverId: userId,
        status: { $ne: 'seen' }
      });
    } else {
      // For customer users, count messages where they are the receiver and status is not 'seen'
      unreadCount = await CustomerRequest.countDocuments({
        receiverId: userId,
        status: { $ne: 'seen' }
      });
    }

    res.json({
      success: true,
      data: {
        unreadCount: unreadCount
      }
    });

  } catch (error) {
    console.error('Error fetching unread message count:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to load unread count',
      error: error.message
    });
  }
};

// Get customer request counts by status
const getCustomerRequestCounts = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;

    let counts = {};

    if (userRole === 'business' || userRole === 'restaurant') {
      // For business users, count requests where they are the receiver
      counts = {
        REQUEST_PLACED: await CustomerRequest.countDocuments({
          receiverId: userId,
          status: 'sent'
        }),
        REQUEST_SEEN: await CustomerRequest.countDocuments({
          receiverId: userId,
          status: 'seen'
        }),
        REQUEST_DELIVERED: await CustomerRequest.countDocuments({
          receiverId: userId,
          status: 'delivered'
        })
      };
    } else {
      // For customer users, count requests where they are the sender
      counts = {
        REQUEST_PLACED: await CustomerRequest.countDocuments({
          senderId: userId,
          status: 'sent'
        }),
        REQUEST_SEEN: await CustomerRequest.countDocuments({
          senderId: userId,
          status: 'seen'
        }),
        REQUEST_DELIVERED: await CustomerRequest.countDocuments({
          senderId: userId,
          status: 'delivered'
        })
      };
    }

    res.json({
      success: true,
      data: counts
    });

  } catch (error) {
    console.error('Error fetching customer request counts:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to load request counts',
      error: error.message
    });
  }
};

// Admin: Get unread message count for a business by ownerId
const getUnreadMessageCountByAdmin = async (req, res) => {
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

    // Count messages where business owner is the receiver and status is not 'seen'
    const unreadCount = await CustomerRequest.countDocuments({
      receiverId: business.owner,
      status: { $ne: 'seen' }
    });

    res.json({
      success: true,
      data: {
        unreadCount: unreadCount
      }
    });

  } catch (error) {
    console.error('Error fetching unread message count by admin:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to load unread count',
      error: error.message
    });
  }
};

// Admin: Get customer requests for a business by ownerId
const getCustomerRequestsByAdmin = async (req, res) => {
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

    const requests = await CustomerRequest.find({ receiverId: business.owner })
      .populate('senderId', 'username email')
      .populate('orderId', 'status restaurantName')
      .sort({ createdAt: -1 });

    res.json({
      success: true,
      data: requests
    });

  } catch (error) {
    console.error('Error fetching customer requests by admin:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch customer requests',
      error: error.message
    });
  }
};

module.exports = {
  createCustomerRequest: [upload.array('images', 2), createCustomerRequest],
  getCustomerRequestsByBusiness,
  getMyCustomerRequests,
  updateRequestStatus,
  updateRequestResponse,
  deleteCustomerRequest,
  getOrderChatMessages,
  getUnreadMessageCount,
  getCustomerRequestCounts,
  getUnreadMessageCountByAdmin,
  getCustomerRequestsByAdmin,
};
