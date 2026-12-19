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
  return require(`./${name}`);
}

const { 
  getShipments, 
  getShipmentById, 
  createShipment, 
  fundShipment, 
  dispatchShipment,
  releaseShipment,
  cancelShipment,
  markUndelivered,
  sendReturnOtp,
  requestReturn,
  approveReturn,
  confirmReturnReceived,
  generatePaymentLink,
  confirmDeliveryHandler,
  closeReturnRequestHandler,
  closeReturnWindowHandler,
  simulateDelivered,
  toggleReturnOption,
  getSupplierReturnOrders,
  getReceiverReturnOrders,
  getSupplierGatewayQuota,
  optInPhotoReview,
  refusePhotoReview,
  uploadParcelPhoto,
  offerDiscount,
  respondDiscount,
  approveReplacementHandler,
  rejectReplacementHandler,
  dispatchReplacementHandler,
  confirmReplacementDeliveryHandler,
  getQrLabel,
  getPrintableShippingLabel,
  getReplacementQrLabel,
  publicQrGetInfo,
  publicQrSendOtp,
  publicQrConfirm,
  exportUserShipments,
  quoteCodFees,
  publicPayShipment,
  paymentWebhookHandler,
  uploadWeightShieldProof,
  fileWeightDispute,
  getWeightDisputeEvidence,
  triggerNdrAlert,
  publicNdrResolve,
  getNdrShipments,
  sellerNdrAction,
  predictRtoHandler,
  getShipmentTaxInvoice,
  getShipmentManifest,
  getBulkManifestPdf
} = loadMod('controllers', 'shipmentController');
const { getSupportedCouriersList, getPincodeInfo } = loadMod('services', 'carrierRateService');
const { protect, admin } = loadMod('middleware', 'auth');
const { getClientIp, createTokenBucketMiddleware } = loadMod('middleware', 'ipRateLimiter');

const rateLimit = require('express-rate-limit');
// Per-IP token bucket: 5 burst, refills 1 token every 2 seconds
const publicQrTokenBucket = createTokenBucketMiddleware({
  name: 'public-qr',
  capacity: 5,
  refillIntervalMs: 2000,
  message: 'Too many OTP requests.'
});

// M-05: Rate limiter for public QR OTP routes (3 attempts per minute per IP)
const publicOtpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 3,
  keyGenerator: (req) => getClientIp(req),
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many OTP requests. Please wait 1 minute before requesting another code.' },
  standardHeaders: true,
  legacyHeaders: false
});

const expensiveOpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  keyGenerator: (req) => (req.user?._id ? req.user._id.toString() : getClientIp(req)),
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many requests. Please slow down and try again shortly.' },
  standardHeaders: true,
  legacyHeaders: false
});

const publicPayLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  keyGenerator: (req) => getClientIp(req),
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many payment verification attempts. Please wait a minute.' },
  standardHeaders: true,
  legacyHeaders: false
});

const router = express.Router();

// ── Public Courier Directory & Serviceability (Cached 24h, zero PII) ────────
router.get('/couriers', async (req, res) => {
  try {
    const couriers = await getSupportedCouriersList();
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.json({ success: true, count: couriers.length, couriers });
  } catch (err) {
    res.status(500).json({ error: 'Failed to retrieve courier services', details: process.env.NODE_ENV === 'production' ? undefined : err.message });
  }
});

router.get('/serviceability/pincode/:pincode', async (req, res) => {
  try {
    const info = getPincodeInfo(req.params.pincode);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.json({ success: true, serviceability: info });
  } catch (err) {
    res.status(500).json({ error: 'Failed to check serviceability', details: process.env.NODE_ENV === 'production' ? undefined : err.message });
  }
});

// ── Public Payment & Gateway Webhooks (no login required) ───────────────────
router.route('/public/pay/:id')
  .post(publicPayLimiter, publicPayShipment);

router.route('/webhook/payment')
  .post(paymentWebhookHandler);

router.route('/')
  .get(protect, getShipments)
  .post(protect, expensiveOpLimiter, createShipment);

router.route('/quote-cod')
  .post(protect, quoteCodFees);

router.route('/export')
  .get(protect, expensiveOpLimiter, exportUserShipments);

router.route('/returns/supplier')
  .get(protect, getSupplierReturnOrders);

router.route('/returns/receiver')
  .get(protect, getReceiverReturnOrders);

router.route('/gateway-fee-status')
  .get(protect, getSupplierGatewayQuota);

