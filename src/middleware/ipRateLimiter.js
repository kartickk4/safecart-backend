/**
 * ipRateLimiter.js
 * Server-side, per-IP rate limiting (Token Bucket) and escalating failure lockouts.
 *
 * Design:
 * - Tracked 100% on the server, keyed separately per normalized client IP.
 * - Token Bucket: each IP has its own bucket with `capacity` tokens that slowly
 *   refills at 1 token every `refillIntervalMs` (default 2000 ms = 2 seconds).
 * - Escalating Lockout: after `maxAttempts` (default 5) failed attempts from an IP,
 *   the IP is locked for escalating durations: 5 min -> 15 min -> 30 min.
 */

const STALE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const CLEANUP_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Extract and normalize the real client IP on the server.
 * Strips IPv4-mapped IPv6 prefix (::ffff:) so IPv4/IPv6 representations share one bucket.
 */
function getClientIp(req) {
  const cfIp = req.headers && req.headers['cf-connecting-ip'];
  const xff = req.headers && typeof req.headers['x-forwarded-for'] === 'string'
    ? req.headers['x-forwarded-for'].split(',')[0].trim()
    : null;
  const raw = cfIp || xff || req.ip || req.socket?.remoteAddress || '127.0.0.1';
  return String(raw).trim().replace(/^::ffff:/, '') || '127.0.0.1';
}

/**
 * Create a per-IP Token Bucket Express middleware.
 *
 * @param {object} opts
 * @param {string} opts.name - Bucket namespace (e.g. 'auth', 'otp', '2fa')
 * @param {number} [opts.capacity=5] - Max burst tokens per IP
 * @param {number} [opts.refillIntervalMs=2000] - Milliseconds to refill 1 token (default 2s)
 * @param {number} [opts.cost=1] - Tokens consumed per request
 * @param {string} [opts.message] - Error message when bucket is empty
 */
