const express = require('express');
const path = require('path');
const fs = require('fs');

function loadModule(target) {
  const candidates = [
    path.resolve(__dirname, '..', 'controllers', target),
    path.resolve(__dirname, 'controllers', target),
    path.resolve(__dirname, target),
    path.resolve(process.cwd(), 'src', 'controllers', target),
    path.resolve(process.cwd(), 'controllers', target),
    path.resolve(process.cwd(), target)
  ];
  for (const c of candidates) {
    if (fs.existsSync(c + '.js')) return require(c + '.js');
    if (fs.existsSync(c)) return require(c);
  }
  return require(`../controllers/${target}`);
}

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
  return require(`./${name}`);
}

const authController = loadModule('authController');
const { protect } = loadMod('middleware', 'auth');
const { validate } = loadMod('middleware', 'validate');
const { spamGuard } = loadMod('middleware', 'spamGuard');
const { createTokenBucketMiddleware, createEscalatingLockout } = loadMod('middleware', 'ipRateLimiter');
const {
  signupSchema,
  loginSchema,
  sendOtpSchema,
  verifyOtpSchema,
  sendEmailOtpSchema,
  verifyEmailOtpSchema,
  forgotPasswordSchema,
  resetPasswordSchema
} = loadMod('validators', 'authValidator');

// Server-side, per-IP token bucket: 5 burst tokens, refills 1 token every 2 seconds
const authTokenBucket = createTokenBucketMiddleware({
  name: 'auth',
  capacity: 5,
  refillIntervalMs: 2000,
  message: 'Too many authentication requests.'
});

// Shared escalating lockout tracker (5 -> 15 -> 30 min after 5 failed attempts per IP)
const authIpLockout = createEscalatingLockout({
  name: 'auth',
  maxAttempts: 5,
  stagesMinutes: [5, 15, 30]
});
// Attach to controller so login / OTP handlers can record failures & successes
authController.setIpLockout?.(authIpLockout);

const router = express.Router();
router.post('/signup', authTokenBucket, spamGuard(), validate(signupSchema), authController.signup);
router.post('/login', authTokenBucket, authIpLockout.middleware, spamGuard(), validate(loginSchema), authController.login);
router.post('/demo-login', authTokenBucket, authController.demoLogin);
router.post('/send-otp', authTokenBucket, authIpLockout.middleware, spamGuard(), validate(sendOtpSchema), authController.sendOtp);
router.post('/verify-otp', authTokenBucket, authIpLockout.middleware, validate(verifyOtpSchema), authController.verifyOtp);
router.post('/send-email-otp', authTokenBucket, authIpLockout.middleware, spamGuard(), validate(sendEmailOtpSchema), authController.sendEmailOtp);
router.post('/verify-email-otp', authTokenBucket, authIpLockout.middleware, validate(verifyEmailOtpSchema), authController.verifyEmailOtp);
router.post('/forgot-password', authTokenBucket, authIpLockout.middleware, spamGuard(), validate(forgotPasswordSchema), authController.forgotPassword);
router.post('/reset-password', authTokenBucket, authIpLockout.middleware, validate(resetPasswordSchema), authController.resetPassword);
router.post('/google', authTokenBucket, authController.googleAuth);
router.get('/me', protect, authController.getMe);
router.post('/switch-role', protect, authController.switchRole);
router.post('/logout', authController.logout);

module.exports = router;
