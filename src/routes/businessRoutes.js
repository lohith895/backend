const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const authMiddleware = require('../middleware/authMiddleware');
const businessMiddleware = require('../middleware/restaurantMiddleware');
const adminMiddleware = require('../middleware/adminMiddleware');
const {
    createBusiness,
    updateBusinessStep,
    getMyBusinesses,
    getBusinessProfile,
    updateBusinessProfile,
    getAllPublicBusinesses,
    getPublicBusinessById,
    getAllBusinessesForAdmin,
    getBusinessProfileByOwnerId,
    updateBusinessProfileByOwnerId,
    checkSubdomainAvailability
} = require('../controllers/businessController');

// Configure multer for file uploads
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        cb(null, 'uploads/');
    },
    filename: function (req, file, cb) {
        cb(null, Date.now() + path.extname(file.originalname));
    }
});

const upload = multer({
    storage: storage,
    limits: {
        fieldSize: 20 * 1024 * 1024, // 20MB limit for field size
        fileSize: 15 * 1024 * 1024,   // 15MB limit for file size
        fields: 10                    // max number of fields
    }
});


// Create new business (Step 1)
router.post('/', authMiddleware, upload.single('profile'), createBusiness);

// Update business step
router.put('/:id/step/:step', authMiddleware, upload.fields([
    { name: 'profile', maxCount: 1 },
    { name: 'panCard', maxCount: 1 },
    { name: 'gst', maxCount: 1 },
    { name: 'fssai', maxCount: 1 }
]), updateBusinessStep);

// Get all businesses for the current user
router.get('/', authMiddleware, getMyBusinesses);

// Get business profile
router.get('/profile', authMiddleware, businessMiddleware, getBusinessProfile);

// Update business profile
router.patch('/profile', authMiddleware, businessMiddleware, upload.fields([
    { name: 'profile', maxCount: 1 },
    { name: 'panCard', maxCount: 1 },
    { name: 'gst', maxCount: 1 },
    { name: 'fssai', maxCount: 1 }
]), updateBusinessProfile);


// Get all businesses (public route - no auth required)
router.get('/public/all', getAllPublicBusinesses);

// Get a specific business's public details
router.get('/public/:id', getPublicBusinessById);

// Admin routes
router.get('/admin/all', authMiddleware, adminMiddleware, getAllBusinessesForAdmin);

// Admin: Get business profile by ownerId
router.get('/admin/profile-by-owner', authMiddleware, adminMiddleware, getBusinessProfileByOwnerId);

// Admin: Update business profile by ownerId
router.patch('/admin/profile-by-owner', authMiddleware, adminMiddleware, updateBusinessProfileByOwnerId);

// Check subdomain availability (public route - no auth required)
router.get('/check-subdomain', checkSubdomainAvailability);

module.exports = router; 