// ============================================================
// routes/promoCodeRoutes.js
// ============================================================
const express = require("express");
const router  = express.Router();
const ctrl    = require("../controllers/PromocodeController");
const { protect, isBusinessOwner } = require("../middleware/auth");

// ── Customer-facing (authenticated users) ──────────────────
router.get("/active",     protect, ctrl.getActiveForUser);
router.post("/validate",  protect, ctrl.validatePromoCode);
router.post("/apply",     protect, ctrl.applyPromoCode);

// ── Admin / business-owner management ──────────────────────
router.use(protect, isBusinessOwner);

router.route("/")
  .get(ctrl.listPromoCodes)
  .post(ctrl.createPromoCode);

router.route("/:id")
  .get(ctrl.getPromoCode)
  .put(ctrl.updatePromoCode)
  .delete(ctrl.deletePromoCode);

module.exports = router;