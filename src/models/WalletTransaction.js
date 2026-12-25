const mongoose = require('mongoose');

const WalletTransactionSchema = new mongoose.Schema({
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
    // index defined below as composite with createdAt
  },
  sellerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: false
    // index defined below as composite with createdAt
  },
  walletType: {
    type: String,
    enum: ['seller', 'buyer_cashback', 'bank_refund_payout'],
    default: 'seller',
    required: true,
    index: true
  },
  type: {
    type: String,
    enum: ['credit', 'debit'],
    required: true
  },
  amount: {
    type: Number,
    required: true,
    min: 0.01
  },
  source: {
    type: String,
    enum: [
      'recharge',
      'escrow_settlement',
      'freight_deduction',
      'shipping_fee_deduction',
      'reverse_shipping_fee_deduction',
      'cancelled_shipment_freight_refund',
      'cancelled_shipment_cashback_reversal',
      'booking_rollback_refund',
      'freight_refund_dispatch_failed',
      'cod_fee_deduction',
      'refund',
      'admin_adjustment',
      'withdrawal',
      'cashback_reward',
      'cashback_withdrawal',
      'referral_reward',
      'escrow_refund',
      'rto_freight',
      'weight_discrepancy',
      'oda_surcharge'
    ],
    required: true,
    index: true
  },
  description: {
    type: String,
    default: ''
  },
  paymentGateway: {
    type: String,
    enum: ['phonepe', 'cashfree', 'razorpay', 'upi', 'system', 'admin'],
    default: 'phonepe'
  },
  gatewayOrderId: {
    type: String,
    sparse: true,
    index: true
  },
  gatewayPaymentId: {
    type: String,
    sparse: true,
    unique: true,
    index: true
  },
  idempotencyKey: {
    type: String,
    sparse: true,
    unique: true,
    index: true
  },
  gatewaySignature: {
    type: String,
    default: ''
  },
  balanceBefore: {
    type: Number,
    required: true
  },
  balanceAfter: {
    type: Number,
    required: true
  },
  status: {
    type: String,
    enum: ['pending', 'success', 'failed'],
    default: 'pending',
    index: true
  },
  codRemittanceStatus: {
    type: String,
    enum: ['NOT_APPLICABLE', 'ADVANCE_ISSUED', 'COURIER_REMITTED'],
    default: 'NOT_APPLICABLE',
    index: true
  },
  metadata: {
    type: mongoose.Schema.Types.Mixed,
    default: {}
  }
}, {
  timestamps: true
});

// ── Performance & Query Indexes ───────────────────────────────────────────────
//
// COMPOSITE — Wallet history sorted by most recent (most frequent query pattern).
// Covers: WalletTransaction.find({ sellerId }).sort({ createdAt: -1 })
// Supersedes the old single-field { sellerId: 1 } index via prefix.
WalletTransactionSchema.index({ sellerId: 1, createdAt: -1 });

// COMPOSITE — Buyer-side wallet history sorted by most recent.
// Covers: WalletTransaction.find({ userId }).sort({ createdAt: -1 })
// Supersedes the old single-field { userId: 1 } index via prefix.
WalletTransactionSchema.index({ userId: 1, createdAt: -1 });

// ── Redundant single-field indexes (commented out — superseded by composites above) ──
// { sellerId: 1 } — superseded by { sellerId: 1, createdAt: -1 }
// { userId: 1 }   — superseded by { userId: 1, createdAt: -1 }
// Note: To drop the old indexes from MongoDB Atlas, run the migration script.

module.exports = mongoose.model('WalletTransaction', WalletTransactionSchema);
