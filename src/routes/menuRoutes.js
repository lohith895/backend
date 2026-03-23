// src/routes/menuRoutes.js
const express = require("express");

const {
  getMenuStats,
  getMenuStatsByAdmin,
  getMenuItemsPaginated,
  getMenuItemsPaginatedByAdmin,
  // existing
  getAllMenuItems,
  getAllProductsPublic,
  getMenuItem,
  createMenuItem,
  updateMenuItem,
  deleteMenuItem,
  getAllMenuItemsOfPublic,
  getAllMenuItemsInstore,
  bulkCreateMenuItems,
  bulkDeleteMenuItems,
  getAllMenuItemsByAdmin,
  createMenuItemByAdmin,
  updateMenuItemByAdmin,
  deleteMenuItemByAdmin,
  getInstoreMenuByAdmin,
  bulkCreateMenuItemsByAdmin,
  bulkDeleteMenuItemsByAdmin,
  renameCategory,
  renameSubcategory,
  addItemFromMasterInventory,

  // pagination controllers
  getMenuItemsPaged,
  getMenuItemsPagedPublic,
  getCategoriesPagedPublic,
  getCategoryItemsPagedPublic,
  getMenuItemPublicById,

  // restaurant-specific
  updateNutritionInfo,
  updateVariantOptions,   // CHANGED: replaces updatePortions, updateAddonOptions, updatePortionAddonOptions
  updateRestaurantMeta,
  getFilteredMenuItems,

  // master/global + clone controllers
  getAllMenuItemsGlobalPaged,
  cloneMenuItem,
  cloneMenuItemByAdmin,
  getMasterInventory,

  // Admin: low stock and expiring stock
  getLowStockItemsByAdmin,
  getExpiringStockItemsByAdmin,

  // variant resolve controller
  resolveVariantForProduct,

  getMenuItemsByBusinessType,
  getSubcategoriesByBusinessType,
} = require("../controllers/menuController");


const authMiddleware = require("../middleware/authMiddleware");
const restaurantMiddleware = require("../middleware/restaurantMiddleware");
const adminMiddleware = require("../middleware/adminMiddleware");

const router = express.Router();

/* ------------------------------------------------------------------
 * PUBLIC ROUTES (NO AUTH)
 * -----------------------------------------------------------------*/
router.get("/public/by-business-type", getMenuItemsByBusinessType);
router.get("/public/subcategories", getSubcategoriesByBusinessType);

router.get("/public/all-products", getAllProductsPublic);

router.get("/public/:id", getAllMenuItemsOfPublic);
router.get("/public/:id/paged", getMenuItemsPagedPublic);
router.get("/public/:id/categories-paged", getCategoriesPagedPublic);
router.get("/public/:id/category/:category/items", getCategoryItemsPagedPublic);

router.get("/public/:businessId/product/:id/resolve", resolveVariantForProduct);
router.get("/public/:businessId/product/:id", getMenuItemPublicById);
router.get("/public/:businessId/filter", getFilteredMenuItems);

/* ------------------------------------------------------------------
 * RESTAURANT AUTH ROUTES
 * -----------------------------------------------------------------*/

router.get("/stats", authMiddleware, restaurantMiddleware, getMenuStats);
router.get("/paginated", authMiddleware, restaurantMiddleware, getMenuItemsPaginated);


router.get("/instore",          authMiddleware, restaurantMiddleware, getAllMenuItemsInstore);
router.get("/master-inventory", authMiddleware, restaurantMiddleware, getMasterInventory);
router.get("/paged",            authMiddleware, restaurantMiddleware, getMenuItemsPaged);

router.post("/master-inventory/add", authMiddleware, restaurantMiddleware, addItemFromMasterInventory);

router.get("/:id/resolve", authMiddleware, restaurantMiddleware, resolveVariantForProduct);

router.get("/", authMiddleware, restaurantMiddleware, getAllMenuItems);
router.get("/:id", authMiddleware, restaurantMiddleware, getMenuItem);

router.post("/",      authMiddleware, restaurantMiddleware, createMenuItem);
router.post("/bulk",  authMiddleware, restaurantMiddleware, bulkCreateMenuItems);
router.delete("/bulk",authMiddleware, restaurantMiddleware, bulkDeleteMenuItems);

router.put("/:id",    authMiddleware, restaurantMiddleware, updateMenuItem);
router.delete("/:id", authMiddleware, restaurantMiddleware, deleteMenuItem);

router.put("/category/rename",   authMiddleware, restaurantMiddleware, renameCategory);
router.put("/subcategory/rename", authMiddleware, restaurantMiddleware, renameSubcategory);

router.put("/:id/nutrition",                            authMiddleware, restaurantMiddleware, updateNutritionInfo);
router.put("/:id/restaurant-meta",                      authMiddleware, restaurantMiddleware, updateRestaurantMeta);

// CHANGED: single route replaces the old 3 portion/addon routes
// Old removed:
//   PUT /:id/portions
//   PUT /:id/addon-options
//   PUT /:id/portions/:portionId/options
router.put("/:id/variants/:variantId/options",          authMiddleware, restaurantMiddleware, updateVariantOptions);

router.post("/clone/:id", authMiddleware, restaurantMiddleware, cloneMenuItem);

/* ------------------------------------------------------------------
 * ADMIN ROUTES
 * -----------------------------------------------------------------*/

router.get("/admin/stats", authMiddleware, adminMiddleware, getMenuStatsByAdmin);
router.get("/admin/paginated", authMiddleware, adminMiddleware, getMenuItemsPaginatedByAdmin);


router.get("/admin/global",  authMiddleware, adminMiddleware, getAllMenuItemsGlobalPaged);
router.get("/admin/all",     authMiddleware, adminMiddleware, getAllMenuItemsByAdmin);
router.get("/admin/instore", authMiddleware, adminMiddleware, getInstoreMenuByAdmin);
router.get("/admin/lowstock",authMiddleware, adminMiddleware, getLowStockItemsByAdmin);
router.get("/admin/expiry",  authMiddleware, adminMiddleware, getExpiringStockItemsByAdmin);

router.post("/admin/bulk",   authMiddleware, adminMiddleware, bulkCreateMenuItemsByAdmin);
router.delete("/admin/bulk", authMiddleware, adminMiddleware, bulkDeleteMenuItemsByAdmin);

router.post("/admin/clone/:id", authMiddleware, adminMiddleware, cloneMenuItemByAdmin);

router.post("/admin",       authMiddleware, adminMiddleware, createMenuItemByAdmin);
router.put("/admin/:id",    authMiddleware, adminMiddleware, updateMenuItemByAdmin);
router.delete("/admin/:id", authMiddleware, adminMiddleware, deleteMenuItemByAdmin);

module.exports = router;