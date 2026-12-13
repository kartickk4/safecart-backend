const mongoose = require('mongoose');

const SystemConfigSchema = new mongoose.Schema({
  configKey: {
    type: String,
    default: 'GLOBAL_CONFIG',
    unique: true
  },
  gatewayFeeRate: {
    type: Number,
    default: 0, // 0% (Free escrow)
    min: 0,
    max: 10
  },
  returnWindowHours: {
    type: Number,
    default: 24,
    min: 1,
    max: 720
  },
  confirmationWindowHours: {
    type: Number,
    default: 24,
    min: 1,
    max: 720
  },
  cashbackEnabled: {
    type: Boolean,
    default: true
  },
  cashbackMarketingBonusActive: {
    type: Boolean,
    default: false
  },
  cashbackMarketingBonusMin: {
    type: Number,
    default: 1, // ₹1 min promotional cashback
    min: 1,
    max: 500
  },
  cashbackMarketingBonusMax: {
    type: Number,
    default: 10, // ₹10 max promotional cashback
    min: 1,
    max: 1000
  },
  cashbackMarketingBonusAmount: {
    type: Number,
    default: 10,
    min: 0,
    max: 1000
  },
  cashbackMinWithdrawal: {
    type: Number,
    default: 50,
    min: 1,
    max: 10000
  },
  sellerCashbackMin: {
    type: Number,
    default: 3, // ₹3 minimum seller cashback per completed shipment
    min: 0,
    max: 500
  },
  sellerCashbackMax: {
    type: Number,
    default: 6, // ₹6 maximum seller cashback per completed shipment
    min: 0,
    max: 1000
  },
  welcomeFirstOrderCashbackAmount: {
    type: Number,
    default: 50, // Flat ₹50 Welcome Cashback for first 100 users on 1st order
    min: 0,
    max: 1000
  },
  welcomeFirstOrderCashbackEnabled: {
    type: Boolean,
    default: true
  },
  welcomeFirstOrderMaxUsers: {
    type: Number,
    default: 100,
    min: 0,
    max: 100000
  },
  welcomeFirstOrderClaimedCount: {
    type: Number,
    default: 0,
    min: 0
  },
  paymentLinkCashbackAmount: {
    type: Number,
    default: 5, // Flat ₹5 for paying via Payment Link
    min: 0,
    max: 500
  },
  deliveryConfirmCashbackAmount: {
    type: Number,
    default: 2, // Flat ₹2 for buyers on confirming delivery
    min: 0,
    max: 500
  },
  buyerCashbackRate: {
    type: Number,
    default: 2.0, // 2% buyer prepayment cashback
    min: 0,
    max: 10
  },
  buyerCashbackMaxCap: {
    type: Number,
    default: 10, // Max ₹10 cap for buyer rewards
    min: 0,
    max: 1000
  },
  photoReviewFee: {
    type: Number,
    default: 2,
    min: 0,
    max: 500
  },
  referralRewardAmount: {
    type: Number,
    default: 30, // ₹30 per friend referral reward upon first delivery
    min: 0,
    max: 1000
  },
  undeliveredPenaltyReceiver: {
    type: Number,
    default: 40,
    min: 0,
    max: 2000
  },
  undeliveredReliefSupplier: {
    type: Number,
    default: 20,
    min: 0,
    max: 2000
  },
  mockCarrierEnabled: {
    type: Boolean,
    default: true
  },
  maintenanceMode: {
    type: Boolean,
    default: false
  },
  supportEmail: {
    type: String,
    default: 'support@securekaro.in'
  },
  supportPhone: {
    type: String,
    default: '+91 98765 43210'
  },
  updatedBy: {
    type: String,
    default: 'system'
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
});

module.exports = mongoose.model('SystemConfig', SystemConfigSchema);
