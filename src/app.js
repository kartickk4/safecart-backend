require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { redisClient } = require('./config/redis');

// Helper function to resolve module whether nested in subfolder or flat at root
function loadModule(relSubPath, relRootPath) {
  const p1 = path.resolve(__dirname, relSubPath);
  const p2 = path.resolve(__dirname, relRootPath);
  const p3 = path.resolve(__dirname, '..', relRootPath);
  if (fs.existsSync(p1)) return require(p1);
  if (fs.existsSync(p2)) return require(p2);
  if (fs.existsSync(p3)) return require(p3);
  try { return require(`./${relSubPath}`); } catch {}
  return require(`./${relRootPath}`);
}

let errorHandler;
try {
  errorHandler = loadModule('middleware/error.js', 'error.js').errorHandler;
} catch {
  errorHandler = (err, req, res, next) => {
    console.error(err.stack);
    const isProdErr = process.env.NODE_ENV === 'production';
    const statusCode = res.statusCode !== 200 ? res.statusCode : (err.statusCode || err.status || 500);
    res.status(statusCode).json({
      error: isProdErr ? 'An internal error occurred.' : (err.message || 'Internal Server Error'),
      stack: isProdErr ? undefined : err.stack,
    });
  };
}

// Import routers with dual resolution (subfolder or flat root)
const authRoutes = loadModule('routes/authRoutes.js', 'authRoutes.js');
const profileRoutes = loadModule('routes/profileRoutes.js', 'profileRoutes.js');
const shipmentRoutes = loadModule('routes/shipmentRoutes.js', 'shipmentRoutes.js');
const trackingRoutes = loadModule('routes/trackingRoutes.js', 'trackingRoutes.js');
const claimRoutes = loadModule('routes/claimRoutes.js', 'claimRoutes.js');
const notificationRoutes = loadModule('routes/notificationRoutes.js', 'notificationRoutes.js');
const rewardRoutes = loadModule('routes/rewardRoutes.js', 'rewardRoutes.js');
const walletRoutes = loadModule('routes/walletRoutes.js', 'walletRoutes.js');
const { sanitizeInput } = loadModule('middleware/sanitize.js', 'sanitize.js');
const agentRoutes = loadModule('routes/agentRoutes.js', 'agentRoutes.js');
const adminRoutes = loadModule('routes/adminRoutes.js', 'adminRoutes.js');
const adminTwoFARoutes = loadModule('routes/adminTwoFARoutes.js', 'adminTwoFARoutes.js');
const whatsappRoutes = loadModule('routes/whatsappRoutes.js', 'whatsappRoutes.js');
const uploadRoutes = loadModule('routes/uploadRoutes.js', 'uploadRoutes.js');
const supportRoutes = loadModule('routes/supportRoutes.js', 'supportRoutes.js');
const integrationRoutes = loadModule('routes/integrationRoutes.js', 'integrationRoutes.js');
const { enforcePrivacyHeaders } = loadModule('middleware/cacheMiddleware.js', 'middleware/cacheMiddleware.js');
const { createHoneypotGuard } = loadModule('middleware/honeypotGuard.js', 'middleware/honeypotGuard.js');
const compression = require('compression');
const cookieParser = require('cookie-parser');

const app = express();

// Trust reverse proxy headers (Render, Cloudflare) so client IPs are accurate
app.set('trust proxy', 1);

// Enable Gzip/Brotli compression across all responses (Performance item 09/31)
app.use(compression());

