const mongoose = require('mongoose');

const customerAddressSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  fullName: {
    type: String,
    required: true
  },
  street: {
    type: String,
    required: true
  },
  city: {
    type: String,
    required: true
  },
  state: {
    type: String,
    required: true
  },
  pincode: {
    type: String,
    required: true
  },
  country: {
    type: String,
    required: true
  },
  phone: {
    type: String,
    required: true
  },

  // GeoJSON point for spatial queries and navigation
  location: {
    type: {
      type: String,
      enum: ['Point'],
      default: 'Point'
    },
    coordinates: {
      type: [Number],   // [lng, lat]
      default: [0, 0],
      required: true
    }
  },

  isDefault: {
    type: Boolean,
    default: false
  },

  // Address label (e.g., Home, Office, Other)
  label: {
    type: String,
    enum: ['HOME', 'OFFICE', 'OTHER'],
    default: 'HOME'
  }

}, {
  timestamps: true
});

// 2dsphere index for geo queries
customerAddressSchema.index({ location: '2dsphere' });

module.exports = mongoose.model('CustomerAddress', customerAddressSchema);