const crypto = require('crypto');
const Shipment = require('../models/Shipment');
const smsService = require('./smsService');

const OTP_TTL_MS = 5 * 60 * 1000;          // 5 minutes
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;  // 60 seconds
const OTP_WINDOW_MS = 60 * 60 * 1000;      // 1 hour
const OTP_MAX_SENDS_PER_WINDOW = 3;
const OTP_MAX_ATTEMPTS = 5;

const normalizePhone10 = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);

const computeActionOtpHash = (shipmentId, action, otp) => {
  const secret = process.env.JWT_SECRET || 'securekaro-wa-action-otp-hmac';
  return crypto
    .createHmac('sha256', secret)
    .update(`wa:${String(action || '').toLowerCase()}:${String(shipmentId || '').toUpperCase()}:${String(otp || '').trim()}`)
    .digest('hex');
};

/**
 * Checks whether caller phone matches both seller and buyer on the same shipment.
 * Allows dual-role users who buy on Order A and sell on Order B,
 * while preventing self-confirmation / self-return on the same order.
 */
const isSelfOrder = (shipment, callerPhone10) => {
  const cleanCaller = normalizePhone10(callerPhone10);
  const cleanReceiver = normalizePhone10(shipment?.receiverPhone);
  const cleanSender = normalizePhone10(shipment?.senderPhone);
  if (!cleanCaller || cleanCaller.length !== 10) return true;
  if (cleanReceiver !== cleanCaller) return true;
  return Boolean(cleanSender && cleanSender.length === 10 && cleanSender === cleanReceiver);
};

const getOtpFieldMap = (action) => {
  if (action === 'return') {
    return {
      hash: 'returnOtpHash',
      attempts: 'returnOtpAttempts',
      expiresAt: 'returnOtpExpiresAt',
      used: 'returnOtpUsed',
      plain: 'returnOtp'
    };
  }
  return {
    hash: 'deliveryOtpHash',
    attempts: 'deliveryOtpAttempts',
    expiresAt: 'deliveryOtpExpiresAt',
    used: 'deliveryOtpUsed',
    plain: 'deliveryOtp'
  };
};

/**
 * Generates and dispatches a single-use 6-digit OTP for WhatsApp confirm/return actions.
 * Enforces:
 *  - buyer-only per-shipment match (no self-confirm/self-return on the same order)
 *  - 60s resend cooldown + max 3 OTPs/hour per shipment
 *  - HMAC-SHA256 hashed storage (never stores plaintext OTP)
 *  - out-of-band SMS delivery (with graceful indicator if SMS failed)
 */
const sendActionOtp = async (shipment, { action, phone, senderUserPhone, returnType = '', returnReason = '' } = {}) => {
  if (!shipment || !shipment.shipmentId) {
    return { success: false, code: 'NOT_FOUND', message: 'Shipment not found.' };
  }
  if (action !== 'confirm' && action !== 'return') {
    return { success: false, code: 'INVALID_ACTION', message: 'Unsupported action.' };
  }

  const caller10 = normalizePhone10(phone);
  const receiver10 = normalizePhone10(shipment.receiverPhone);
  const sender10 = normalizePhone10(senderUserPhone || shipment.senderPhone);

  if (caller10.length !== 10 || caller10 !== receiver10) {
    return {
      success: false,
      code: 'NOT_BUYER',
      message: 'Only the buyer mobile number on this order can perform this action.'
    };
  }

  if (sender10 && sender10.length === 10 && sender10 === receiver10 && process.env.NODE_ENV === 'production') {
    return {
      success: false,
      code: 'SELF_ORDER',
      message: 'Self-confirmation and self-returns are not allowed when the seller and buyer share the same number on the same order.'
    };
  }

  const now = Date.now();
  const lastSent = shipment.waOtpLastSentAt ? new Date(shipment.waOtpLastSentAt).getTime() : 0;
  if (lastSent && now - lastSent < OTP_RESEND_COOLDOWN_MS) {
    const waitSec = Math.max(1, Math.ceil((OTP_RESEND_COOLDOWN_MS - (now - lastSent)) / 1000));
    return {
      success: false,
      code: 'COOLDOWN',
      waitSeconds: waitSec,
      message: `Please wait ${waitSec}s before requesting another OTP.`
    };
  }

  const windowStart = shipment.waOtpWindowStart ? new Date(shipment.waOtpWindowStart).getTime() : 0;
  const inSameWindow = windowStart && now - windowStart < OTP_WINDOW_MS;
  const currentCount = inSameWindow ? Number(shipment.waOtpSendCount || 0) : 0;
  if (currentCount >= OTP_MAX_SENDS_PER_WINDOW) {
    return {
      success: false,
      code: 'RATE_LIMIT',
      message: 'Maximum OTP requests reached for this order (3 per hour). Please try again later or contact support.'
    };
  }

  const otp = String(crypto.randomInt(100000, 1000000));
  const otpHash = computeActionOtpHash(shipment.shipmentId, action, otp);
  const fields = getOtpFieldMap(action);
  const expiresAt = new Date(now + OTP_TTL_MS);

  const updateFields = {
    [fields.plain]: '',
    [fields.hash]: otpHash,
    [fields.attempts]: 0,
    [fields.expiresAt]: expiresAt,
    [fields.used]: false,
    waPendingAction: action,
    waPendingReturnType: action === 'return' ? returnType : '',
    waPendingReturnReason: action === 'return' ? String(returnReason || '').slice(0, 300) : '',
    waOtpLastSentAt: new Date(now),
    waOtpWindowStart: inSameWindow ? new Date(windowStart) : new Date(now),
    waOtpSendCount: currentCount + 1
  };

  await Shipment.updateOne({ _id: shipment._id }, { $set: updateFields });

  // Send OTP out-of-band via SMS (DLT)
  let smsSent = false;
  try {
    if (smsService && typeof smsService.sendSmsOtp === 'function') {
      const smsRes = await smsService.sendSmsOtp(receiver10, otp);
      smsSent = Boolean(smsRes && smsRes.success);
    }
  } catch (err) {
    console.warn(`[WhatsApp Action OTP] SMS dispatch warning for ${shipment.shipmentId}:`, err.message);
  }

  return {
    success: true,
    smsSent,
    maskedPhone: `+91******${receiver10.slice(-4)}`,
    expiresAt,
    // Exposed strictly for non-production unit tests / dev verification when SMS is absent
    ...(process.env.NODE_ENV !== 'production' ? { devOtp: otp } : {})
  };
};

