const jwt = require('jsonwebtoken');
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

const User = loadMod('models', 'User');

// SECURITY: JWT_SECRET MUST be provided via environment variable.
// A missing or weak secret is a critical vulnerability.
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('CRITICAL SECURITY ERROR: JWT_SECRET environment variable is not set. Server will not authenticate requests.');
}

const isGooglePhoneVerificationPending = (user, decoded = {}) => {
  if (!user) return false;
  const isGoogleUser =
    decoded.scope === 'phone_verification' ||
    decoded.phoneVerificationPending === true ||
    user.authProvider === 'google' ||
    (Boolean(user.googleId) && !user.phone);
  return isGoogleUser && (!user.phone || user.isPhoneVerified !== true);
};

const protect = async (req, res, next) => {
  if (!JWT_SECRET) {
    return res.status(500).json({ error: 'Server misconfiguration: authentication service unavailable.' });
  }

  let token = (req.cookies && (req.cookies.token || req.cookies.securekaro_token));

  if (
    (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) ||
    token
  ) {
    try {
      if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
        token = req.headers.authorization.split(' ')[1];
      }
      const decoded = jwt.verify(token, JWT_SECRET, {
        algorithms: ['HS256'],
        issuer: 'securekaro-api',
        audience: 'securekaro-app'
      });

      req.user = await User.findById(decoded.id).select('-passwordHash');

      if (!req.user) {
        return res.status(401).json({ error: 'Not authorized, user not found' });
      }

      // Check token version for instant session revocation (password reset, logout, compromise)
      const currentTokenVersion = req.user.tokenVersion || 0;
      if ((decoded.tokenVersion ?? 0) !== currentTokenVersion) {
        return res.status(401).json({ error: 'Session invalidated. Please log in again.' });
      }

      // Check if user is suspended (match clean path without query string to prevent ?/profile bypass)
      if (req.user.isSuspended) {
        const cleanPath = (req.originalUrl || req.path || '').split('?')[0].replace(/\/+$/, '');
        const allowedPaths = ['/profile', '/auth/me', '/auth/switch-role'];
        const isAllowed = allowedPaths.some(p => cleanPath === p || cleanPath === `/api/v1${p}`);
        if (!isAllowed) {
          return res.status(403).json({
            error: 'Your account has been suspended. Please contact support@securekaro.in.',
            isSuspended: true,
            suspendedAt: req.user.suspendedAt
          });
        }
      }

      // Enforce phone verification for Google-signup users before accessing dashboard/protected APIs
      if (isGooglePhoneVerificationPending(req.user, decoded)) {
        const cleanPath = (req.originalUrl || req.path || '').split('?')[0].replace(/\/+$/, '');
        const method = (req.method || 'GET').toUpperCase();
        const isGetAllowed = method === 'GET' && [
          '/profile',
          '/api/v1/profile',
          '/auth/me',
          '/api/v1/auth/me'
        ].includes(cleanPath);
        const isPostAllowed = (!req.method || method === 'POST') && [
          '/profile/send-phone-otp',
          '/api/v1/profile/send-phone-otp',
          '/profile/verify-phone-otp',
          '/api/v1/profile/verify-phone-otp',
          '/auth/send-otp',
          '/api/v1/auth/send-otp',
          '/auth/verify-otp',
          '/api/v1/auth/verify-otp',
          '/auth/logout',
          '/api/v1/auth/logout'
        ].includes(cleanPath);
        if (!isGetAllowed && !isPostAllowed) {
          return res.status(403).json({
            error: 'Phone verification is required to complete signup.',
            requiresPhoneVerification: true
          });
        }
      }

      return next();
    } catch (error) {
      // SECURITY: Do NOT log the token value itself
      console.error('JWT verification error:', error.name);
      if (error.name === 'TokenExpiredError') {
        return res.status(401).json({ error: 'Session expired. Please log in again.' });
      }
      return res.status(401).json({ error: 'Not authorized, invalid token.' });
    }
  }

  if (!token) {
    return res.status(401).json({ error: 'Not authorized, no token provided.' });
  }
};

const optionalAuth = async (req, res, next) => {
  if (!JWT_SECRET) return next();

  let token = (req.cookies && (req.cookies.token || req.cookies.securekaro_token));

  if (
    (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) ||
    token
  ) {
    try {
      if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
        token = req.headers.authorization.split(' ')[1];
      }
      const decoded = jwt.verify(token, JWT_SECRET, {
        algorithms: ['HS256'],
        issuer: 'securekaro-api',
        audience: 'securekaro-app'
      });
      const user = await User.findById(decoded.id).select('-passwordHash');
      if (
        user &&
        !user.isSuspended &&
        !isGooglePhoneVerificationPending(user, decoded) &&
        (decoded.tokenVersion ?? 0) === (user.tokenVersion || 0)
      ) {
        req.user = user;
      }
    } catch (_) {
      // Ignored for optional auth
    }
  }
  return next();
};

