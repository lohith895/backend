// routes/wishlistRoutes.js
const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Wishlist = require('../models/wishlistModel');
const Menu = require('../models/menuModel');
const authMiddleware = require('../middleware/authMiddleware');

// Helper function to get userId from decoded token
const getUserId = (user) => {
  // Check various possible property names for user ID
  return user.userId || user.id || user._id;
};

/* ===========================
   GET USER'S WISHLIST
   =========================== */
router.get('/', authMiddleware, async (req, res) => {
  try {
    const userId = getUserId(req.user);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User ID not found in token'
      });
    }

    console.log('Fetching wishlist for user:', userId);

    let wishlist = await Wishlist.findOne({ userId }).populate({
      path: 'items.productId',
      populate: {
        path: 'businessId',
        select: 'name type'
      }
    });

    if (!wishlist) {
      return res.status(200).json({
        success: true,
        data: {
          items: [],
          count: 0
        }
      });
    }

    // Filter out items where product no longer exists
    const validItems = wishlist.items.filter(item => item.productId);

    // Transform to frontend format
    const transformedItems = validItems.map(item => {
      const product = item.productId;
      return {
        _id: product._id,
        name: product.name,
        description: product.description,
        category: product.category,
        subcategory: product.subcategory,
        image: product.photos?.[0] || '',
        photos: product.photos || [],
        salePrice: product.salePrice,
        totalPrice: product.totalPrice,
        discountPercentage: product.discountPercentage || 0,
        discountType: product.discountType || 'none',
        discountValue: product.discountValue || 0,
        discountAmountSaved: product.discountAmountSaved || 0,
        unit: product.unit || 'piece',
        unitValue: product.unitValue || 1,
        inStock: product.inStock !== false,
        quantity: product.quantity || 0,
        rating: product.rating || 0,
        reviews: product.reviews || 0,
        businessId: product.businessId?._id,
        businessName: product.businessId?.name || '',
        businessType: product.businessId?.type || '',
        addedAt: item.addedAt
      };
    });

    res.status(200).json({
      success: true,
      data: {
        items: transformedItems,
        count: transformedItems.length
      }
    });
  } catch (error) {
    console.error('Get wishlist error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch wishlist',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

/* ===========================
   ADD ITEM TO WISHLIST
   =========================== */
router.post('/add', authMiddleware, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const { productId } = req.body;

    console.log('Add to wishlist - User:', userId, 'Product:', productId);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User ID not found in token'
      });
    }

    if (!productId) {
      return res.status(400).json({
        success: false,
        message: 'Product ID is required'
      });
    }

    // Validate productId format
    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid product ID format'
      });
    }

    // Check if product exists
    const product = await Menu.findById(productId);
    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }

    // Find or create wishlist for this user
    let wishlist = await Wishlist.findOne({ userId });

    if (!wishlist) {
      // Create new wishlist for user
      wishlist = new Wishlist({
        userId: new mongoose.Types.ObjectId(userId),
        items: []
      });
      console.log('Created new wishlist for user:', userId);
    }

    // Check if product already in wishlist
    const existingItem = wishlist.items.find(
      item => item.productId && item.productId.toString() === productId.toString()
    );

    if (existingItem) {
      return res.status(400).json({
        success: false,
        message: 'Item already in wishlist'
      });
    }

    // Add product to wishlist
    wishlist.items.unshift({
      productId: new mongoose.Types.ObjectId(productId),
      addedAt: new Date()
    });

    await wishlist.save();

    console.log('Successfully added to wishlist. Total items:', wishlist.items.length);

    res.status(200).json({
      success: true,
      message: 'Added to wishlist',
      data: {
        count: wishlist.items.length,
        productId: productId
      }
    });
  } catch (error) {
    console.error('Add to wishlist error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to add to wishlist',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

/* ===========================
   REMOVE ITEM FROM WISHLIST
   =========================== */
router.delete('/remove/:productId', authMiddleware, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const { productId } = req.params;

    console.log('Remove from wishlist - User:', userId, 'Product:', productId);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User ID not found in token'
      });
    }

    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid product ID format'
      });
    }

    const wishlist = await Wishlist.findOne({ userId });

    if (!wishlist) {
      return res.status(404).json({
        success: false,
        message: 'Wishlist not found'
      });
    }

    const initialLength = wishlist.items.length;
    wishlist.items = wishlist.items.filter(
      item => item.productId && item.productId.toString() !== productId.toString()
    );

    if (wishlist.items.length === initialLength) {
      return res.status(404).json({
        success: false,
        message: 'Item not found in wishlist'
      });
    }

    await wishlist.save();

    console.log('Successfully removed from wishlist. Remaining items:', wishlist.items.length);

    res.status(200).json({
      success: true,
      message: 'Removed from wishlist',
      data: {
        count: wishlist.items.length
      }
    });
  } catch (error) {
    console.error('Remove from wishlist error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to remove from wishlist',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

/* ===========================
   CLEAR ENTIRE WISHLIST
   =========================== */
router.delete('/clear', authMiddleware, async (req, res) => {
  try {
    const userId = getUserId(req.user);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User ID not found in token'
      });
    }

    await Wishlist.findOneAndUpdate(
      { userId },
      { items: [], updatedAt: new Date() },
      { upsert: true, new: true }
    );

    console.log('Wishlist cleared for user:', userId);

    res.status(200).json({
      success: true,
      message: 'Wishlist cleared',
      data: {
        count: 0
      }
    });
  } catch (error) {
    console.error('Clear wishlist error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to clear wishlist',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

/* ===========================
   CHECK IF ITEM IN WISHLIST
   =========================== */
router.get('/check/:productId', authMiddleware, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const { productId } = req.params;

    if (!userId) {
      return res.status(200).json({
        success: true,
        data: {
          isInWishlist: false
        }
      });
    }

    if (!mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(200).json({
        success: true,
        data: {
          isInWishlist: false
        }
      });
    }

    const wishlist = await Wishlist.findOne({ userId });

    const isInWishlist = wishlist 
      ? wishlist.items.some(item => item.productId && item.productId.toString() === productId.toString())
      : false;

    res.status(200).json({
      success: true,
      data: {
        isInWishlist
      }
    });
  } catch (error) {
    console.error('Check wishlist error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to check wishlist'
    });
  }
});

