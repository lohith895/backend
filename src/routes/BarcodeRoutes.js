const express = require("express");
const router = express.Router();
const barcodeController = require("../controllers/BarcodeController");
const authMiddleware = require("../middleware/authMiddleware");
const restaurantMiddleware = require("../middleware/restaurantMiddleware");

// Scan barcode → Get product
router.get(
  "/:code",
  authMiddleware,
  restaurantMiddleware,
  barcodeController.getBarcode
);

// Add product with barcode
router.post(
  "/",
  authMiddleware,
  restaurantMiddleware,
  barcodeController.addBarcodeProduct
);

// Update product
router.put(
  "/:id",
  authMiddleware,
  restaurantMiddleware,
  barcodeController.updateBarcodeProduct
);

// Delete product
router.delete(
  "/:id",
  authMiddleware,
  restaurantMiddleware,
  barcodeController.deleteBarcodeProduct
);

// Place in-store barcode order
router.post(
  "/create-order",
  authMiddleware,
  restaurantMiddleware,
  barcodeController.placeBarcodeOrder
);

module.exports = router;
