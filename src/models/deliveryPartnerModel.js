const mongoose = require('mongoose');

const deliveryPartnerSchema = new mongoose.Schema({
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  name:          { type: String, required: true },
  gender:        { type: String, required: true },
  vehicleNumber: { type: String },
  vehicleType:   { type: String },
  mobileNumber:  { type: String, required: true },
  photo:         { type: String },

  aadhaar: {
    front: { type: String },
    back:  { type: String },
  },

  presentAddress: {
    streetAddress: { type: String },
    pinCode:       { type: String },
    city:          { type: String },
    district:      { type: String },
    state:         { type: String, default: 'Andhra Pradesh' },
    country:       { type: String, default: 'India' },
  },

  serviceLocation: { type: String, default: 'vijayawada' },
  termsAccepted:   { type: Boolean, default: false },
  online:          { type: Boolean, default: false },
  status: {
    type: String,
    enum: ['inactive', 'active', 'review', 'pending'],
    default: 'pending'
  },
  step: { type: Number, default: 1 },

  // ── Active order reference (set when partner accepts an order) ──────────────
  currentOrderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Order',
    default: null
  },

  // ── Live GPS location (updated by delivery partner app via POST /api/location/update) ──
  currentLocation: {
    type:        { type: String, enum: ['Point'], default: 'Point' },
    coordinates: { type: [Number], default: undefined }, // [longitude, latitude]
    heading:     { type: Number, default: 0 },   // degrees 0-360
    speed:       { type: Number, default: 0 },   // km/h
    accuracy:    { type: Number, default: 0 },   // meters
    updatedAt:   { type: Date,   default: null },
  },

  // ── GPS breadcrumb trail (last 100 points kept) ───────────────────────────
  locationHistory: [{
    coordinates: { type: [Number] }, // [longitude, latitude]
    timestamp:   { type: Date, default: Date.now },
    _id: false,
  }],

}, { timestamps: true });

// 2dsphere index for geo queries (find nearby partners, etc.)
deliveryPartnerSchema.index({ currentLocation: '2dsphere' });
deliveryPartnerSchema.index({ status: 1, online: 1 });

module.exports = mongoose.model('DeliveryPartner', deliveryPartnerSchema);