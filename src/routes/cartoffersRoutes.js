const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/cartoffersController");
const multer = require('multer');
const authMiddleware = require('../middleware/authMiddleware');
const adminMiddleware = require('../middleware/adminMiddleware');

// Configure multer for image uploads (memory storage for S3)
const upload = multer({ 
  storage: multer.memoryStorage(), 
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'image/bmp', 'image/tiff'];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only images are allowed.'), false);
    }
  }
});

// Accept multipart for optional banner image when creating offers
router.post("/", upload.single('bannerImage'), ctrl.createOffer);

// Regular GET for listing offers
router.get("/", ctrl.listOffers);

// Get active banners for display (public endpoint)
router.get("/banners", ctrl.getActiveBanners);


router.get("/:id", async (req, res) => {
  try {
    const CartOffer = require("../models/cartoffersModel");
    const doc = await CartOffer.findById(req.params.id);
    if (!doc) return res.status(404).json({ success: false, message: "Offer not found" });
    res.json({ success: true, data: doc });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});


// Update an offer (with optional banner image)
router.put("/:id", upload.single('bannerImage'), ctrl.updateOffer);

// Toggle active on/off
router.patch("/:id/toggle", ctrl.toggleOffer);

// Delete an offer
router.delete("/:id", ctrl.deleteOffer);

// Evaluate offers for a cart
router.post("/evaluate", ctrl.evaluateOffers);

// Admin routes
router.get("/admin", authMiddleware, adminMiddleware, ctrl.listOffersByAdmin);
router.post("/admin", authMiddleware, adminMiddleware, upload.single('bannerImage'), ctrl.createOfferByAdmin);

module.exports = router;