/**
 * Verifies and atomically consumes a WhatsApp action OTP.
 * Enforces timing-safe hash check, expiry, 5-attempt lockout, and single-use consumption.
 */
const verifyActionOtp = async (shipment, { action, otp, phone } = {}) => {
  if (!shipment || !shipment.shipmentId) {
    return { valid: false, code: 'NOT_FOUND', message: 'Order not found.' };
  }
  if (action !== 'confirm' && action !== 'return') {
    return { valid: false, code: 'INVALID_ACTION', message: 'Unsupported action.' };
  }

  const caller10 = normalizePhone10(phone);
  const receiver10 = normalizePhone10(shipment.receiverPhone);
  if (caller10.length !== 10 || caller10 !== receiver10) {
    return { valid: false, code: 'NOT_BUYER', message: 'Only the buyer on this order can verify this OTP.' };
  }

  const fields = getOtpFieldMap(action);
  const storedHash = shipment[fields.hash] || '';
  const isUsed = Boolean(shipment[fields.used]);
  const expiresAt = shipment[fields.expiresAt] ? new Date(shipment[fields.expiresAt]).getTime() : 0;
  const attempts = Number(shipment[fields.attempts] || 0);

  if (!storedHash || isUsed) {
    return { valid: false, code: 'NO_ACTIVE_OTP', message: 'No active OTP found. Please request a new OTP.' };
  }

  if (!expiresAt || Date.now() > expiresAt) {
    await Shipment.updateOne(
      { _id: shipment._id },
      { $set: { [fields.used]: true, waPendingAction: '' } }
    );
    return { valid: false, code: 'EXPIRED', message: 'This OTP has expired (5-minute limit). Please request a new one.' };
  }

  if (attempts >= OTP_MAX_ATTEMPTS) {
    await Shipment.updateOne(
      { _id: shipment._id },
      { $set: { [fields.used]: true, waPendingAction: '' } }
    );
    return { valid: false, code: 'LOCKED', message: 'Too many wrong attempts. OTP invalidated — please request a new one.' };
  }

  const cleanOtp = String(otp || '').replace(/\D/g, '');
  if (cleanOtp.length !== 6) {
    return { valid: false, code: 'BAD_FORMAT', message: 'Please enter the 6-digit OTP.' };
  }

  const candidateHash = computeActionOtpHash(shipment.shipmentId, action, cleanOtp);
  const a = Buffer.from(candidateHash, 'hex');
  const b = Buffer.from(storedHash, 'hex');
  const isMatch = a.length === b.length && crypto.timingSafeEqual(a, b);

  if (!isMatch) {
    const nextAttempts = attempts + 1;
    const locked = nextAttempts >= OTP_MAX_ATTEMPTS;
    await Shipment.updateOne(
      { _id: shipment._id },
      {
        $set: {
          [fields.attempts]: nextAttempts,
          ...(locked ? { [fields.used]: true, waPendingAction: '' } : {})
        }
      }
    );
    return {
      valid: false,
      code: locked ? 'LOCKED' : 'MISMATCH',
      remainingAttempts: Math.max(0, OTP_MAX_ATTEMPTS - nextAttempts),
      message: locked
        ? 'Too many wrong attempts. OTP invalidated — please request a new one.'
        : `Incorrect OTP. ${OTP_MAX_ATTEMPTS - nextAttempts} attempt(s) left.`
    };
  }

  // Atomic single-use consume (blocks concurrent replay attacks)
  const consumed = await Shipment.findOneAndUpdate(
    {
      _id: shipment._id,
      [fields.used]: { $ne: true },
      [fields.hash]: storedHash
    },
    {
      $set: {
        [fields.used]: true,
        [fields.hash]: '',
        waPendingAction: ''
      }
    },
    { new: true }
  );

  if (!consumed) {
    return { valid: false, code: 'REPLAY', message: 'This OTP was already used.' };
  }

  return {
    valid: true,
    shipment: consumed,
    returnType: shipment.waPendingReturnType || 'full_refund',
    returnReason: shipment.waPendingReturnReason || ''
  };
};

module.exports = {
  OTP_TTL_MS,
  OTP_RESEND_COOLDOWN_MS,
  OTP_MAX_SENDS_PER_WINDOW,
  OTP_MAX_ATTEMPTS,
  normalizePhone10,
  computeActionOtpHash,
  isSelfOrder,
  sendActionOtp,
  verifyActionOtp
};
