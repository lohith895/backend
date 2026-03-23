const mongoose = require('mongoose');

const customerRequestSchema = new mongoose.Schema({
  orderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Order',
    required: false
  },
  senderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  receiverId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  text: {
    type: String,
    required: false,
    trim: true,
    maxlength: 1000,
    default: "null"
  },
  images: [{
    type: String,
    validate: {
      validator: function (v) {
        // Accept both S3 URLs and local upload paths
        return /^(https:\/\/.*\.s3\..*\.amazonaws\.com\/.*|\/uploads\/customer-requests\/.+)/.test(v);
      },
      message: 'Invalid image URL format'
    }
  }],
  status: {
    type: String,
    required: true,
    enum: ["sent", "delivered", "seen"],
    default: "sent"
  },


}, {
  timestamps: true  
});

// Index for better query performance
customerRequestSchema.index({ senderId: 1, createdAt: -1 });
customerRequestSchema.index({ receiverId: 1, createdAt: -1 });
customerRequestSchema.index({ status: 1 });

// Virtual for formatted creation date
customerRequestSchema.virtual('formattedCreatedAt').get(function () {
  return this.createdAt.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
});

// Ensure virtual fields are serialized
customerRequestSchema.set('toJSON', { virtuals: true });

module.exports = mongoose.model('CustomerRequest', customerRequestSchema);
