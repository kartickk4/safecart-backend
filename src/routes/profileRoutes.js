const express = require('express');
const path = require('path');
const fs = require('fs');
const rateLimit = require('express-rate-limit');

function loadMod(type, name) {
  const candidates = [
    path.resolve(__dirname, '..', type, name),
    path.resolve(__dirname, type, name),
    path.resolve(__dirname, name),
    path.resolve(process.cwd(), 'src', type, name),
    path.resolve(process.cwd(), type, name),
    path.resolve(process.cwd(), name)
  ];
  for (const c of candidates) {
    if (fs.existsSync(c + '.js')) return require(c + '.js');
    if (fs.existsSync(c)) return require(c);
  }
  try { return require(`../${type}/${name}`); } catch {}
  try { return require(`./${type}/${name}`); } catch {}
  return require(`./${name}`);
}

const { 
  getProfile, 
  updateProfile, 
  upgradeProPlan, 
  getReferralStats,
  sendPhoneVerificationOtp,
  verifyPhoneOtp,
  sendEmailVerificationOtp,
  verifyEmailOtp,
  changePassword,
  requestPasswordChangeLink,
  verifyPasswordChangeToken,
  confirmPasswordChange,
  sendBankVerificationOtp,
  verifyBankVerificationOtp,
  applyReferralCode,
  exportPersonalData,
  deleteAccount,
  getKycStatus,
  verifyKyc,
  submitFullKyc,
  precheckPan,
  precheckAadhaar
} = loadMod('controllers', 'profileController');
const { protect } = loadMod('middleware', 'auth');
const { createTokenBucketMiddleware, getClientIp } = loadMod('middleware', 'ipRateLimiter');

const profileRateKey = (req) => (req.user?._id ? `${req.user._id}:${getClientIp(req)}` : getClientIp(req));

const router = express.Router();

// ── Security: per-IP token bucket (refills 1 token / 2s) + strict 15-min limiter ──
const phoneOtpTokenBucket = createTokenBucketMiddleware({
  name: 'profile-otp',
  capacity: 5,
  refillIntervalMs: 2000,
  message: 'Too many OTP requests.'
});

const otpStrictLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many OTP requests. Please try again in 15 minutes.' },
  keyGenerator: profileRateKey
});

router.route('/')
  .get(protect, getProfile)
  .put(protect, updateProfile);

router.route('/export')
  .get(protect, exportPersonalData);

router.route('/account')
  .delete(protect, deleteAccount);

router.route('/upgrade-pro')
  .post(protect, upgradeProPlan);

router.route('/referral-stats')
  .get(protect, getReferralStats);

router.route('/apply-referral')
  .post(protect, applyReferralCode);

router.route('/send-phone-otp')
  .post(protect, phoneOtpTokenBucket, otpStrictLimiter, sendPhoneVerificationOtp);

router.route('/verify-phone-otp')
  .post(protect, phoneOtpTokenBucket, otpStrictLimiter, verifyPhoneOtp);

router.route('/send-email-otp')
  .post(protect, phoneOtpTokenBucket, otpStrictLimiter, sendEmailVerificationOtp);

router.route('/verify-email-otp')
  .post(protect, phoneOtpTokenBucket, otpStrictLimiter, verifyEmailOtp);

router.route('/change-password')
  .put(protect, phoneOtpTokenBucket, otpStrictLimiter, changePassword);

router.route('/request-password-change')
  .post(protect, phoneOtpTokenBucket, otpStrictLimiter, requestPasswordChangeLink);

router.route('/verify-password-change-token')
  .post(phoneOtpTokenBucket, otpStrictLimiter, verifyPasswordChangeToken);

router.route('/confirm-password-change')
  .post(phoneOtpTokenBucket, otpStrictLimiter, confirmPasswordChange);

router.route('/send-bank-otp')
  .post(protect, phoneOtpTokenBucket, otpStrictLimiter, sendBankVerificationOtp);

router.route('/verify-bank-otp')
  .post(protect, phoneOtpTokenBucket, otpStrictLimiter, verifyBankVerificationOtp);

const kycTokenBucket = createTokenBucketMiddleware({
  name: 'profile-kyc',
  capacity: 5,
  refillIntervalMs: 5000,
  message: 'Too many KYC verification attempts.'
});

const kycStrictLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many KYC verification attempts. Please try again in 15 minutes.' },
  keyGenerator: profileRateKey
});

const kycPrecheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many PAN precheck attempts. Please try again in 15 minutes.' },
  keyGenerator: profileRateKey
});

router.route('/kyc/status')
  .get(protect, getKycStatus);

router.route('/kyc/precheck-pan')
  .post(protect, kycTokenBucket, kycPrecheckLimiter, precheckPan);

router.route('/kyc/precheck-aadhaar')
  .post(protect, kycTokenBucket, kycPrecheckLimiter, precheckAadhaar);

router.route('/kyc/verify')
  .post(protect, kycTokenBucket, kycStrictLimiter, verifyKyc);

router.route('/kyc/full')
  .post(protect, kycTokenBucket, kycStrictLimiter, submitFullKyc);

module.exports = router;
