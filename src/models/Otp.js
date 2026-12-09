const mongoose = require('mongoose');

const OtpSchema = new mongoose.Schema({
  identifier: {
    type: String,
    required: true,
    trim: true,
    lowercase: true
  },
  otp: {
    type: String,
    required: true,
    trim: true
  },
  type: {
    type: String,
    enum: ['phone', 'email', 'password_reset', 'password_change_link'],
    required: true
  },
  role: {
    type: String,
    enum: ['User', 'Supplier', 'Receiver', 'Admin'],
    default: 'Receiver'
  },
  purpose: {
    type: String,
    default: 'auth',
    trim: true
  },
  attempts: {
    type: Number,
    default: 0
  },

  createdAt: {
    type: Date,
    default: Date.now,
    expires: 180 // Automatically removed from MongoDB after 3 minutes (180 seconds)
  }
});

// Index for fast lookup by identifier + type + role
OtpSchema.index({ identifier: 1, type: 1, role: 1 });

module.exports = mongoose.model('Otp', OtpSchema);
