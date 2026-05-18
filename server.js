const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const dotenv = require("dotenv");

// Load environment variables FIRST before other imports
dotenv.config();

const connectDB = require('./src/config/db');
const fs = require('fs');
const path = require('path');
const cookieParser = require('cookie-parser');
const http = require('http');
const { Server } = require('socket.io');
const CustomerRequest = require('./src/models/customerRequestModel');
const barcodeRoutes = require('./src/routes/BarcodeRoutes');
const wishlistRoutes = require("./src/routes/wishlistRoutes");
const categoryRoutes = require("./src/routes/categoryRoutes");

//  NEW: Import models for socket location updates
const DeliveryPartner = require('./src/models/deliveryPartnerModel');
const Order = require('./src/models/orderModel');

// Create uploads directory if it doesn't exist
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
}

// Environment variables already loaded above

// Validate essential environment variables
if (!process.env.MONGO_URI) {
    console.error('FATAL ERROR: MONGO_URI is not defined in environment variables');
    process.exit(1);
}

if (!process.env.JWT_SECRET) {
    console.error('FATAL ERROR: JWT_SECRET is not defined in environment variables');
    process.exit(1);
}

// Import routes
const authRoutes = require('./src/routes/authRoutes');
const menuRoutes = require('./src/routes/menuRoutes');
const cartRoutes = require('./src/routes/cartRoutes');
const orderRoutes = require('./src/routes/orderRoutes');
const buninessRoutes = require('./src/routes/businessRoutes');
const customerAddressRoutes = require('./src/routes/customerAddressRoutes');
const searchRoutes = require('./src/routes/searchRoutes');
const feedbackRoutes = require('./src/routes/feedbackRoutes');
const subdomainRoutes = require('./src/routes/subdomainRoutes');
const deliveryPartnerRoutes = require('./src/routes/deliveryPartnerRoutes');
const settingsRoutes = require('./src/routes/settingsRoutes');
const offersRoutes = require("./src/routes/offersRoutes");
const customerRequestRoutes = require('./src/routes/customerRequestRoutes');
const paymentRoutes = require("./src/routes/paymentRoutes");
const whatsappRoutes = require("./src/routes/whatsappRoutes");
const cartoffersRoutes = require("./src/routes/cartoffersRoutes");
const partnerRoutes = require("./src/routes/partnerRoutes");
const productRoutes = require('./src/routes/productRoutes');
const supplierRoutes = require('./src/routes/supplierRoutes');
const locationRoutes = require('./src/routes/locationRoutes');
const returnRoutes = require('./src/routes/returnRoutes');
const flashSaleRoutes = require('./src/routes/FlashsaleRoutes');
const promoCodeRoutes = require('./src/routes/PromocodeRoutes');
const imageProxyRoutes = require('./src/routes/imageProxyRoutes');


const app = express();
const server = http.createServer(app);

// Allow all subdomains of shopatb2b.com and localhost development ports
const allowedOriginRegex = /^https?:\/\/(?:[a-zA-Z0-9-]+\.)*shopatb2b\.com$/;
const localhostRegex = /^https?:\/\/localhost:\d+$/;
const ipAddressRegex = /^https?:\/\/10\.67\.197\.104:(5173|5174|5175|5176)$/;

// Helper function for origin validation
function isAllowedOrigin(origin) {
    return allowedOriginRegex.test(origin) ||
        localhostRegex.test(origin) ||
        ipAddressRegex.test(origin);
}

