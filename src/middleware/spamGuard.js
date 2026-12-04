/**
 * Lightweight anti-spam middleware for public endpoints:
 * 1. Honeypot trap (`_hp_field` / `website_hp`): rejects automated bots that fill hidden fields.
 * 2. Optional Cloudflare Turnstile verification when `TURNSTILE_SECRET_KEY` is configured.
 */

const HONEYPOT_FIELDS = ['_hp_field', 'website_hp'];

async function verifyTurnstileToken(token, remoteIp) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return { ok: true };
  if (!token || typeof token !== 'string') {
    return { ok: false, error: 'Verification challenge is required.' };
  }

  try {
    const body = new URLSearchParams({
      secret,
      response: token.trim(),
      ...(remoteIp ? { remoteip: remoteIp } : {})
    });
    const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
    if (!resp.ok) {
      return { ok: false, error: 'Verification service unavailable. Please try again.' };
    }
    const data = await resp.json();
    if (!data?.success) {
      return { ok: false, error: 'Spam verification failed. Please refresh and try again.' };
    }
    return { ok: true };
  } catch {
    return { ok: false, error: 'Verification failed. Please try again.' };
  }
}

function spamGuard(options = {}) {
  const requireTurnstile = options.requireTurnstile ?? Boolean(process.env.TURNSTILE_SECRET_KEY);

  return async (req, res, next) => {
    try {
      if (req.body && typeof req.body === 'object') {
        for (const field of HONEYPOT_FIELDS) {
          const val = req.body[field];
          if (typeof val === 'string' && val.trim().length > 0) {
            return res.status(400).json({ error: 'Invalid form submission.' });
          }
          if (Object.prototype.hasOwnProperty.call(req.body, field)) {
            delete req.body[field];
          }
        }
      }

      if (requireTurnstile && process.env.TURNSTILE_SECRET_KEY) {
        const token =
          req.body?.['cf-turnstile-response'] ||
          req.body?.turnstileToken ||
          req.headers['cf-turnstile-response'];
        const check = await verifyTurnstileToken(token, req.ip);
        if (!check.ok) {
          return res.status(400).json({ error: check.error });
        }
      }

      if (req.body && typeof req.body === 'object') {
        delete req.body['cf-turnstile-response'];
        delete req.body.turnstileToken;
      }

      return next();
    } catch {
      return res.status(400).json({ error: 'Invalid request.' });
    }
  };
}

module.exports = { spamGuard, verifyTurnstileToken, HONEYPOT_FIELDS };