// 0. Request Correlation ID Middleware (X-Request-ID)
app.use((req, res, next) => {
  const incomingId = req.headers['x-request-id'];
  const requestId = (typeof incomingId === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(incomingId.trim()))
    ? incomingId.trim()
    : (crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'));
  
  req.id = requestId;
  res.setHeader('X-Request-ID', requestId);
  next();
});

// Enforce HTTPS in production behind reverse proxies (Render / Cloudflare)
app.use((req, res, next) => {
  if (process.env.NODE_ENV !== 'production') return next();
  const p = req.path || '';
  if (p === '/health' || p === '/api/v1/health') return next();

  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (forwardedProto === 'http') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      const rawHost = String(req.headers.host || '').replace(/[\r\n]/g, '').toLowerCase();
      const hostname = rawHost.split(':')[0];
      const allowedHosts = new Set([
        'securekaro.in',
        'www.securekaro.in',
        'api.securekaro.in',
        '127.0.0.1',
        'localhost',
        ...(process.env.RENDER_EXTERNAL_HOSTNAME ? [process.env.RENDER_EXTERNAL_HOSTNAME.toLowerCase()] : [])
      ]);
      const safeHost = allowedHosts.has(hostname) || hostname.endsWith('.securekaro.in')
        ? rawHost
        : (process.env.RENDER_EXTERNAL_HOSTNAME || 'api.securekaro.in');
      return res.redirect(301, `https://${safeHost}${req.originalUrl}`);
    }
    return res.status(403).json({ error: 'HTTPS is required in production.' });
  }
  return next();
});

// Apply Privacy & Anti-Cache Headers across sensitive routes
app.use(enforcePrivacyHeaders);

// 1. Security Headers Middleware (Helmet Hardening)
const isProd = process.env.NODE_ENV === 'production';

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // SECURITY: 'unsafe-inline' removed — use nonces/hashes in production
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"], // unsafe-inline needed for Tailwind CSS in-browser
      imgSrc: ["'self'", "data:", "https:", "https://i.ibb.co"],
      connectSrc: [
        "'self'",
        "https:",
        ...(isProd ? [] : ["http://localhost:*", "http://127.0.0.1:*"])
      ],
      fontSrc: ["'self'", "https://fonts.googleapis.com", "https://fonts.gstatic.com"],
      objectSrc: ["'none'"],
      ...(isProd ? { 'upgrade-insecure-requests': [] } : {})
    }
  },
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false,
  crossOriginResourcePolicy: { policy: "cross-origin" },
  dnsPrefetchControl: { allow: false },
  frameguard: { action: "deny" },
  hidePoweredBy: true,
  hsts: { maxAge: 31536000, includeSubDomains: true, preload: true },
  ieNoOpen: true,
  noSniff: true,
  originAgentCluster: true,
  permittedCrossDomainPolicies: { permittedPolicies: "none" },
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  xssFilter: true
}));

// 2. Strict CORS Security Policy
// SECURITY: In production, unencrypted HTTP and localhost origins are strictly stripped
const rawOrigins = process.env.FRONTEND_URL 
  ? process.env.FRONTEND_URL.split(',').map(url => url.trim()).filter(Boolean)
  : ['http://localhost:3000', 'http://localhost:3001', 'http://localhost:5173'];

const allowedOrigins = isProd
  ? rawOrigins.filter(url => url.startsWith('https://') && !url.includes('localhost') && !url.includes('127.0.0.1'))
  : rawOrigins;

const isOriginAllowed = (origin) => {
  if (!origin) return true;
  if (allowedOrigins.includes('*')) return false;
  if (
    origin === 'https://localhost' ||
    (!isProd && origin === 'http://localhost') ||
    origin.startsWith('capacitor://') ||
    origin.startsWith('ionic://')
  ) {
    return true;
  }
  const isExactSecureKaro = /^https:\/\/([a-zA-Z0-9-]+\.)?securekaro\.in$/.test(origin);
  const isAllowedProjectOrigin = [
    'https://safecart-frontend.pages.dev',
    'https://securekaro-frontend.pages.dev',
    'https://safecart-frontend.onrender.com',
    'https://securekaro-frontend.onrender.com'
  ].includes(origin);
  const isConfiguredFrontend = allowedOrigins.includes(origin);
  if (allowedOrigins.includes(origin) || isExactSecureKaro || isAllowedProjectOrigin || isConfiguredFrontend) {
    return true;
  }
  if (!isProd) {
    if (
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ||
      /^https?:\/\/(192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+)(:\d+)?$/.test(origin)
    ) {
      return true;
    }
  }
  return false;
};