// ── Weight Shield & Dispute Protection Routes ──
router.route('/:id/weight-shield')
  .post(protect, uploadWeightShieldProof);

router.route('/:id/file-weight-dispute')
  .post(protect, fileWeightDispute);

router.route('/:id/weight-dispute-evidence')
  .get(protect, getWeightDisputeEvidence);

// ── Autonomous NDR Exception Handling Routes ──
router.route('/predict-rto')
  .post(protect, predictRtoHandler);

router.route('/ndr/active')
  .get(protect, getNdrShipments);

router.route('/:id/trigger-ndr')
  .post(protect, triggerNdrAlert);

router.route('/:id/ndr-action')
  .post(protect, sellerNdrAction);

router.route('/public/ndr-resolve/:id')
  .post(publicQrTokenBucket, publicOtpLimiter, publicNdrResolve);

// ── Public Delivery Sign-Off (no login required) ───────────────────────────
// STEP 0: Preview parcel details & masked phone hint
router.route('/public/qr-info/:token')
  .get(publicQrGetInfo);
router.route('/public/qr-info')
  .get(publicQrGetInfo);

// STEP 1: Verify phone → send SMS OTP
router.route('/public/send-otp/:token').post(publicQrTokenBucket, publicOtpLimiter, publicQrSendOtp);
router.route('/public/send-otp').post(publicQrTokenBucket, publicOtpLimiter, publicQrSendOtp);

// STEP 2: Verify OTP + action (confirm | return)
// Security: same strict limiter + token bucket as send-otp to prevent OTP brute-force on delivery confirmation
router.route('/public/qr-confirm/:token')
  .post(publicQrTokenBucket, publicOtpLimiter, publicQrConfirm);
router.route('/public/qr-confirm')
  .post(publicQrTokenBucket, publicOtpLimiter, publicQrConfirm);

router.route('/:id')
  .get(protect, getShipmentById);

router.route('/:id/payment-link')
  .post(protect, generatePaymentLink);

router.route('/:id/fund')
  .post(protect, fundShipment);

router.route('/:id/dispatch')
  .put(protect, dispatchShipment);

router.route('/:id/release')
  .put(protect, releaseShipment);

router.route('/:id/confirm-delivery')
  .put(protect, confirmDeliveryHandler);

router.route('/:id/cancel')
  .put(protect, cancelShipment);

router.route('/:id/undelivered')
  .put(protect, markUndelivered);

router.route('/:id/return-otp/send')
  .post(protect, publicOtpLimiter, sendReturnOtp);

router.route('/:id/return-request')
  .put(protect, publicOtpLimiter, requestReturn);

router.route('/:id/return-close')
  .put(protect, closeReturnRequestHandler);

router.route('/:id/return-window-close')
  .put(protect, closeReturnWindowHandler);

router.route('/:id/return-approve')
  .put(protect, approveReturn);

router.route('/:id/return-confirm')
  .put(protect, confirmReturnReceived);

router.route('/:id/return-offer-discount')
  .put(protect, offerDiscount);

router.route('/:id/return-respond-discount')
  .put(protect, respondDiscount);

router.route('/:id/return-approve-replacement')
  .put(protect, approveReplacementHandler);

router.route('/:id/return-reject-replacement')
  .put(protect, rejectReplacementHandler);

router.route('/:id/return-dispatch-replacement')
  .put(protect, dispatchReplacementHandler);

router.route('/:id/return-confirm-replacement')
  .put(protect, confirmReplacementDeliveryHandler);

router.route('/:id/toggle-return')
  .put(protect, toggleReturnOption);

router.route('/:id/simulate-delivered')
  .put(protect, admin, simulateDelivered);

router.route('/:id/photo-review-pay')
  .post(protect, optInPhotoReview);

router.route('/:id/photo-review-refuse')
  .post(protect, refusePhotoReview);

router.route('/:id/parcel-photo')
  .put(protect, uploadParcelPhoto);

// ── In-Box QR Label (seller prints & puts inside parcel) ──────────────────
router.route('/manifest')
  .post(protect, getBulkManifestPdf);

router.route('/:id/label')
  .get(protect, getPrintableShippingLabel);

router.route('/:id/invoice')
  .get(protect, getShipmentTaxInvoice);

router.route('/:id/manifest')
  .get(protect, getShipmentManifest);

router.route('/:id/qr-label')
  .get(protect, getQrLabel);

// ── Replacement In-Box QR Label (seller prints & puts inside replacement parcel) ──
router.route('/:id/replacement-qr-label')
  .get(protect, getReplacementQrLabel);

module.exports = router;
