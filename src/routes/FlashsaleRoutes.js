// ============================================================
// routes/flashSaleRoutes.js
// ============================================================
const express  = require("express");
const router   = express.Router();
const ctrl     = require("../controllers/FlashsaleController");
const { protect, isBusinessOwner } = require("../middleware/auth");

// Public (customer-facing)
router.get("/active",          ctrl.getActiveSales);

// Business-owner routes (authenticated)
router.use(protect, isBusinessOwner);

router.route("/")
  .get(ctrl.listFlashSales)
  .post(ctrl.createFlashSale);

router.route("/:id")
  .get(ctrl.getFlashSale)
  .put(ctrl.updateFlashSale)
  .delete(ctrl.deleteFlashSale);

router.patch("/:id/publish", ctrl.togglePublish);

router.route("/:id/products")
  .post(ctrl.addProduct);

router.delete("/:id/products/:menuItemId", ctrl.removeProduct);

module.exports = router;