const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin (such as mobile native apps, curl, server-to-server)
    if (!origin) {
      return callback(null, true);
    }

    // Always block wildcard (*) in origins list
    if (allowedOrigins.includes('*')) {
      console.error('[SECURITY] Wildcard (*) detected in FRONTEND_URL — blocking all requests.');
      return callback(new Error('Invalid CORS configuration'));
    }

    if (isOriginAllowed(origin)) {
      return callback(null, true);
    }

    return callback(new Error('Not allowed by CORS security policy'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'X-Request-ID',
    'X-Active-Role',
    'x-active-role',
    'X-Idempotency-Key',
    'x-idempotency-key',
    'X-2FA-Token',
    'x-2fa-token',
    'Accept',
    'Cache-Control',
    'Pragma'
  ],
  exposedHeaders: ['X-Request-ID', 'X-Total-Count', 'X-Total-Pages', 'X-Current-Page', 'X-Per-Page'],
  maxAge: 86400 // Cache preflight for 24h to reduce OPTIONS requests
};

app.use(cors(corsOptions));

// Defensive Honeypot / Canary Probe Guard (blocks exploit/secret scanners for 1h, safe for users & webhooks)
app.use(createHoneypotGuard({ redisClient }));

// CSRF Origin Guard for cookie-authenticated mutations when sameSite: 'none' cookies are used without Bearer token
app.use((req, res, next) => {
  const method = (req.method || 'GET').toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return next();

  const authHeader = String(req.headers.authorization || '');
  if (authHeader.startsWith('Bearer ')) return next();

  const cookieHeader = String(req.headers.cookie || '');
  if (!/(?:^|;\s*)(?:token|securekaro_token)=/.test(cookieHeader)) return next();

  const p = req.path || '';
  if (
    p === '/api/v1/shipments/webhook/payment' ||
    p === '/api/v1/wallet/webhook' ||
    p.startsWith('/api/v1/whatsapp/webhook') ||
    p.startsWith('/api/v1/webhooks')
  ) {
    return next();
  }

  let sourceOrigin = req.headers.origin;
  if (!sourceOrigin && req.headers.referer) {
    try {
      sourceOrigin = new URL(req.headers.referer).origin;
    } catch (_) {
      sourceOrigin = null;
    }
  }

  if (sourceOrigin) {
    if (!isOriginAllowed(sourceOrigin)) {
      return res.status(403).json({ error: 'Cross-site request blocked by CSRF origin check.' });
    }
    return next();
  }

  if (isProd) {
    return res.status(403).json({ error: 'Missing Origin or Referer for cookie-authenticated mutation.' });
  }
  return next();
});

// Optional WAF Origin-Lock: when WAF_SHARED_SECRET is set, reject direct origin bypasses
app.use((req, res, next) => {
  const expectedSecret = process.env.WAF_SHARED_SECRET;
  if (!expectedSecret) return next();
  const p = req.path || '';
  if (
    p === '/health' ||
    p === '/api/v1/health' ||
    p === '/api/v1/shipments/webhook/payment' ||
    p === '/api/v1/wallet/webhook' ||
    p.startsWith('/api/v1/whatsapp/webhook')
  ) {
    return next();
  }
  const provided = String(req.headers['x-waf-secret'] || '');
  if (
    provided.length !== expectedSecret.length ||
    !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expectedSecret))
  ) {
    return res.status(403).json({ error: 'Direct origin access forbidden.' });
  }
  return next();
});

// 3. Global Rate Limiting Middleware & Real Client IP Resolution
const isLoadTestRequest = () => {
  return process.env.NODE_ENV === 'test';
};

const { getClientIp } = loadModule('middleware/ipRateLimiter.js', 'ipRateLimiter.js');

