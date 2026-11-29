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
  try { return require(`../${type}/${name}`); } catch(e) {}
  try { return require(`./${type}/${name}`); } catch(e) {}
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
  deleteAccount
} = loadMod('controllers', 'profileController');
const { protect } = loadMod('middleware', 'auth');

const router = express.Router();

// ── Security: strict rate limit on phone OTP endpoints ──────────────────────
// 5 attempts per 15 minutes per IP; prevents OTP brute-force on phone verification.
const otpStrictLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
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

router.route('/account')
  .delete(protect, deleteAccount);

router.route('/upgrade-pro')
  .post(protect, upgradeProPlan);

router.route('/referral-stats')
  .get(protect, getReferralStats);

router.route('/apply-referral')
  .post(protect, applyReferralCode);

router.route('/send-phone-otp')
  .post(protect, otpStrictLimiter, sendPhoneVerificationOtp);

router.route('/verify-phone-otp')
  .post(protect, otpStrictLimiter, verifyPhoneOtp);

module.exports = router;
