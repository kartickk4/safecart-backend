const express = require('express');
const path = require('path');
const fs = require('fs');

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

const rateLimit = require('express-rate-limit');
const { getClientIp } = loadMod('middleware', 'ipRateLimiter');
const { spamGuard } = loadMod('middleware', 'spamGuard');
const { getTrackingByAwb, handleWebhook, handleBillingWebhook, getPublicTracking } = loadMod('controllers', 'trackingController');

const publicTrackingLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  keyGenerator: (req) => getClientIp(req),
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many tracking requests. Please try again in a minute.' },
  standardHeaders: true,
  legacyHeaders: false
});

const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  keyGenerator: (req) => getClientIp(req),
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many webhook requests.' },
  standardHeaders: true,
  legacyHeaders: false
});

const router = express.Router();


router.post('/public', publicTrackingLimiter, spamGuard(), getPublicTracking);
router.get('/public', publicTrackingLimiter, getPublicTracking);
router.get('/:awb', publicTrackingLimiter, getTrackingByAwb);
router.post('/webhook/billing', webhookLimiter, handleBillingWebhook);
router.post('/webhook/billing/:carrier', webhookLimiter, handleBillingWebhook);
router.post('/webhook/carrier-tracking', webhookLimiter, handleWebhook);
router.post('/webhook/shiprocket', webhookLimiter, handleWebhook);
router.post('/webhook/:carrier', webhookLimiter, handleWebhook);

module.exports = router;