// CORS options with logging
const corsOptions = {
    origin: function (origin, callback) {
        if (!origin) return callback(null, true);
        if (isAllowedOrigin(origin)) {
            return callback(null, true);
        }
        console.error(`CORS blocked origin: ${origin}`);
        return callback(new Error('Not allowed by CORS'), false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
};

// Initialize Socket.IO with same origin check
const io = new Server(server, {
    cors: {
        origin: (origin, callback) => {
            if (!origin) return callback(null, true);
            if (isAllowedOrigin(origin)) {
                return callback(null, true);
            }
            console.error(`Socket.IO CORS blocked origin: ${origin}`);
            return callback('Origin not allowed by Socket.IO CORS', false);
        },
        methods: ["GET", "POST"],
        credentials: true
    }
});
app.set('io', io);

// Maintain online users map
const onlineUsers = new Map(); // userId -> Set(socketId)
const socketToUser = new Map(); // socketId -> userId

//  Track order rooms for delivery tracking
const orderRooms = new Map(); // orderId -> Set(socketId)

//  Track delivery partners for their current order
const partnerToOrder = new Map(); // partnerId -> orderId

// Socket.IO events
io.on('connection', (socket) => {
    console.log(` Socket connected: ${socket.id}`);

    socket.on('newOrder', (orderData) => {
        console.log('🛒 New order received:', orderData);
        io.emit('newOrder', orderData);
    });

    socket.on('orderStatusUpdate', (orderData) => {
        console.log('📦 Order status update received:', orderData);
        io.emit('orderStatusUpdate', orderData);

        // Also emit to specific order room
        if (orderData._id || orderData.orderId) {
            const orderId = orderData._id || orderData.orderId;
            io.to(`order_${orderId}`).emit('orderStatusUpdate', orderData);
        }
    });

    socket.on('deliveryReadyOrder', (orderData) => {
        console.log('🚚 Delivery ready order received:', orderData);
        io.emit('deliveryReadyOrder', orderData);
    });

    socket.on('deliveryPartnerAssigned', (orderData) => {
        console.log('👤 Delivery partner assigned:', orderData);
        io.emit('deliveryPartnerAssigned', orderData);

        // Also emit to specific order room
        if (orderData._id || orderData.orderId) {
            const orderId = orderData._id || orderData.orderId;
            io.to(`order_${orderId}`).emit('deliveryPartnerAssigned', orderData);
        }
    });

    // ═══════════════════════════════════════════════════════════════════════
    // ORDER TRACKING ROOM EVENTS (For Real-Time Location Tracking)
    // ═══════════════════════════════════════════════════════════════════════

    // Customer joins order room to receive real-time delivery updates
    socket.on('joinOrderRoom', (orderId) => {
        if (!orderId) return;

        const roomName = `order_${orderId}`;
        socket.join(roomName);

        // Track order room membership
        if (!orderRooms.has(orderId)) {
            orderRooms.set(orderId, new Set());
        }
        orderRooms.get(orderId).add(socket.id);

        console.log(`📍 Socket ${socket.id} joined order tracking room: ${roomName}`);
    });

    // Customer leaves order room
    socket.on('leaveOrderRoom', (orderId) => {
        if (!orderId) return;

        const roomName = `order_${orderId}`;
        socket.leave(roomName);

        // Remove from tracking
        if (orderRooms.has(orderId)) {
            orderRooms.get(orderId).delete(socket.id);
            if (orderRooms.get(orderId).size === 0) {
                orderRooms.delete(orderId);
            }
        }

        console.log(`📍 Socket ${socket.id} left order tracking room: ${roomName}`);
    });

    //  Delivery partner sends location update via socket
    //  Delivery partner sends location update via socket
    socket.on('updateDeliveryLocation', async (data) => {
        try {
            let { orderId, partnerId, partnerName, latitude, longitude, heading, speed, accuracy } = data;

            // 1️⃣ Validate coordinates safely (allow 0 values)
            if (latitude == null || longitude == null) {
                console.log(' Missing coordinates:', data);
                return;
            }

            const lat = parseFloat(latitude);
            const lng = parseFloat(longitude);

            if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
                console.log(' Invalid coordinates:', { latitude, longitude });
                return;
            }

            // 2️⃣ Always fetch FRESH partner from DB (CRITICAL FIX)
            let freshPartner = null;

            if (partnerId) {
                freshPartner = await DeliveryPartner.findById(partnerId);
                if (!freshPartner) {
                    console.log(' Delivery partner not found in DB');
                    return;
                }
            }

            // 3️⃣ Update partner current location (even if no order yet)
            if (freshPartner) {
                await DeliveryPartner.findByIdAndUpdate(
                    partnerId,
                    {
                        currentLocation: {
                            type: 'Point',
                            coordinates: [lng, lat],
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
                    }
                );
            }

            // 4️⃣ Auto-resolve orderId if not provided
            if (!orderId && freshPartner?.currentOrderId) {
                orderId = freshPartner.currentOrderId.toString();
                console.log(`🔄 Auto-resolved orderId from partner: ${orderId}`);
            }

            // 5️⃣ If still no order → just save GPS but don't broadcast
            if (!orderId) {
                console.log('ℹ️ No active order. GPS saved but not broadcast.');
                return;
            }

            console.log(`📍 Location update for order ${orderId}:`, { lat, lng });

            // 6️⃣ Update order tracking history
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

            // 7️⃣ Broadcast to order room
            io.to(`order_${orderId}`).emit('deliveryPartnerLocation', {
                orderId,
                partnerId: partnerId || null,
                partnerName: partnerName || null,
                latitude: lat,
                longitude: lng,
                heading: heading || 0,
                speed: speed || 0,
                accuracy: accuracy || 0,
                timestamp: new Date()
            });

        } catch (err) {
            console.error(' Error updating delivery location via socket:', err);
        }
    });

    //  Delivery partner starts tracking for an order
    socket.on('startDeliveryTracking', (data) => {
        const { orderId, partnerId } = data;
        if (!orderId || !partnerId) return;

        // Track which order this partner is delivering
        partnerToOrder.set(partnerId, orderId);

        // Join the order room
        socket.join(`order_${orderId}`);

        console.log(`🚀 Partner ${partnerId} started tracking for order ${orderId}`);
    });

    //  Delivery partner stops tracking (delivery complete)
    socket.on('stopDeliveryTracking', (data) => {
        const { orderId, partnerId } = data;
        if (!orderId) return;

        if (partnerId) {
            partnerToOrder.delete(partnerId);
        }

        socket.leave(`order_${orderId}`);

        console.log(`🏁 Tracking stopped for order ${orderId}`);
    });

    // ═══════════════════════════════════════════════════════════════════════
    // END OF TRACKING EVENTS
    // ═══════════════════════════════════════════════════════════════════════

    // Join user-specific rooms for targeted messaging
    socket.on('joinUserRoom', (data) => {
        const { userId, userType } = data;
        const roomName = `${userType}_${userId}`;
        socket.join(roomName);
        console.log(`User ${userId} (${userType}) joined room: ${roomName}`);
        // track online user
        if (userId) {
            if (!onlineUsers.has(String(userId))) onlineUsers.set(String(userId), new Set());
            onlineUsers.get(String(userId)).add(socket.id);
            socketToUser.set(socket.id, String(userId));
        }
    });

    // Leave user-specific rooms
    socket.on('leaveUserRoom', (data) => {
        const { userId, userType } = data;
        const roomName = `${userType}_${userId}`;
        socket.leave(roomName);
        console.log(`User ${userId} (${userType}) left room: ${roomName}`);
    });

    // Customer request communication events
    socket.on('newCustomerMessage', (messageData) => {
        console.log('💬 New customer message:', messageData);
        // Emit to business owner's room
        const businessRoom = `business_${messageData.businessOwnerId}`;
        io.to(businessRoom).emit('newCustomerMessage', messageData);
    });

    socket.on('newBusinessMessage', (messageData) => {
        console.log('💬 New business message:', messageData);
        // Emit to customer's room
        const customerRoom = `customer_${messageData.customerId}`;
        io.to(customerRoom).emit('newBusinessMessage', messageData);
    });

    // New customer request event
    socket.on('newCustomerRequest', (requestData) => {
        console.log('📝 New customer request:', requestData);
        // Emit to business owner's room
        const businessRoom = `business_${requestData.businessOwnerId}`;
        io.to(businessRoom).emit('newCustomerRequest', requestData);
    });

    socket.on('disconnect', () => {
        console.log(` Socket disconnected: ${socket.id}`);

        // Clean up user tracking
        const userId = socketToUser.get(socket.id);
        if (userId && onlineUsers.has(userId)) {
            const set = onlineUsers.get(userId);
            set.delete(socket.id);
            if (set.size === 0) onlineUsers.delete(userId);
        }
        socketToUser.delete(socket.id);

        // Clean up order room tracking
        for (const [orderId, sockets] of orderRooms.entries()) {
            if (sockets.has(socket.id)) {
                sockets.delete(socket.id);
                if (sockets.size === 0) {
                    orderRooms.delete(orderId);
                }
            }
        }
    });

    // --- Messaging flow ---
    // Sender emits to send a message
    socket.on('message:send', async (payload, ack) => {
        try {
            const { orderId, senderId, receiverId, text = '', images = [] } = payload || {};
            if (!senderId || !receiverId || (!text && (!images || images.length === 0))) {
                const err = { error: 'Invalid payload' };
                if (ack) return ack({ success: false, ...err });
                return;
            }

            const message = await CustomerRequest.create({
                orderId: orderId || null,
                senderId,
                receiverId,
                text: String(text).trim(),
                images: Array.isArray(images) ? images : [],
                status: 'sent'
            });

            const msgObj = message.toObject();

            // Emit to receiver room
            const receiverRoom = `customer_${receiverId}`;
            const businessRoom = `business_${receiverId}`;
            io.to(receiverRoom).emit('message:receive', msgObj);
            io.to(businessRoom).emit('message:receive', msgObj);

            // Acknowledge sender
            if (ack) ack({ success: true, data: msgObj });
            // Also echo to sender so UI can reconcile optimistic update
            const senderCustomerRoom = `customer_${senderId}`;
            const senderBusinessRoom = `business_${senderId}`;
            io.to(senderCustomerRoom).emit('message:sent', msgObj);
            io.to(senderBusinessRoom).emit('message:sent', msgObj);
        } catch (e) {
            console.error('message:send error', e);
            if (ack) ack({ success: false, error: e.message });
        }
    });

    // Receiver confirms delivery (client calls this when it receives message)
    socket.on('message:receive', async (payload, ack) => {
        try {
            const { messageId } = payload || {};
            if (!messageId) return ack && ack({ success: false, error: 'messageId required' });
            const doc = await CustomerRequest.findById(messageId);
            if (!doc) return ack && ack({ success: false, error: 'Message not found' });
            if (doc.status !== 'seen') {
                doc.status = 'delivered';
                await doc.save();
            }
            const msgObj = doc.toObject();
            // Notify original sender about status update
            const senderCustomerRoom = `customer_${doc.senderId}`;
            const senderBusinessRoom = `business_${doc.senderId}`;
            io.to(senderCustomerRoom).emit('message:status', { messageId: doc._id, status: 'delivered' });
            io.to(senderBusinessRoom).emit('message:status', { messageId: doc._id, status: 'delivered' });
            ack && ack({ success: true });
        } catch (e) {
            console.error('message:receive error', e);
            ack && ack({ success: false, error: e.message });
        }
    });

    // Generic status update (delivered/seen)
    socket.on('message:status', async (payload, ack) => {
        try {
            const { messageId, status } = payload || {};
            if (!messageId || !['sent', 'delivered', 'seen'].includes(status)) {
                return ack && ack({ success: false, error: 'Invalid payload' });
            }
            const doc = await CustomerRequest.findByIdAndUpdate(messageId, { status }, { new: true });
            if (!doc) return ack && ack({ success: false, error: 'Message not found' });
            const senderCustomerRoom = `customer_${doc.senderId}`;
            const senderBusinessRoom = `business_${doc.senderId}`;
            io.to(senderCustomerRoom).emit('message:status', { messageId: doc._id, status });
            io.to(senderBusinessRoom).emit('message:status', { messageId: doc._id, status });
            ack && ack({ success: true });
        } catch (e) {
            console.error('message:status error', e);
            ack && ack({ success: false, error: e.message });
        }
    });

    // Mark messages for an order as seen by a receiver when opening chat
    socket.on('message:seen', async (payload, ack) => {
        try {
            const { orderId, receiverId } = payload || {};
            if (!orderId || !receiverId) {
                return ack && ack({ success: false, error: 'orderId and receiverId required' });
            }
            // Find messages to update to seen
            const toUpdate = await CustomerRequest.find({ orderId, receiverId, status: { $ne: 'seen' } }).select('_id senderId');
            if (!toUpdate.length) return ack && ack({ success: true, updated: 0 });
            const ids = toUpdate.map(d => d._id);
            await CustomerRequest.updateMany({ _id: { $in: ids } }, { $set: { status: 'seen' } });
            // Notify each sender
            for (const doc of toUpdate) {
                const senderCustomerRoom = `customer_${doc.senderId}`;
                const senderBusinessRoom = `business_${doc.senderId}`;
                io.to(senderCustomerRoom).emit('message:status', { messageId: doc._id, status: 'seen' });
                io.to(senderBusinessRoom).emit('message:status', { messageId: doc._id, status: 'seen' });
            }
            ack && ack({ success: true, updated: ids.length });
        } catch (e) {
            console.error('message:seen error', e);
            ack && ack({ success: false, error: e.message });
        }
    });
});

// Middleware
app.use((req, res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
    next();
});
app.use(cors(corsOptions));
app.use(cookieParser());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use('/uploads', express.static('uploads'));

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/menu', menuRoutes);
app.use('/api/cart', cartRoutes);
app.use('/api/orders', orderRoutes);
app.use("/api/products", productRoutes);
app.use("/api/wishlist", wishlistRoutes);
app.use("/api/suppliers", supplierRoutes);
app.use("/api/categories", categoryRoutes);
app.use('/api/customer-address', customerAddressRoutes);
app.use('/api/restaurants', buninessRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/feedback', feedbackRoutes);
app.use('/api/subdomain', subdomainRoutes);
app.use('/api/delivery-partner', deliveryPartnerRoutes);
app.use('/api/settings', settingsRoutes);
app.use("/api/offers", offersRoutes);
app.use('/api/customer-requests', customerRequestRoutes);
app.use("/api/payments", paymentRoutes);
app.use("/api/whatsapp", whatsappRoutes);
app.use("/api/cart-offers", cartoffersRoutes);
app.use("/api/partners", partnerRoutes);
app.use("/api/barcode", barcodeRoutes);
app.use("/api/tax", require("./src/routes/taxRoutes"));
app.use('/api/location', locationRoutes);
app.use('/api/returns', returnRoutes);
app.use('/api/flashsales', flashSaleRoutes);
app.use('/api/saved-stores', require('./src/routes/savedStoreRoutes'));
app.use('/api/promocodes', promoCodeRoutes);
app.use('/api/images', imageProxyRoutes);



// Connect to MongoDB with monitoring
connectDB()
    .then(() => console.log('Connected to MongoDB with monitoring'))
    .catch(err => console.error('MongoDB connection error:', err));

// Start the server
const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
    console.log(` Server running on port ${PORT}`);
});