const admin = (req, res, next) => {
  // SECURITY: Admin privileges must be confirmed from database records.
  // Supports dual-role accounts where role is 'Supplier'/'Receiver' but user has isAdmin=true or adminRole assigned.
  const isSuperAdminEmail = req.user?.email && req.user?.isEmailVerified === true && (
    (process.env.ADMIN_EMAIL && req.user.email.toLowerCase().trim() === process.env.ADMIN_EMAIL.toLowerCase().trim()) ||
    (process.env.SUPER_ADMIN_EMAIL && req.user.email.toLowerCase().trim() === process.env.SUPER_ADMIN_EMAIL.toLowerCase().trim())
  );

  const hasAdminPrivileges = req.user && (
    req.user.role === 'Admin' ||
    req.user.role === 'super_admin' ||
    req.user.isAdmin === true ||
    Boolean(req.user.adminRole) ||
    isSuperAdminEmail
  );

  if (hasAdminPrivileges) {
    req.user.isAdmin = true;
    if (!req.user.adminRole) {
      req.user.adminRole = (isSuperAdminEmail || req.user.role === 'super_admin') ? 'super_admin' : 'support_admin';
    }
    return next();
  }

  const { logSecurityEvent } = require('../utils/securityMonitor');
  logSecurityEvent({
    event: 'UNAUTHORIZED_ADMIN_ACCESS',
    severity: 'high',
    req
  });
  return res.status(403).json({ error: 'Access denied: Requires administrative privileges.' });
};

// ─── 2FA Middleware (Admin Only) ──────────────────────────────────────────────
// Place AFTER protect + admin. If 2FA is enabled, the admin must have already
// verified a TOTP code in this request cycle (flag set by twoFAController.verify).
// For non-2FA-enabled admins it passes through transparently.
//
// HOW IT WORKS PER REQUEST:
//   1. Admin logs in → gets JWT (normal flow)
//   2. Admin hits POST /api/v1/auth/admin/2fa/verify with 6-digit TOTP code
//   3. Server validates TOTP → returns a short-lived "2fa-session" token
//   4. Admin sends BOTH Bearer JWT + X-2FA-Token header on sensitive admin calls
//   5. requireAdmin2FA validates the 2fa-session token from the header
const requireAdmin2FA = async (req, res, next) => {
  // Enforce mandatory 2FA enrollment in production (or when ENFORCE_ADMIN_2FA=true)
  if (!req.user.is2FAEnabled) {
    if (process.env.NODE_ENV === 'production' || process.env.ENFORCE_ADMIN_2FA === 'true') {
      return res.status(403).json({
        error: 'Admin 2FA setup is mandatory before accessing administrative endpoints.',
        require2FASetup: true
      });
    }
    return next();
  }

  // Check for X-2FA-Token header
  const twoFAToken = req.headers['x-2fa-token'];
  if (!twoFAToken) {
    return res.status(403).json({
      error: '2FA required. Please verify your TOTP code.',
      require2FA: true
    });
  }

  // Validate the 2FA session token (signed with JWT_SECRET + totp suffix)
  try {
    const decoded = jwt.verify(twoFAToken, JWT_SECRET + '_2fa', {
      algorithms: ['HS256'],
      issuer: 'securekaro-api',
      audience: 'securekaro-app'
    });
    // Must be a 2fa_session token belonging to the same user and current tokenVersion
    if (
      decoded.type !== '2fa_session' ||
      decoded.id !== req.user._id.toString() ||
      (decoded.tokenVersion ?? 0) !== (req.user.tokenVersion || 0)
    ) {
      const { logSecurityEvent } = require('../utils/securityMonitor');
      logSecurityEvent({ event: 'INVALID_2FA_TOKEN_MISMATCH', severity: 'high', req });
      return res.status(403).json({ error: '2FA token does not match session user.' });
    }
    // All good — attach 2FA info and continue
    req.user.twoFAVerified = true;
    return next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(403).json({
        error: '2FA session expired. Please re-verify your TOTP code.',
        require2FA: true
      });
    }
    const { logSecurityEvent } = require('../utils/securityMonitor');
    logSecurityEvent({ event: 'INVALID_2FA_TOKEN', severity: 'high', req });
    return res.status(403).json({ error: 'Invalid 2FA token.' });
  }
};

module.exports = { protect, optionalAuth, admin, requireAdmin2FA };
