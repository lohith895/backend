const express = require("express");
const router = express.Router();

// ✅ DEBUG: Check controller imports
const controller = require("../controllers/returnController");
console.log("=== CONTROLLER EXPORTS ===");
console.log("createReturnRequest:", typeof controller.createReturnRequest);
console.log("getReturnByOrder:", typeof controller.getReturnByOrder);
console.log("getMyReturns:", typeof controller.getMyReturns);
console.log("getReturnById:", typeof controller.getReturnById);
console.log("getBusinessReturns:", typeof controller.getBusinessReturns);
console.log("getBusinessReturnStats:", typeof controller.getBusinessReturnStats);
console.log("updateReturnStatus:", typeof controller.updateReturnStatus);
console.log("=========================");

// ✅ FIX LINE 17: Remove ".protect" - it's a default export
const protect = require("../middleware/authMiddleware");
console.log("protect:", typeof protect);  // ✅ FIX LINE 18: Change this too

const restaurantMiddleware = require("../middleware/restaurantMiddleware");
console.log("restaurantMiddleware:", typeof restaurantMiddleware);

// Now destructure
const {
  createReturnRequest,
  getReturnByOrder,
  getMyReturns,
  getReturnById,
  getBusinessReturns,
  getBusinessReturnStats,
  updateReturnStatus,
  getPosOrderForReturn,
  createInstoreReturn,
} = controller;

// ✅ DELETE THIS LINE - no longer needed
// const { protect } = authMiddleware;

// Business routes
router.get("/business/stats", protect, restaurantMiddleware, getBusinessReturnStats);
router.get("/business", protect, restaurantMiddleware, getBusinessReturns);
router.patch("/:id/status", protect, restaurantMiddleware, updateReturnStatus);

// POS paths
router.get("/pos/order/:orderId", protect, restaurantMiddleware, getPosOrderForReturn);
router.post("/pos", protect, restaurantMiddleware, createInstoreReturn);

// Customer routes
router.post("/", protect, createReturnRequest);
router.get("/", protect, getMyReturns);
router.get("/order/:orderId", protect, getReturnByOrder);
router.get("/:id", protect, getReturnById);

module.exports = router;