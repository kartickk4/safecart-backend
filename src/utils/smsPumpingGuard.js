/**
 * smsPumpingGuard.js
 * Server-side protections against SMS Pumping (Toll Fraud / IRSF):
 *  1. Strict Indian mobile number validation (+91 / [6-9]\d{9}) — blocks international & invalid numbers.
 *  2. Per-phone-number 60-second resend cooldown.
 *  3. Per-phone-number hourly (5) & 24-hour (10) SMS OTP caps.
 *  4. Global server-wide SMS circuit breaker (per-minute & per-hour caps).
 */

const COOLDOWN_MS = 60 * 1000;          // 60s between OTP sends to the same phone
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const MAX_PER_PHONE_HOUR = Number(process.env.SMS_MAX_PER_PHONE_HOUR || 5);
const MAX_PER_PHONE_DAY = Number(process.env.SMS_MAX_PER_PHONE_DAY || 10);
const MAX_GLOBAL_PER_MIN = Number(process.env.SMS_GLOBAL_PER_MIN || 60);
const MAX_GLOBAL_PER_HOUR = Number(process.env.SMS_GLOBAL_PER_HOUR || 500);

// Map<clean10, { lastSentMs: number, hourTimestamps: number[], dayTimestamps: number[] }>
const phoneQuotaMap = new Map();
const globalMinTimestamps = [];
const globalHourTimestamps = [];

const cleanupTimer = setInterval(() => {
  const cutoff = Date.now() - DAY_MS;
  for (const [phone, state] of phoneQuotaMap.entries()) {
    state.dayTimestamps = state.dayTimestamps.filter((ts) => ts > cutoff);
    if (state.dayTimestamps.length === 0 && state.lastSentMs < cutoff) {
      phoneQuotaMap.delete(phone);
    }
  }
}, 15 * 60 * 1000);
if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

/**
 * Validate that a phone number is a legitimate Indian 10-digit mobile number.
 * Rejects non-Indian country codes (+1, +44, +234, etc.), landlines, and repeated-digit fakes.
 */
function validateIndianMobile(rawPhone) {
  if (!rawPhone || typeof rawPhone !== 'string') {
    return { valid: false, error: 'Phone number is required.' };
  }
  const stripped = rawPhone.replace(/[\s\-().]/g, '');
  const match = stripped.match(/^(?:\+?91|0)?([6-9]\d{9})$/);
  if (!match) {
    return {
      valid: false,
      error: 'Only valid Indian 10-digit mobile numbers (+91) are supported.'
    };
  }
  const clean10 = match[1];
  // Reject trivial repeated digits like 9999999999 or 6666666666
  if (/^(\d)\1{9}$/.test(clean10)) {
    return {
      valid: false,
      error: 'Please enter a valid Indian mobile number.'
    };
  }
  return { valid: true, clean10, e164: `+91${clean10}` };
}

/**
 * Prune expired timestamps from an array in place.
 */
function pruneOlderThan(arr, cutoffMs) {
  while (arr.length > 0 && arr[0] <= cutoffMs) {
    arr.shift();
  }
}

/**
 * Check & record SMS OTP quota for a validated 10-digit Indian mobile number.
 * Returns { allowed: true } or { allowed: false, status: 429|503, retryAfterSec, error }.
 */
function checkAndRecordSmsQuota(clean10) {
  if (process.env.NODE_ENV === 'test') {
    return { allowed: true };
  }

  const now = Date.now();

  // 1. Global circuit breaker
  pruneOlderThan(globalMinTimestamps, now - 60 * 1000);
  pruneOlderThan(globalHourTimestamps, now - HOUR_MS);

  if (globalMinTimestamps.length >= MAX_GLOBAL_PER_MIN || globalHourTimestamps.length >= MAX_GLOBAL_PER_HOUR) {
    return {
      allowed: false,
      status: 503,
      retryAfterSec: 60,
      error: 'SMS verification is temporarily busy. Please try again in 1 minute or use Email OTP.'
    };
  }

  // 2. Per-phone cooldown & caps
  let state = phoneQuotaMap.get(clean10);
  if (!state) {
    state = { lastSentMs: 0, hourTimestamps: [], dayTimestamps: [] };
    phoneQuotaMap.set(clean10, state);
  }

  const elapsedSinceLast = now - state.lastSentMs;
  if (state.lastSentMs > 0 && elapsedSinceLast < COOLDOWN_MS) {
    const retryAfterSec = Math.max(1, Math.ceil((COOLDOWN_MS - elapsedSinceLast) / 1000));
    return {
      allowed: false,
      status: 429,
      retryAfterSec,
      error: `Please wait ${retryAfterSec}s before requesting another SMS OTP for this number.`
    };
  }

  pruneOlderThan(state.hourTimestamps, now - HOUR_MS);
  pruneOlderThan(state.dayTimestamps, now - DAY_MS);

  if (state.hourTimestamps.length >= MAX_PER_PHONE_HOUR) {
    const oldest = state.hourTimestamps[0];
    const retryAfterSec = Math.max(60, Math.ceil((oldest + HOUR_MS - now) / 1000));
    return {
      allowed: false,
      status: 429,
      retryAfterSec,
      error: 'Hourly SMS OTP limit reached for this phone number. Please try again later or use Email OTP.'
    };
  }

  if (state.dayTimestamps.length >= MAX_PER_PHONE_DAY) {
    const oldest = state.dayTimestamps[0];
    const retryAfterSec = Math.max(300, Math.ceil((oldest + DAY_MS - now) / 1000));
    return {
      allowed: false,
      status: 429,
      retryAfterSec,
      error: 'Daily SMS OTP limit reached for this phone number. Please try again tomorrow or use Email OTP.'
    };
  }

  // Record this dispatch
  state.lastSentMs = now;
  state.hourTimestamps.push(now);
  state.dayTimestamps.push(now);
  globalMinTimestamps.push(now);
  globalHourTimestamps.push(now);

  return { allowed: true };
}

module.exports = {
  validateIndianMobile,
  checkAndRecordSmsQuota
};
