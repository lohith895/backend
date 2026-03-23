/**
 * auth.js — middleware/auth.js
 * Provides `protect` and `isBusinessOwner` used by FlashSale and PromoCode routes.
 * Accepts token from Authorization header (Bearer) OR cookie.
 */
const jwt = require('jsonwebtoken');
const Business = require('../models/businessModel');

// ── protect: verifies JWT and populates req.user ──────────────────────────
const protect = (req, res, next) => {
    let token;

    // 1. Check Authorization header (Bearer token — sent by business-app frontend)
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
        token = req.headers.authorization.split(' ')[1];
    }
    // 2. Fallback: cookie
    if (!token && req.cookies?.token) {
        token = req.cookies.token;
    }

    if (!token) {
        return res.status(401).json({ success: false, message: 'Not authenticated. No token provided.' });
    }

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        req.user = decoded; // { id, role, ... }
        next();
    } catch (err) {
        return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
    }
};

// ── isBusinessOwner: ensures the user owns a business and attaches businessId ──
const isBusinessOwner = async (req, res, next) => {
    try {
        if (!req.user) {
            return res.status(401).json({ success: false, message: 'Not authenticated.' });
        }

        const userId = req.user.id || req.user._id;

        // Admins can act as any business owner — skip check
        if (req.user.role === 'admin') {
            req.user.businessId = req.query.businessId || req.body.businessId || null;
            return next();
        }

        // Find the business owned by this user
        const business = await Business.findOne({ owner: userId }).select('_id status').lean();

        if (!business) {
            return res.status(403).json({ success: false, message: 'No business found for this account.' });
        }

        // Attach businessId to req.user so controllers can use req.user.businessId
        req.user.businessId = business._id;
        next();
    } catch (err) {
        console.error('[isBusinessOwner]', err);
        return res.status(500).json({ success: false, message: 'Server error in auth middleware.' });
    }
};

module.exports = { protect, isBusinessOwner };