const rateLimitKeyGenerator = (req) => {
  // Strictly server-side, per-IP rate limiting (counted separately for every IP)
  return getClientIp(req);
};

const shouldSkipRateLimit = (req) => {
  if (isLoadTestRequest()) return true;
  const p = req.path || req.originalUrl || '';
  // Exempt health checks, uptime pings, and payment/messaging webhook notifications from rate limits
  if (
    p === '/health' ||
    p === '/api/v1/health' ||
    p === '/api/v1/network-info' ||
    p === '/api/v1/shipments/webhook/payment' ||
    p === '/api/v1/wallet/webhook' ||
    p.startsWith('/api/v1/whatsapp/webhook')
  ) {
    return true;
  }
  return false;
};

const createRedisLimiterStore = (prefix) => {
  if (redisClient) {
    try {
      return new RedisStore({
        sendCommand: (...args) => redisClient.call(...args),
        prefix: `rl:${prefix}:`
      });
    } catch (e) {
      console.warn(`[RATE LIMITER] RedisStore fallback to memory for ${prefix}:`, e.message);
    }
  }
  return undefined;
};

// Generous production global rate limiter (3,000 requests per 15 min per client/user)
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3000,
  message: { error: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKeyGenerator,
  validate: { keyGeneratorIpFallback: false },
  store: createRedisLimiterStore('global'),
  skip: shouldSkipRateLimit
});

app.use('/api/', globalLimiter);

// Standard Body Parser Middlewares
// Allow up to 15mb only on media/parcel-photo endpoints; cap all other JSON/form routes at 1mb (LPDoS protection)
const preserveRawBody = (req, res, buf) => {
  // Preserve raw body buffer for HMAC-SHA256 webhook signatures
  req.rawBody = buf;
};
const MEDIA_UPLOAD_PREFIXES = [
  '/api/v1/upload',
  '/api/v1/uploads',
  '/api/v1/claims',
  '/api/v1/shipments',
  '/api/v1/returns',
  '/api/v1/agent'
];
app.use(MEDIA_UPLOAD_PREFIXES, express.json({ limit: '15mb', verify: preserveRawBody }));
app.use(MEDIA_UPLOAD_PREFIXES, express.urlencoded({ extended: true, limit: '15mb' }));
app.use(express.json({ limit: '1mb', verify: preserveRawBody }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(cookieParser());

// Apply global sanitization middleware to prevent NoSQL query injections
app.use(sanitizeInput);

// Basic Welcome & Healthcheck API
app.get('/', (req, res) => {
  res.json({
    message: 'Welcome to the SecureKaro Courier Logistics & Shipping Services!',
    status: 'online',
    health: '/health'
  });
});

app.get('/api/v1/health', (req, res) => res.status(200).json({ status: 'healthy', timestamp: new Date().toISOString() }));

app.get('/health', (req, res) => {
  const dbStatusMap = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting'
  };
  const dbState = mongoose.connection ? (dbStatusMap[mongoose.connection.readyState] || 'unknown') : 'uninitialized';
  const isHealthy = dbState === 'connected';

  // SECURITY: In production, return minimal info — no internal details exposed
  const responseBody = {
    status: isHealthy ? 'healthy' : 'degraded',
    timestamp: new Date().toISOString()
  };

  if (!isProd) {
    responseBody.database = dbState;
    responseBody.uptime = Math.floor(process.uptime());
    responseBody.service = 'securekaro-backend';
  }

  res.status(isHealthy ? 200 : 503).json(responseBody);
});

// Network information endpoint for mobile scanning over Wi-Fi
const os = require('os');
const getActiveLocalIp = () => {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('127.')) {
        return net.address;
      }
    }
  }
  return '192.168.237.115';
};

