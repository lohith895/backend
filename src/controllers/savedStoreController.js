const SavedStore = require('../models/savedStoreModel');
const Business = require('../models/businessModel');

// Get all saved stores for a user
const getSavedStores = async (req, res) => {
    try {
        const userId = req.user.userId || req.user.id || req.user._id;
        
        let savedStore = await SavedStore.findOne({ userId }).populate('stores');
        
        if (!savedStore) {
            return res.status(200).json({
                success: true,
                data: []
            });
        }

        res.status(200).json({
            success: true,
            data: savedStore.stores
        });
    } catch (error) {
        console.error('Error fetching saved stores:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to fetch saved stores'
        });
    }
};

// Toggle saved store (add if not exists, remove if exists)
const toggleSavedStore = async (req, res) => {
    try {
        const userId = req.user.userId || req.user.id || req.user._id;
        const { businessId } = req.body;

        if (!businessId) {
            return res.status(400).json({
                success: false,
                message: 'Business ID is required'
            });
        }

        let savedStore = await SavedStore.findOne({ userId });

        if (!savedStore) {
            savedStore = new SavedStore({
                userId,
                stores: [businessId]
            });
            await savedStore.save();
            return res.status(200).json({
                success: true,
                message: 'Store saved successfully',
                isSaved: true
            });
        }

        const storeIndex = savedStore.stores.indexOf(businessId);

        if (storeIndex > -1) {
            // Remove store
            savedStore.stores.splice(storeIndex, 1);
            await savedStore.save();
            return res.status(200).json({
                success: true,
                message: 'Store removed from saved stores',
                isSaved: false
            });
        } else {
            // Add store
            savedStore.stores.push(businessId);
            await savedStore.save();
            return res.status(200).json({
                success: true,
                message: 'Store saved successfully',
                isSaved: true
            });
        }
    } catch (error) {
        console.error('Error toggling saved store:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to toggle saved store'
        });
    }
};

// Check if a store is saved
const checkIsSaved = async (req, res) => {
    try {
        const userId = req.user.userId || req.user.id || req.user._id;
        const { businessId } = req.params;

        const savedStore = await SavedStore.findOne({ 
            userId, 
            stores: businessId 
        });

        res.status(200).json({
            success: true,
            isSaved: !!savedStore
        });
    } catch (error) {
        console.error('Error checking saved status:', error);
        res.status(500).json({
            success: false,
            message: 'Failed to check saved status'
        });
    }
};

module.exports = {
    getSavedStores,
    toggleSavedStore,
    checkIsSaved
};
