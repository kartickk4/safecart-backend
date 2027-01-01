const mongoose = require('mongoose');

const UserSchema = new mongoose.Schema({
  email: { 
    type: String, 
    required: true, 
    lowercase: true,
    trim: true
  },
  passwordHash: {
    type: String,
    required: true,
    select: false // M-01: Hidden by default from all queries
  },
  phone: { 
    type: String, 
    sparse: true,
    trim: true,
    set: v => (!v || (typeof v === 'string' && v.trim() === '') ? undefined : v)
  },
  fullName: { 
    type: String, 
    required: true,
    trim: true
  },
  avatarUrl: { 
    type: String, 
    default: "" 
  },
  googleId: {
    type: String,
    default: ""
  },
  authProvider: {
    type: String,
    enum: ['local', 'phone_otp', 'google'],
    default: 'local'
  },
  passwordSetByUser: {
    type: Boolean,
    default: false
  },
  passwordChangeTokenHash: {
    type: String,
    default: null,
    select: false
  },
  passwordChangeTokenExpiresAt: {
    type: Date,
    default: null,
    select: false
  },
  passwordChangeRequestedAt: {
    type: Date,
    default: null,
    select: false
  },
  address: { 
    type: String, 
    default: "" 
  },
  city: { 
    type: String, 
    default: "" 
  },
  state: { 
    type: String, 
    default: "" 
  },
  pincode: { 
    type: String, 
    default: "" 
  },
  pickupAddress: {
    street: { type: String, default: "" },
    city: { type: String, default: "" },
    state: { type: String, default: "" },
    pincode: { type: String, default: "" },
    landmark: { type: String, default: "" }
  },
  bankDetails: {
    accountHolderName: { type: String, default: "" },
    accountNumber: { type: String, default: "" },
    ifscCode: { type: String, default: "" },
    bankName: { type: String, default: "" },
    upiId: { type: String, default: "" }
  },
  payoutDetailsUpdatedAt: {
    type: Date,
    default: null
  },
  dpdpConsentAcceptedAt: {
    type: Date,
    default: null
  },
  dpdpPolicyVersion: {
    type: String,
    default: ''
  },
  cashfreeBeneficiaryId: {
    type: String,
    default: ""
  },
  walletBalance: {
    type: Number,
    default: 0
  },
  cashbackBalance: {
    type: Number,
    default: 0
  },
  totalEscrowInterestEarned: {
    type: Number,
    default: 0
  },
  totalCashbackEarned: {
    type: Number,
    default: 0
  },
  totalWithdrawn: {
    type: Number,
    default: 0
  },
  lastRtoReliefAt: {
    type: Date,
    default: null
  },
  totalShipments: {
    type: Number,
    default: 0
  },

  // ── Refer & Earn ─────────────────────────────────────────────────
  referralCode: {
    type: String,
    unique: true,
    sparse: true,
    uppercase: true,
    trim: true
    // Auto-generated on signup: SK-XXXXX (5 random alphanumeric chars)
  },
  referredBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
    // ID of the seller who referred this user
  },
  referralCredits: {
    type: Number,
    default: 0
    // ₹40 credited per referred seller's first delivered shipment
    // Can ONLY be used to discount a Pro plan purchase
  },
  totalReferralEarned: {
    type: Number,
    default: 0
    // Lifetime total referral credits earned
  },
  referralCreditUsed: {
    type: Number,
    default: 0
    // Total referral credits redeemed against Pro plan purchases
  },
  referralRewardGranted: {
    type: Boolean,
    default: false
    // Atomic one-time lock so a referred user can trigger the referrer reward at most once
  },
  role: { 
    type: String, 
    enum: ['User', 'Supplier', 'Receiver', 'Admin', 'super_admin'], 
    default: 'Supplier' 
  },
  isAdmin: {
    type: Boolean,
    default: false
  },
  adminRole: {
    type: String,
    enum: ['super_admin', 'operations_admin', 'finance_admin', 'support_admin', null],
    default: null
  },
  isSuspended: {
    type: Boolean,
    default: false
  },
  suspendedReason: {
    type: String,
    default: ""
  },
  suspendedAt: {
    type: Date,
    default: null
  },
  payoutsFrozen: {
    type: Boolean,
    default: false
  },
  payoutsFrozenReason: {
    type: String,
    default: ''
  },
  payoutsFrozenAt: {
    type: Date,
    default: null
  },
  platformType: {
    type: String,
    enum: ['independent', 'ecommerce', 'none', ''],
    default: 'independent'
  },
  isPro: {
    type: Boolean,
    default: false
  },
  proPlan: {
    type: String,
    enum: ['Standard', 'Pro'],
    default: 'Standard'
  },
  proUpgradedAt: {
    type: Date,
    default: null
  },
  isEmailVerified: {
    type: Boolean,
    default: false
  },
  isPhoneVerified: {
    type: Boolean,
    default: false
  },
  // ─── Identity & Address KYC Verification ─────────────────────────────────
  kycStatus: {
    type: String,
    enum: ['unverified', 'pending_review', 'verified', 'rejected'],
    default: 'unverified'
  },
  kycTier: {
    type: String,
    enum: ['none', 'instant', 'full'],
    default: 'none'
  },
  kycFullStatus: {
    type: String,
    enum: ['none', 'pending_review', 'approved', 'rejected'],
    default: 'none'
  },
  kycFullSubmittedAt: {
    type: Date,
    default: null
  },
  kycFullReviewedAt: {
    type: Date,
    default: null
  },
  kycFullReviewedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  kycFullReviewReason: {
    type: String,
    default: ''
  },
  kycFullDocs: {
    panDocKey: { type: String, default: '' },
    businessDocKey: { type: String, default: '' },
    businessDocType: { type: String, enum: ['udyam', 'trade_licence', ''], default: '' },
    bankDocKey: { type: String, default: '' },
    selfieDocKey: { type: String, default: '' },
    maskedAadhaarDocKey: { type: String, default: '' },
    pendingBankDetails: {
      accountHolderName: { type: String, default: '' },
      accountNumber: { type: String, default: '' },
      ifscCode: { type: String, default: '' },
      bankName: { type: String, default: '' }
    }
  },
  kycInstantAuditStatus: {
    type: String,
    enum: ['none', 'pending_review', 'approved', 'rejected'],
    default: 'none'
  },
  kycInstantAuditSubmittedAt: {
    type: Date,
    default: null
  },
  kycInstantAuditDocs: {
    panDocKey: { type: String, default: '' },
    selfieDocKey: { type: String, default: '' },
    maskedAadhaarDocKey: { type: String, default: '' },
    pendingBankDetails: {
      accountHolderName: { type: String, default: '' },
      accountNumber: { type: String, default: '' },
      ifscCode: { type: String, default: '' },
      bankName: { type: String, default: '' }
    }
  },
  kycDpdpConsent: {
    consented: { type: Boolean, default: false },
    consentedAt: { type: Date, default: null },
    version: { type: String, default: 'DPDP-KYC-v1.0' },
    scope: { type: String, default: '' }
  },
  kycVerifiedName: {
    type: String,
    default: ''
  },
  kycPanMasked: {
    type: String,
    default: ''
  },
  kycAadhaarLast4: {
    type: String,
    default: ''
  },
  kycQrSignatureVerified: {
    type: Boolean,
    default: false
  },
  kycVerifiedAt: {
    type: Date,
    default: null
  },
  kycReviewReason: {
    type: String,
    default: ''
  },
  kycPanHash: {
    type: String,
    select: false,
    unique: true,
    sparse: true
  },
  kycAadhaarHash: {
    type: String,
    select: false,
    unique: true,
    sparse: true
  },
  tokenVersion: {
    type: Number,
    default: 0
  },
  failedLoginAttempts: {
    type: Number,
    default: 0
  },
  lockUntil: {
    type: Date,
    default: null
  },
  // ─── TOTP / 2FA (Admin only) ───────────────────────────────────────────────
  totpSecret: {
    type: String,
    default: null,
    select: false   // never returned in normal queries — must be explicitly selected
  },
  is2FAEnabled: {
    type: Boolean,
    default: false
  },
  welcomeShippingDiscountClaimed: {
    type: Boolean,
    default: false
  },
  welcomeShippingDiscountClaimedAt: {
    type: Date,
    default: null
  },
  welcomeShippingDiscountShipmentId: {
    type: String,
    default: ''
  },
  // ─── DPDP Act, 2023 Statutory Consent Audit Trail ─────────────────────────
  consentRecord: {
    consentVersion: { type: String, default: 'DPDP-2023-v1.0' },
    agreedAt: { type: Date, default: null },
    is18Plus: { type: Boolean, default: false },
    termsAndPrivacyConsent: { type: Boolean, default: false },
    logisticsProcessingConsent: { type: Boolean, default: false },
    marketingConsent: { type: Boolean, default: false },
    withdrawnAt: { type: Date, default: null },
    ipAddress: { type: String, default: '' },
    userAgent: { type: String, default: '' }
  },
  // ─── DPDP Act, 2023 Section 14 Right to Nominate ──────────────────────────
  nominee: {
    name: { type: String, default: '', trim: true },
    relationship: { type: String, default: '', trim: true },
    email: { type: String, default: '', trim: true, lowercase: true },
    phone: { type: String, default: '', trim: true },
    updatedAt: { type: Date, default: null }
  },
  // ─── DPDP Act, 2023 Section 12(3) Erasure & Rule 8 Retention Tracking ────
  isDeleted: {
    type: Boolean,
    default: false
  },
  deletedAt: {
    type: Date,
    default: null
  },
  deletionReason: {
    type: String,
    default: ''
  },
  lastActiveAt: {
    type: Date,
    default: Date.now
  },
  inactiveNoticeSentAt: {
    type: Date,
    default: null
  },
  // ──────────────────────────────────────────────────────────────────────────
  createdAt: { 
    type: Date, 
    default: Date.now 
  }
});

// Compound Unique Index: Allows same email ONLY if role is different
UserSchema.index({ email: 1, role: 1 }, { unique: true });

// SPARSE — Phone lookup (receiver identification in every shipment flow).
// Covers: User.findOne({ phone }), $or phone normalization queries.
// Sparse: skips documents where phone is undefined/null.
UserSchema.index({ phone: 1 }, { sparse: true });

// COMPOSITE — Admin user list: filter by role, sorted by signup date.
// Covers: User.find({ role, isSuspended }).sort({ createdAt: -1 })
UserSchema.index({ role: 1, createdAt: -1 });

module.exports = mongoose.model('User', UserSchema);
