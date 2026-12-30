/**
 * Safe Defensive Honeypot / Canary Probe Guard
 * --------------------------------------------
 * Detects and temporarily blocks IPs actively probing for secrets,
 * exploit paths, or decoy internal endpoints.
 *
 * Guarantees:
 * - Zero impact on real users, SEO crawlers, health checks, or webhooks.
 * - Never leaks server details or performs any harmful action.
 * - Bounded 1-hour ban (safe for shared Indian mobile NAT IPs).
 */

const HONEYPOT_BAN_TTL_SEC = 60 * 60; // 1 hour
const MAX_LOCAL_BAN_ENTRIES = 2000;
const localBanMap = new Map();

// Paths no legitimate SecureKaro user, browser, or webhook ever requests
const HONEYPOT_PATHS = new Set([
  '/.env',
  '/.env.local',
  '/.env.production',
  '/.env.backup',
  '/.git/config',
  '/.git/head',
  '/.aws/credentials',
  '/config.php',
  '/wp-config.php',
  '/wp-login.php',
  '/wp-admin',
  '/xmlrpc.php',
  '/phpinfo.php',
  '/phpmyadmin',
  '/server-status',
  '/actuator/env',
  '/api/v1/internal/config',
  '/api/v1/internal/debug',
  '/api/v1/debug/env',
  '/api/v1/admin/export-keys',
  '/api/v1/secrets'
]);

const NEVER_BLOCK_PATHS = [
  '/health',
  '/api/v1/health',
  '/api/v1/whatsapp/webhook',
  '/api/v1/wallet/webhook',
  '/api/v1/shipments/webhook',
  '/api/v1/tracking/webhook'
];

const getClientIp = (req) => {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || 'unknown';
};

const isExemptPath = (cleanPath) =>
  NEVER_BLOCK_PATHS.some((p) => cleanPath === p || cleanPath.startsWith(`${p}/`));

const isHoneypotPath = (cleanPath) => {
  if (HONEYPOT_PATHS.has(cleanPath)) return true;
  if (cleanPath.startsWith('/.env.') || cleanPath.startsWith('/.git/')) return true;
  if (cleanPath.startsWith('/wp-admin/')) return true;
  return false;
};

const createHoneypotGuard = ({ redisClient } = {}) => {
  const isRedisReady = () => Boolean(redisClient && redisClient.status === 'ready');

  const markBanned = async (ip) => {
    const expiresAt = Date.now() + HONEYPOT_BAN_TTL_SEC * 1000;
    if (localBanMap.size >= MAX_LOCAL_BAN_ENTRIES) {
      const now = Date.now();
      for (const [k, exp] of localBanMap) {
        if (now >= exp) localBanMap.delete(k);
      }
      if (localBanMap.size >= MAX_LOCAL_BAN_ENTRIES) localBanMap.clear();
    }
    localBanMap.set(ip, expiresAt);

    if (isRedisReady()) {
      try {
        await redisClient.set(`hp:ban:${ip}`, '1', 'EX', HONEYPOT_BAN_TTL_SEC);
      } catch (_) {}
    }
  };

  const isBanned = async (ip) => {
    const localExp = localBanMap.get(ip);
    if (localExp) {
      if (Date.now() < localExp) return true;
      localBanMap.delete(ip);
    }

    if (isRedisReady()) {
      try {
        const hit = await redisClient.get(`hp:ban:${ip}`);
        if (hit) {
          localBanMap.set(ip, Date.now() + HONEYPOT_BAN_TTL_SEC * 1000);
          return true;
        }
      } catch (_) {}
    }
    return false;
  };

  return async function honeypotGuard(req, res, next) {
    const cleanPath = String(req.path || '').toLowerCase().replace(/\/+$/, '') || '/';
    if (isExemptPath(cleanPath)) return next();

    const ip = getClientIp(req);
    if (!ip || ip === 'unknown' || ip === '127.0.0.1' || ip === '::1') {
      return isHoneypotPath(cleanPath) ? res.status(404).json({ error: 'Not found' }) : next();
    }

    if (isHoneypotPath(cleanPath)) {
      const ua = String(req.headers['user-agent'] || '').slice(0, 120);
      console.warn(`[SECURITY HONEYPOT] Blocked probe ip=${ip} method=${req.method} path=${cleanPath} ua="${ua}"`);
      await markBanned(ip);
      return res.status(404).json({ error: 'Not found' });
    }

    if (await isBanned(ip)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    return next();
  };
};

module.exports = {
  createHoneypotGuard,
  isHoneypotPath,
  isExemptPath
};
