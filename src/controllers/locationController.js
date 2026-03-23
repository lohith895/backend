const DeliveryPartner = require('../models/deliveryPartnerModel');
const Order = require('../models/orderModel');

/**
 * @route   POST /api/location/update
 * @desc    Update delivery partner's current GPS location
 * @access  Private (Delivery Partner only)
 */
const updateLocation = async (req, res) => {
  try {
    let { latitude, longitude, heading, speed, accuracy, orderId } = req.body;
    const deliveryPartnerId = req.deliveryPartner._id;

    // Validate required fields
    if (latitude == null || longitude == null) {
      return res.status(400).json({ error: 'Latitude and longitude are required' });
    }

    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);

    // Validate coordinate ranges
    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return res.status(400).json({ error: 'Invalid coordinates' });
    }

    // 🔥 If orderId is missing, auto-resolve from partner.currentOrderId
    if (!orderId) {
      const existingPartner = await DeliveryPartner.findById(deliveryPartnerId);
      if (existingPartner?.currentOrderId) {
        orderId = existingPartner.currentOrderId.toString();
        console.log(`🔄 Auto-resolved orderId from partner: ${orderId}`);
      }
    }

    // 1. Update delivery partner's current location
    const partner = await DeliveryPartner.findByIdAndUpdate(
      deliveryPartnerId,
      {
        currentLocation: {
          type: 'Point',
          coordinates: [lng, lat], // GeoJSON format
          heading: heading || 0,
          speed: speed || 0,
          accuracy: accuracy || 0,
          updatedAt: new Date()
        },
        $push: {
          locationHistory: {
            $each: [{
              coordinates: [lng, lat],
              timestamp: new Date()
            }],
            $slice: -100
          }
        }
      },
      { new: true }
    );

    if (!partner) {
      return res.status(404).json({ error: 'Delivery partner not found' });
    }

    // 2. Update order tracking if orderId exists
    if (orderId) {
      await Order.findByIdAndUpdate(
        orderId,
        {
          $push: {
            deliveryTrackingHistory: {
              $each: [{
                coordinates: [lng, lat],
                timestamp: new Date(),
                heading: heading || 0,
                speed: speed || 0
              }],
              $slice: -100
            }
          }
        }
      );

      // 3. Broadcast via Socket.IO
      const io = req.app.get('io');
      if (io) {
        io.to(`order_${orderId}`).emit('deliveryPartnerLocation', {
          orderId,
          partnerId: deliveryPartnerId,
          partnerName: partner.name,
          latitude: lat,
          longitude: lng,
          heading: heading || 0,
          speed: speed || 0,
          accuracy: accuracy || 0,
          timestamp: new Date()
        });

        console.log(`📍 Location broadcast to order_${orderId}:`, { lat, lng, speed: speed || 0 });
      }
    } else {
      console.log('⚠️ No active order found for this partner. GPS saved but not broadcast.');
    }

    res.json({
      success: true,
      message: 'Location updated successfully',
      location: {
        latitude: lat,
        longitude: lng,
        heading: heading || 0,
        speed: speed || 0,
        accuracy: accuracy || 0,
        updatedAt: partner.currentLocation.updatedAt
      }
    });

  } catch (err) {
    console.error('[Location Update Error]', err);
    res.status(500).json({ error: 'Failed to update location', details: err.message });
  }
};

/**
 * @route   GET /api/location/tracking/:orderId
 * @desc    Get order tracking information
 * @access  Private (Customer who owns the order)
 */
const getOrderTrackingInfo = async (req, res) => {
  try {
    const { orderId } = req.params;
    const userId = req.user.id;

    const order = await Order.findById(orderId)
      .populate('customerAddress')
      .populate({
        path: 'deliveryPartnerId',
        select: 'name mobileNumber photo vehicleType vehicleNumber currentLocation'
      })
      .populate('restaurantId', 'name location address');

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.user?.toString() !== userId) {
      return res.status(403).json({ error: 'Unauthorized access to this order' });
    }

    let customerLat = 0;
    let customerLng = 0;
    let customerAddressString = null;

    if (order.deliveryLocation?.coordinates?.length === 2) {
      customerLng = order.deliveryLocation.coordinates[0];
      customerLat = order.deliveryLocation.coordinates[1];
      customerAddressString = order.deliveryLocation.address;
    }

    if ((!customerLat || !customerLng) && order.customerAddress) {
      const ca = order.customerAddress;

      if (ca.location?.coordinates?.length === 2) {
        customerLng = ca.location.coordinates[0];
        customerLat = ca.location.coordinates[1];
      }

      if (typeof ca === 'string') {
        customerAddressString = ca;
      } else {
        const parts = [
          ca.street || ca.addressLine1,
          ca.landmark,
          ca.city,
          ca.state,
          ca.pincode || ca.postalCode
        ].filter(Boolean);
        customerAddressString = parts.join(', ') || null;
      }
    }

    const partner = order.deliveryPartnerId;
    let partnerLat = null;
    let partnerLng = null;
    let partnerHeading = 0;
    let partnerSpeed = 0;
    let partnerUpdatedAt = null;

    if (partner?.currentLocation?.coordinates?.length === 2) {
      partnerLng = partner.currentLocation.coordinates[0];
      partnerLat = partner.currentLocation.coordinates[1];
      partnerHeading = partner.currentLocation.heading || 0;
      partnerSpeed = partner.currentLocation.speed || 0;
      partnerUpdatedAt = partner.currentLocation.updatedAt;
    }

    const trackingHistory = (order.deliveryTrackingHistory || []).map(h => ({
      latitude: h.coordinates?.[1],
      longitude: h.coordinates?.[0],
      timestamp: h.timestamp,
      heading: h.heading,
      speed: h.speed
    })).filter(h => h.latitude && h.longitude);

    res.json({
      orderId: order._id,
      orderStatus: order.status,
      orderType: order.orderType,
      restaurantName: order.restaurantName || 'Unknown Restaurant',
      createdAt: order.createdAt,
      estimatedDeliveryTime: order.estimatedDeliveryTime,
      deliveredAt: order.deliveredAt,

      locations: {
        customer: {
          latitude: customerLat,
          longitude: customerLng,
          address: customerAddressString
        },
        deliveryPartner: (partnerLat && partnerLng) ? {
          latitude: partnerLat,
          longitude: partnerLng,
          heading: partnerHeading,
          speed: partnerSpeed,
          accuracy: partner?.currentLocation?.accuracy || 0,
          updatedAt: partnerUpdatedAt
        } : null,
        restaurant: null
      },

      deliveryPartner: partner ? {
        id: partner._id,
        name: partner.name,
        mobileNumber: partner.mobileNumber,
        photo: partner.photo,
        vehicleType: partner.vehicleType,
        vehicleNumber: partner.vehicleNumber
      } : null,

      trackingHistory,
      items: order.items,
      totalAmount: order.totalAmount,
      deliveryCharge: order.deliveryCharge,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus
    });

  } catch (err) {
    console.error('[Tracking Error]', err);
    res.status(500).json({ error: 'Failed to get tracking data', details: err.message });
  }
};

