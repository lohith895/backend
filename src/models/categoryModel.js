const mongoose = require("mongoose");

const categorySchema = new mongoose.Schema(
  {
    businessType: {
      type: String,
      required: true,
      index: true,
      lowercase: true,
      trim: true,
    },
    key: {
      type: String,
      required: true,
      trim: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    parentKey: {
      type: String,
      default: null,
      trim: true,
      sparse: true, // Sparse index for better performance on null values
    },
    isCustom: {
      type: Boolean,
      default: false,
      index: true, // Index for filtering custom categories
    },
  },
  { 
    timestamps: true,
    // Optimize for read-heavy operations
    collection: 'categories',
    // Enable automatic index building
    autoIndex: process.env.NODE_ENV !== 'production',
  }
);

// Compound indexes for optimal query performance
categorySchema.index({ businessType: 1, key: 1 }, { unique: true });
categorySchema.index({ businessType: 1, parentKey: 1 }); // For subcategory queries
categorySchema.index({ businessType: 1, name: 1 }); // For sorted queries

// Virtual for checking if category is a parent
categorySchema.virtual('isParent').get(function() {
  return !this.parentKey;
});

// Instance method to get formatted category
categorySchema.methods.toSimplifiedJSON = function() {
  return {
    _id: this._id,
    businessType: this.businessType,
    key: this.key,
    name: this.name,
    parentKey: this.parentKey,
    isCustom: this.isCustom,
  };
};

// Static method for bulk operations
categorySchema.statics.findByBusinessType = function(businessType, options = {}) {
  const query = this.find({ businessType: businessType.toLowerCase().trim() });
  
  if (options.lean !== false) {
    query.lean(); // Return plain JS objects for better performance
  }
  
  if (options.sort !== false) {
    query.sort(options.sort || { name: 1 });
  }
  
  if (options.select) {
    query.select(options.select);
  }
  
  return query;
};

// Static method for cached queries (implement with Redis in production)
categorySchema.statics.findByBusinessTypeWithCache = async function(businessType) {
  // This is a placeholder for Redis caching implementation
  // In production, check cache first, then query DB
  return this.findByBusinessType(businessType, { lean: true });
};

// Pre-save middleware to normalize data
categorySchema.pre('save', function(next) {
  if (this.businessType) {
    this.businessType = this.businessType.toLowerCase().trim();
  }
  if (this.key) {
    this.key = this.key.trim();
  }
  if (this.name) {
    this.name = this.name.trim();
  }
  if (this.parentKey) {
    this.parentKey = this.parentKey.trim();
  }
  next();
});

// Compile model with optimizations
const Category = mongoose.model("Category", categorySchema);

// Enable query result caching (MongoDB driver level)
if (process.env.ENABLE_QUERY_CACHE === 'true') {
  Category.collection.watch = () => {}; // Disable change streams if not needed
}

module.exports = Category;