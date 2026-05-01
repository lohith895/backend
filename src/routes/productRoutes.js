const express = require('express');

const router = express.Router();
const {
  getProducts,
  getSingleProduct,
  getHotSellingItems,
  getHighDiscountProducts,
  getStoreDeals,
  getNewArrivals,
  getRelatedProducts,
  getPopularSubcategoriesByBusiness,
  getPopularCategories,
  getCategorySalesStats,
  debugCategorySalesStats,
  clearCache,
} = require('../controllers/productController');

// ⚠️ IMPORTANT: Specific routes MUST come BEFORE parameterized routes (:id)

// Category endpoints - PUT THESE FIRST
router.get('/categories/sales-stats/debug', debugCategorySalesStats);
router.get('/categories/sales-stats', getCategorySalesStats);
router.get('/categories/popular', getPopularCategories);

// Product list endpoints - BEFORE :id route
router.get('/', getProducts);
router.get('/hot-selling', getHotSellingItems);
router.get('/high-discount', getHighDiscountProducts);
router.get('/store-deals', getStoreDeals);
router.get('/new-arrivals', getNewArrivals);
router.get('/related', getRelatedProducts);
router.get('/popular-subcategories', getPopularSubcategoriesByBusiness);

// Cache management
router.post('/cache/clear', clearCache);

// Parameterized route - PUT THIS LAST
router.get('/:id', getSingleProduct);

module.exports = router;