// SECURITY: Network info endpoint disabled in production — internal IP disclosure
app.get(['/api/v1/network-info', '/network-info'], (req, res) => {
  if (isProd) {
    return res.status(404).json({ error: 'Not found.' });
  }
  const localIp = getActiveLocalIp();
  const backendPort = process.env.PORT || 5001;
  res.json({
    localIp,
    frontendPort: 3001,
    backendPort,
    frontendNetworkUrl: `http://${localIp}:3001`,
    backendNetworkUrl: `http://${localIp}:${backendPort}/api/v1`
  });
});

// Auth-specific strict rate limiter backed by central Redis
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40, // 40 failed attempts per 15 mins to defeat brute-force
  message: { error: 'Too many authentication attempts. Please try again after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: getClientIp,
  validate: { keyGeneratorIpFallback: false },
  store: createRedisLimiterStore('auth'),
  skipSuccessfulRequests: true,
  skip: shouldSkipRateLimit
});

// AI Agent rate limiter — 60 messages per minute per active user/IP
const agentLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { error: 'Too many agent requests. Please slow down a moment.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKeyGenerator,
  validate: { keyGeneratorIpFallback: false },
  store: createRedisLimiterStore('agent'),
  skip: shouldSkipRateLimit
});

// Strict OTP / Password Reset / 2FA limiter (counts ALL requests including 200 OK to prevent SMS/email/TOTP bombing)
const otpStrictLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 12,
  message: { error: 'Too many OTP or verification requests. Please try again after 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: getClientIp,
  validate: { keyGeneratorIpFallback: false },
  store: createRedisLimiterStore('otp_strict'),
  skip: shouldSkipRateLimit
});

// Custom obscured Admin routes (never expose predictable /admin or /api/v1/admin paths)
const ADMIN_API_PATH = process.env.ADMIN_API_PATH || '/api/v1/sk-ops-console-9x';
const ADMIN_2FA_API_PATH = process.env.ADMIN_2FA_API_PATH || '/api/v1/auth/sk-ops-console-9x/2fa';

// App Router Declarations (Standard v1 prefix)
app.use('/api/v1/auth/send-otp', otpStrictLimiter);
app.use('/api/v1/auth/send-email-otp', otpStrictLimiter);
app.use('/api/v1/auth/forgot-password', otpStrictLimiter);
app.use(ADMIN_2FA_API_PATH, otpStrictLimiter, adminTwoFARoutes);
app.use('/api/v1/auth', authLimiter, authRoutes);
app.use('/api/v1/profile', profileRoutes);
app.use('/api/v1/shipments', shipmentRoutes);
app.use('/api/v1/tracking', trackingRoutes);
app.use('/api/v1/claims', claimRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/rewards', rewardRoutes);
app.use('/api/v1/wallet', walletRoutes);
app.use('/api/v1/agent', agentLimiter, agentRoutes);
app.use(ADMIN_API_PATH, adminRoutes);
app.use('/api/v1/whatsapp', whatsappRoutes);
app.use('/api/v1/upload', uploadRoutes);
app.use('/api/v1/support', supportRoutes);
app.use('/api/v1/integrations', integrationRoutes);

// Backward-compatibility and direct-route aliases (prevents 404 if /api/v1 is omitted)
app.use('/auth/send-otp', otpStrictLimiter);
app.use('/auth/send-email-otp', otpStrictLimiter);
app.use('/auth/forgot-password', otpStrictLimiter);
app.use('/auth', globalLimiter, authLimiter, authRoutes);
app.use('/profile', globalLimiter, profileRoutes);
app.use('/shipments', globalLimiter, shipmentRoutes);
app.use('/tracking', globalLimiter, trackingRoutes);
app.use('/claims', globalLimiter, claimRoutes);
app.use('/notifications', globalLimiter, notificationRoutes);
app.use('/rewards', globalLimiter, rewardRoutes);
app.use('/wallet', globalLimiter, walletRoutes);
app.use('/support', globalLimiter, supportRoutes);
app.use('/agent', globalLimiter, agentLimiter, agentRoutes);
app.use('/upload', globalLimiter, uploadRoutes);

app.use(errorHandler);

module.exports = app;