/**
 * @route   GET /api/location/public-tracking/:orderId?email=xxx
 * @desc    Get order tracking information for public tracking page (no auth required)
 * @access  Public (validated by email match)
 */
const getPublicOrderTrackingInfo = async (req, res) => {
  try {
    const { orderId } = req.params;
    const { email } = req.query;

    if (!email) {
      return res.status(400).json({ error: 'Email is required for public tracking' });
    }

    const order = await Order.findById(orderId)
      .populate('customerAddress')
      .populate({
        path: 'deliveryPartnerId',
        select: 'name mobileNumber photo vehicleType vehicleNumber currentLocation'
      })
      .populate('restaurantId', 'name location address');

    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // Validate email matches the order
    const normalizedEmail = email.trim().toLowerCase();
    const orderEmail = order.customerEmail ? order.customerEmail.trim().toLowerCase() : null;

    if (!orderEmail || normalizedEmail !== orderEmail) {
      return res.status(403).json({ error: 'Email does not match this order' });
    }

    let customerLat = 0;
    let customerLng = 0;
    let customerAddressString = null;

    if (order.deliveryLocation?.coordinates?.length === 2) {
      customerLng = order.deliveryLocation.coordinates[0];
      customerLat = order.deliveryLocation.coordinates[1];
      customerAddressString = order.deliveryLocation.address;
    }

    if ((!customerLat || !customerLng) && order.customerAddress) {
      const ca = order.customerAddress;

      if (ca.location?.coordinates?.length === 2) {
        customerLng = ca.location.coordinates[0];
        customerLat = ca.location.coordinates[1];
      }

      if (typeof ca === 'string') {
        customerAddressString = ca;
      } else {
        const parts = [
          ca.street || ca.addressLine1,
          ca.landmark,
          ca.city,
          ca.state,
          ca.pincode || ca.postalCode
        ].filter(Boolean);
        customerAddressString = parts.join(', ') || null;
      }
    }

    const partner = order.deliveryPartnerId;
    let partnerLat = null;
    let partnerLng = null;
    let partnerHeading = 0;
    let partnerSpeed = 0;
    let partnerUpdatedAt = null;

    if (partner?.currentLocation?.coordinates?.length === 2) {
      partnerLng = partner.currentLocation.coordinates[0];
      partnerLat = partner.currentLocation.coordinates[1];
      partnerHeading = partner.currentLocation.heading || 0;
      partnerSpeed = partner.currentLocation.speed || 0;
      partnerUpdatedAt = partner.currentLocation.updatedAt;
    }

    const trackingHistory = (order.deliveryTrackingHistory || []).map(h => ({
      latitude: h.coordinates?.[1],
      longitude: h.coordinates?.[0],
      timestamp: h.timestamp,
      heading: h.heading,
      speed: h.speed
    })).filter(h => h.latitude && h.longitude);

    res.json({
      orderId: order._id,
      orderStatus: order.status,
      orderType: order.orderType,
      restaurantName: order.restaurantName || 'Unknown Restaurant',
      createdAt: order.createdAt,
      estimatedDeliveryTime: order.estimatedDeliveryTime,
      deliveredAt: order.deliveredAt,

      locations: {
        customer: {
          latitude: customerLat,
          longitude: customerLng,
          address: customerAddressString
        },
        deliveryPartner: (partnerLat && partnerLng) ? {
          latitude: partnerLat,
          longitude: partnerLng,
          heading: partnerHeading,
          speed: partnerSpeed,
          accuracy: partner?.currentLocation?.accuracy || 0,
          updatedAt: partnerUpdatedAt
        } : null,
        restaurant: null
      },

      deliveryPartner: partner ? {
        id: partner._id,
        name: partner.name,
        mobileNumber: partner.mobileNumber,
        photo: partner.photo,
        vehicleType: partner.vehicleType,
        vehicleNumber: partner.vehicleNumber
      } : null,

      trackingHistory,
      items: order.items,
      totalAmount: order.totalAmount,
      deliveryCharge: order.deliveryCharge,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus
    });

  } catch (err) {
    console.error('[Public Tracking Error]', err);
    res.status(500).json({ error: 'Failed to get tracking data', details: err.message });
  }
};

module.exports = {
  updateLocation,
  getOrderTrackingInfo,
  getPublicOrderTrackingInfo
};