'use strict';

const mongoose = require('mongoose');

const ExternalOrderSchema = new mongoose.Schema(
  {
    sellerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true
    },
    storeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'StoreConnection',
      required: true,
      index: true
    },
    platform: {
      type: String,
      enum: ['shopify', 'woocommerce'],
      required: true
    },
    externalOrderId: {
      type: String,
      required: true,
      trim: true
    },
    orderNumber: {
      type: String,
      default: '',
      trim: true
    },
    orderDate: {
      type: Date,
      required: true,
      index: true
    },
    customerName: {
      type: String,
      default: '',
      trim: true
    },
    customerPhone: {
      type: String,
      default: '',
      trim: true
    },
    customerEmail: {
      type: String,
      default: '',
      trim: true
    },
    shippingAddress: {
      type: String,
      default: '',
      trim: true
    },
    city: {
      type: String,
      default: '',
      trim: true
    },
    state: {
      type: String,
      default: '',
      trim: true
    },
    pincode: {
      type: String,
      default: '',
      trim: true
    },
    itemsSummary: {
      type: String,
      default: '',
      trim: true
    },
    weightKg: {
      type: Number,
      default: 0.5
    },
    totalAmount: {
      type: Number,
      default: 0
    },
    currency: {
      type: String,
      default: 'INR'
    },
    paymentMode: {
      type: String,
      enum: ['cod', 'prepaid'],
      default: 'prepaid'
    },
    financialStatus: {
      type: String,
      default: ''
    },
    fulfillmentStatus: {
      type: String,
      default: 'unfulfilled'
    },
    importedShipmentId: {
      type: String,
      default: ''
    }
  },
  { timestamps: true }
);

ExternalOrderSchema.index({ sellerId: 1, platform: 1, externalOrderId: 1 }, { unique: true });

module.exports = mongoose.model('ExternalOrder', ExternalOrderSchema);
