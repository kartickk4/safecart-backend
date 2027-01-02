'use strict';

const mongoose = require('mongoose');

const StoreConnectionSchema = new mongoose.Schema(
  {
    sellerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    platform: {
      type: String,
      enum: ['shopify', 'woocommerce'],
      required: true
    },
    storeDomain: {
      type: String,
      required: true,
      trim: true,
      lowercase: true
    },
    storeName: {
      type: String,
      default: '',
      trim: true
    },
    // Encrypted at rest with AES-256-GCM (never returned to API clients)
    accessTokenEncrypted: {
      type: String,
      default: '',
      select: false
    },
    consumerKeyEncrypted: {
      type: String,
      default: '',
      select: false
    },
    consumerSecretEncrypted: {
      type: String,
      default: '',
      select: false
    },
    scopes: {
      type: String,
      default: ''
    },
    apiVersion: {
      type: String,
      default: ''
    },
    status: {
      type: String,
      enum: ['active', 'disconnected'],
      default: 'active'
    },
    lastSyncedAt: {
      type: Date,
      default: null
    },
    lastSyncError: {
      type: String,
      default: ''
    },
    lastSyncedCount: {
      type: Number,
      default: 0
    },
    totalOrdersImported: {
      type: Number,
      default: 0
    }
  },
  { timestamps: true }
);

StoreConnectionSchema.index({ sellerId: 1, platform: 1, storeDomain: 1 }, { unique: true });

module.exports = mongoose.model('StoreConnection', StoreConnectionSchema);
