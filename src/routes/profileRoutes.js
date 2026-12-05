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
const { createTokenBucketMiddleware } = loadMod('middleware', 'ipRateLimiter');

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
  keyGenerator: (req) => {
    // Use forwarded IP if behind a proxy, else direct IP
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';
    return ip.replace(/^::ffff:/, ''); // normalise IPv4-mapped IPv6
  }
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
  keyGenerator: (req) => {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';
    return ip.replace(/^::ffff:/, '');
  }
});

const kycPrecheckLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many PAN precheck attempts. Please try again in 15 minutes.' },
  keyGenerator: (req) => {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || 'unknown';
    return ip.replace(/^::ffff:/, '');
  }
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
