// models/wishlistModel.js
const mongoose = require('mongoose');

const wishlistItemSchema = new mongoose.Schema({
  productId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Menu',
    required: true
  },
  addedAt: {
    type: Date,
    default: Date.now,
    index: true
  },
  // Priority level for user organization
  priority: {
    type: String,
    enum: ['low', 'medium', 'high'],
    default: 'medium'
  },
  // Personal notes for the item
  notes: {
    type: String,
    maxlength: 500,
    trim: true
  },
  // Track if user wants notifications for this item
  notifyOnPriceChange: {
    type: Boolean,
    default: false
  },
  notifyOnBackInStock: {
    type: Boolean,
    default: false
  },
  // Store original price when added for comparison
  priceWhenAdded: {
    type: Number,
    min: 0
  }
}, { _id: false });

const wishlistSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    unique: true,
    index: true
  },
  items: [wishlistItemSchema],
  // Wishlist metadata
  isPublic: {
    type: Boolean,
    default: false
  },
  shareToken: {
    type: String,
    unique: true,
    sparse: true
  },
  // Categorization for organization
  categories: [{
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 50
    },
    productIds: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Menu'
    }],
    color: {
      type: String,
      match: /^#([A-Fa-f0-9]{6}|[A-Fa-f0-9]{3})$/
    }
  }],
  // Analytics and insights
  analytics: {
    totalItemsAdded: {
      type: Number,
      default: 0
    },
    totalItemsRemoved: {
      type: Number,
      default: 0
    },
    totalItemsPurchased: {
      type: Number,
      default: 0
    },
    lastViewedAt: {
      type: Date
    },
    viewCount: {
      type: Number,
      default: 0
    }
  },
  // Soft delete support
  isActive: {
    type: Boolean,
    default: true,
    index: true
  },
  deletedAt: {
    type: Date
  }
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true }
});

// Compound indexes for optimal query performance
wishlistSchema.index({ userId: 1, 'items.productId': 1 });
wishlistSchema.index({ userId: 1, isActive: 1 });
wishlistSchema.index({ 'items.addedAt': -1 });
wishlistSchema.index({ 'items.priority': 1 });
wishlistSchema.index({ updatedAt: -1 });

// Virtual for total item count
wishlistSchema.virtual('itemCount').get(function () {
  return this.items ? this.items.length : 0;
});

// Virtual for high priority items count
wishlistSchema.virtual('highPriorityCount').get(function () {
  return this.items ? this.items.filter(item => item.priority === 'high').length : 0;
});

// Virtual to check if wishlist is empty
wishlistSchema.virtual('isEmpty').get(function () {
  return !this.items || this.items.length === 0;
});

// Middleware to remove duplicates before saving
wishlistSchema.pre('save', function(next) {
  if (this.items && this.items.length > 0) {
    const uniqueItems = [];
    const seen = new Set();

    for (const item of this.items) {
      const productIdStr = item.productId.toString();
      if (!seen.has(productIdStr)) {
        seen.add(productIdStr);
        uniqueItems.push(item);
      }
    }

    this.items = uniqueItems;
  }
  next();
});

// Middleware to update analytics before saving
wishlistSchema.pre('save', function (next) {
  if (this.isModified('items')) {
    // Initialize analytics if not exists
    if (!this.analytics) {
      this.analytics = {
        totalItemsAdded: 0,
        totalItemsRemoved: 0,
        totalItemsPurchased: 0,
        viewCount: 0
      };
    }
  }
  next();
});

// Instance Methods

// Add item to wishlist with enhanced features
wishlistSchema.methods.addItem = async function (productId, options = {}) {
  const productIdStr = productId.toString();
  const existingIndex = this.items.findIndex(
    item => item.productId.toString() === productIdStr
  );

  if (existingIndex === -1) {
    this.items.push({
      productId,
      priority: options.priority || 'medium',
      notes: options.notes || '',
      notifyOnPriceChange: options.notifyOnPriceChange || false,
      notifyOnBackInStock: options.notifyOnBackInStock || false,
      priceWhenAdded: options.priceWhenAdded || null,
      addedAt: new Date()
    });

    this.analytics.totalItemsAdded += 1;
    await this.save();
    return { added: true, item: this.items[this.items.length - 1] };
  }

  return { added: false, message: 'Item already in wishlist' };
};

