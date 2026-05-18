const mongoose = require('mongoose');

const deviceSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  deviceToken: {
    type: String,
    required: true,
    unique: true
  },
  deviceName: {
    type: String,
    default: 'Generic Device'
  },
  userAgent: {
    type: String
  },
  ipAddress: {
    type: String
  },
  lastLogin: {
    type: Date,
    default: Date.now
  },
  isTrusted: {
    type: Boolean,
    default: true
  }
}, { timestamps: true });

// Index for quick lookups
deviceSchema.index({ userId: 1, userAgent: 1 });

const Device = mongoose.models.Device || mongoose.model('Device', deviceSchema);

module.exports = Device;