function createTokenBucketMiddleware({
  name = 'default',
  capacity = 5,
  refillIntervalMs = 2000,
  cost = 1,
  message = 'Too many requests from your IP. Please slow down and try again shortly.'
} = {}) {
  const buckets = new Map();

  const timer = setInterval(() => {
    const cutoff = Date.now() - STALE_TTL_MS;
    for (const [ip, state] of buckets.entries()) {
      if (state.lastSeenMs < cutoff) {
        buckets.delete(ip);
      }
    }
  }, CLEANUP_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();

  return function tokenBucketMiddleware(req, res, next) {
    if (process.env.NODE_ENV === 'test') return next();

    const ip = getClientIp(req);
    const now = Date.now();
    let state = buckets.get(ip);

    if (!state) {
      state = { tokens: capacity, lastRefillMs: now, lastSeenMs: now };
      buckets.set(ip, state);
    } else {
      const elapsedMs = Math.max(0, now - state.lastRefillMs);
      const refilled = elapsedMs / refillIntervalMs;
      state.tokens = Math.min(capacity, state.tokens + refilled);
      state.lastRefillMs = now;
      state.lastSeenMs = now;
    }

    if (state.tokens < cost) {
      const missingTokens = cost - state.tokens;
      const retryAfterSec = Math.max(1, Math.ceil((missingTokens * refillIntervalMs) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('X-RateLimit-Limit', String(capacity));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('X-RateLimit-Scope', `ip:${name}`);
      return res.status(429).json({
        error: `${message} Please wait ${retryAfterSec}s before retrying.`,
        retryAfterSec
      });
    }

    state.tokens -= cost;
    res.setHeader('X-RateLimit-Limit', String(capacity));
    res.setHeader('X-RateLimit-Remaining', String(Math.floor(state.tokens)));
    res.setHeader('X-RateLimit-Scope', `ip:${name}`);
    return next();
  };
}

/**
 * Create a server-side, per-IP escalating lockout tracker.
 * After `maxAttempts` (5) failed attempts, locks the IP for:
 *   stage 1 -> 5 minutes
 *   stage 2 -> 15 minutes
 *   stage 3+ -> 30 minutes
 *
 * @param {object} opts
 * @param {string} opts.name - Lockout namespace
 * @param {number} [opts.maxAttempts=5] - Failures before triggering lockout
 * @param {number[]} [opts.stagesMinutes=[5, 15, 30]] - Escalating lockout durations in minutes
 */
function createEscalatingLockout({
  name = 'auth',
  maxAttempts = 5,
  stagesMinutes = [5, 15, 30]
} = {}) {
  const records = new Map();

  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, state] of records.entries()) {
      const isExpiredLock = !state.lockedUntil || state.lockedUntil < now;
      if (isExpiredLock && now - state.lastSeenMs > STALE_TTL_MS) {
        records.delete(key);
      }
    }
  }, CLEANUP_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();

  function getKey(req, extraKey = '') {
    const ip = getClientIp(req);
    return extraKey ? `${ip}:${extraKey}` : ip;
  }

  function getState(key) {
    const now = Date.now();
    let state = records.get(key);
    if (!state) {
      state = { attempts: 0, stageIndex: 0, lockedUntil: null, lastSeenMs: now };
      records.set(key, state);
    } else {
      state.lastSeenMs = now;
      if (state.lockedUntil && now >= state.lockedUntil) {
        // Lockout period elapsed; keep stageIndex so next 5 failures escalate (5 -> 15 -> 30)
        state.lockedUntil = null;
        state.attempts = 0;
      }
    }
    return state;
  }

  function checkLockout(req, extraKey = '') {
    const state = getState(getKey(req, extraKey));
    if (state.lockedUntil && Date.now() < state.lockedUntil) {
      const remainingSec = Math.max(1, Math.ceil((state.lockedUntil - Date.now()) / 1000));
      const remainingMin = Math.max(1, Math.ceil(remainingSec / 60));
      return {
        locked: true,
        remainingSec,
        remainingMin,
        stage: state.stageIndex
      };
    }
    return { locked: false, remainingSec: 0, remainingMin: 0, stage: state.stageIndex };
  }

  function recordFailure(req, extraKey = '') {
    const state = getState(getKey(req, extraKey));
    state.attempts += 1;

    if (state.attempts >= maxAttempts) {
      const idx = Math.min(state.stageIndex, stagesMinutes.length - 1);
      const lockoutMinutes = stagesMinutes[idx];
      state.lockedUntil = Date.now() + lockoutMinutes * 60 * 1000;
      state.attempts = 0;
      state.stageIndex = Math.min(state.stageIndex + 1, stagesMinutes.length);
      return {
        locked: true,
        lockoutMinutes,
        remainingAttempts: 0,
        stage: state.stageIndex
      };
    }

    return {
      locked: false,
      lockoutMinutes: 0,
      remainingAttempts: Math.max(0, maxAttempts - state.attempts),
      stage: state.stageIndex
    };
  }

  function recordSuccess(req, extraKey = '') {
    records.delete(getKey(req, extraKey));
  }

  function middleware(req, res, next) {
    if (process.env.NODE_ENV === 'test') return next();
    const status = checkLockout(req);
    if (status.locked) {
      res.setHeader('Retry-After', String(status.remainingSec));
      res.setHeader('X-RateLimit-Scope', `ip-lockout:${name}`);
      return res.status(429).json({
        error: `Too many failed attempts from your IP. Locked for ${status.remainingMin} minute${status.remainingMin > 1 ? 's' : ''} (${status.remainingSec}s remaining).`,
        retryAfterSec: status.remainingSec,
        lockoutStage: status.stage
      });
    }
    return next();
  }

  return {
    middleware,
    checkLockout,
    recordFailure,
    recordSuccess
  };
}

module.exports = {
  getClientIp,
  createTokenBucketMiddleware,
  createEscalatingLockout
};
