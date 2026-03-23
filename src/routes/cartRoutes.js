const express = require("express");
const router = express.Router();

const {
  addToCart,
  getCartItems,
  updateCartQuantity,
  deleteCartItem,
  clearCart,
} = require("../controllers/cartController");

const authMiddleware = require("../middleware/authMiddleware");

router.post("/", authMiddleware, addToCart);
router.get("/", authMiddleware, getCartItems);
router.delete("/", authMiddleware, clearCart);

/**
 * ✅ NEW (variant-safe)
 * Update/remove a specific cart LINE using cartItemId (subdocument _id)
 */
router.patch("/item/:cartItemId", authMiddleware, updateCartQuantity);
router.delete("/item/:cartItemId", authMiddleware, deleteCartItem);

/**
 * ⚠️ OLD routes (NOT variant-safe)
 * Keep temporarily if you want backward compatibility.
 * Remove after updating frontend everywhere to use /item/:cartItemId.
 */
router.patch("/:itemId", authMiddleware, updateCartQuantity);
router.delete("/:itemId", authMiddleware, deleteCartItem);

module.exports = router;
