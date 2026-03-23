const express = require("express");
const router = express.Router();

const {
  getCategories,
  getCategoriesForMyBusiness,
  debugCategories,
} = require("../controllers/categoryController");

const authMiddleware = require("../middleware/authMiddleware");
const restaurantMiddleware = require("../middleware/restaurantMiddleware");

/* =====================================================
   PUBLIC ROUTES (No authentication required)
===================================================== */

// ✅ PUBLIC - Get categories by businessType query param
// Anyone can access (guests, non-logged in users)
router.get("/", getCategories);

/* =====================================================
   PROTECTED ROUTES (Authentication required)
===================================================== */

// 🔒 Debug route (remove in production)
router.get("/debug", authMiddleware, debugCategories);

// 🔒 Get categories for logged-in user's restaurant
router.get("/my-business", authMiddleware, restaurantMiddleware, getCategoriesForMyBusiness);

module.exports = router;