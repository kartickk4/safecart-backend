const logger = require('./logger');

const SENSITIVE_KEYS = new Set([
  'password', 'passwordhash', 'newpassword', 'otp', 'code',
  'token', 'accesstoken', 'refreshtoken', 'jwt', 'secret',
  'totpsecret', 'authorization', 'cookie', 'apikey', 'privatekey',
  'accountnumber', 'upiid', 'ifsc', 'ifsccode'
]);

function sanitizeDetails(obj) {
  if (!obj || typeof obj !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEYS.has(String(k).toLowerCase())) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeDetails(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Emit structured security monitoring event via Pino (automatically redacted & JSON-structured for log drains/alerts).
 */
function logSecurityEvent({ event, severity = 'medium', userId = null, req = null, details = {} }) {
  try {
    const ip = req
      ? (String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || '')
      : '';
    const payload = {
      securityEvent: true,
      event: String(event || 'UNKNOWN_SECURITY_EVENT'),
      severity,
      userId: userId ? String(userId) : (req?.user?._id ? String(req.user._id) : null),
      ip,
      method: req?.method || null,
      path: req?.path || req?.originalUrl || null,
      requestId: req?.id || null,
      details: sanitizeDetails(details)
    };

    if (severity === 'critical' || severity === 'high') {
      logger.warn(payload, `[SECURITY ALERT] ${payload.event}`);
    } else {
      logger.info(payload, `[SECURITY EVENT] ${payload.event}`);
    }
  } catch (_) {
    // Never break request flow on telemetry error
  }
}

module.exports = { logSecurityEvent, sanitizeDetails };
