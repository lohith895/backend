const express = require('express');
const router = express.Router();
const authMiddleware = require('../middleware/authMiddleware');
const {
    getSavedStores,
    toggleSavedStore,
    checkIsSaved
} = require('../controllers/savedStoreController');

router.get('/', authMiddleware, getSavedStores);
router.post('/toggle', authMiddleware, toggleSavedStore);
router.get('/check/:businessId', authMiddleware, checkIsSaved);

module.exports = router;