// Remove item from wishlist
wishlistSchema.methods.removeItem = async function (productId) {
  const productIdStr = productId.toString();
  const initialLength = this.items.length;

  this.items = this.items.filter(
    item => item.productId.toString() !== productIdStr
  );

  if (this.items.length < initialLength) {
    this.analytics.totalItemsRemoved += 1;
    await this.save();
    return { removed: true };
  }

  return { removed: false, message: 'Item not found in wishlist' };
};

// Update item properties
wishlistSchema.methods.updateItem = async function (productId, updates) {
  const productIdStr = productId.toString();
  const item = this.items.find(
    item => item.productId.toString() === productIdStr
  );

  if (!item) {
    return { updated: false, message: 'Item not found in wishlist' };
  }

  // Only update allowed fields
  const allowedUpdates = ['priority', 'notes', 'notifyOnPriceChange', 'notifyOnBackInStock'];
  allowedUpdates.forEach(field => {
    if (updates[field] !== undefined) {
      item[field] = updates[field];
    }
  });

  await this.save();
  return { updated: true, item };
};

// Check if product is in wishlist
wishlistSchema.methods.hasProduct = function (productId) {
  const productIdStr = productId.toString();
  return this.items.some(item => item.productId.toString() === productIdStr);
};

// Clear all items
wishlistSchema.methods.clearAll = async function () {
  const count = this.items.length;
  this.items = [];
  this.analytics.totalItemsRemoved += count;
  await this.save();
  return { cleared: true, count };
};

// Mark item as purchased
wishlistSchema.methods.markAsPurchased = async function (productId) {
  const removed = await this.removeItem(productId);
  if (removed.removed) {
    this.analytics.totalItemsPurchased += 1;
    await this.save();
    return { purchased: true };
  }
  return { purchased: false, message: 'Item not found' };
};

// Update view analytics
wishlistSchema.methods.recordView = async function () {
  this.analytics.lastViewedAt = new Date();
  this.analytics.viewCount += 1;
  await this.save();
};

// Generate share token
wishlistSchema.methods.generateShareToken = async function () {
  if (!this.shareToken) {
    const crypto = require('crypto');
    this.shareToken = crypto.randomBytes(16).toString('hex');
    this.isPublic = true;
    await this.save();
  }
  return this.shareToken;
};

// Revoke share access
wishlistSchema.methods.revokeShare = async function () {
  this.shareToken = undefined;
  this.isPublic = false;
  await this.save();
};

// Soft delete
wishlistSchema.methods.softDelete = async function () {
  this.isActive = false;
  this.deletedAt = new Date();
  await this.save();
};

// Restore from soft delete
wishlistSchema.methods.restore = async function () {
  this.isActive = true;
  this.deletedAt = undefined;
  await this.save();
};

// Static Methods

// Find active wishlist by userId
wishlistSchema.statics.findActiveByUserId = function (userId) {
  return this.findOne({ userId, isActive: true });
};

// Find or create wishlist
wishlistSchema.statics.findOrCreate = async function (userId) {
  let wishlist = await this.findActiveByUserId(userId);

  if (!wishlist) {
    wishlist = await this.create({
      userId,
      items: [],
      analytics: {
        totalItemsAdded: 0,
        totalItemsRemoved: 0,
        totalItemsPurchased: 0,
        viewCount: 0
      }
    });
  }

  return wishlist;
};

// Get popular products across all wishlists
wishlistSchema.statics.getPopularProducts = async function (limit = 10) {
  return this.aggregate([
    { $match: { isActive: true } },
    { $unwind: '$items' },
    {
      $group: {
        _id: '$items.productId',
        count: { $sum: 1 },
        avgPriority: {
          $avg: {
            $switch: {
              branches: [
                { case: { $eq: ['$items.priority', 'low'] }, then: 1 },
                { case: { $eq: ['$items.priority', 'medium'] }, then: 2 },
                { case: { $eq: ['$items.priority', 'high'] }, then: 3 }
              ],
              default: 2
            }
          }
        }
      }
    },
    { $sort: { count: -1 } },
    { $limit: limit }
  ]);
};

// Cleanup old deleted wishlists (for maintenance tasks)
wishlistSchema.statics.cleanupDeleted = async function (daysOld = 30) {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - daysOld);

  return this.deleteMany({
    isActive: false,
    deletedAt: { $lt: cutoffDate }
  });
};

module.exports = mongoose.model('Wishlist', wishlistSchema);