/* ===========================
   GET WISHLIST COUNT
   =========================== */
router.get('/count', authMiddleware, async (req, res) => {
  try {
    const userId = getUserId(req.user);

    if (!userId) {
      return res.status(200).json({
        success: true,
        data: {
          count: 0
        }
      });
    }

    const wishlist = await Wishlist.findOne({ userId });

    res.status(200).json({
      success: true,
      data: {
        count: wishlist ? wishlist.items.length : 0
      }
    });
  } catch (error) {
    console.error('Get wishlist count error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to get wishlist count'
    });
  }
});

/* ===========================
   TOGGLE WISHLIST (ADD/REMOVE)
   =========================== */
router.post('/toggle', authMiddleware, async (req, res) => {
  try {
    const userId = getUserId(req.user);
    const { productId } = req.body;

    console.log('Toggle wishlist - User:', userId, 'Product:', productId);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User ID not found in token'
      });
    }

    if (!productId || !mongoose.Types.ObjectId.isValid(productId)) {
      return res.status(400).json({
        success: false,
        message: 'Valid product ID is required'
      });
    }

    // Check if product exists
    const product = await Menu.findById(productId);
    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }

    let wishlist = await Wishlist.findOne({ userId });

    if (!wishlist) {
      wishlist = new Wishlist({
        userId: new mongoose.Types.ObjectId(userId),
        items: []
      });
    }

    const existingIndex = wishlist.items.findIndex(
      item => item.productId && item.productId.toString() === productId.toString()
    );

    let action;
    if (existingIndex > -1) {
      // Remove from wishlist
      wishlist.items.splice(existingIndex, 1);
      action = 'removed';
    } else {
      // Add to wishlist
      wishlist.items.unshift({
        productId: new mongoose.Types.ObjectId(productId),
        addedAt: new Date()
      });
      action = 'added';
    }

    await wishlist.save();

    console.log('Toggle result:', action, 'Total items:', wishlist.items.length);

    res.status(200).json({
      success: true,
      message: action === 'added' ? 'Added to wishlist' : 'Removed from wishlist',
      data: {
        action,
        count: wishlist.items.length,
        isInWishlist: action === 'added'
      }
    });
  } catch (error) {
    console.error('Toggle wishlist error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to toggle wishlist',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

module.exports = router;