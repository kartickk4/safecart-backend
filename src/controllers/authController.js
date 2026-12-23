let _ipLockout = null;
const setIpLockout = (lockout) => { _ipLockout = lockout; };

const setAuthCookie = (res, token) => {
  if (!res || !token) return;
  try {
    res.cookie('token', token, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });
  } catch (_) { }
};

// M-07: Validate Pro subscription is currently active before inheriting across roles
const isProSubscriptionActive = (u) => {
  if (!u || !u.isPro) return false;
  if (!u.proUpgradedAt) return false;
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
  return (Date.now() - new Date(u.proUpgradedAt).getTime()) < thirtyDaysMs;
};

/**
 * Syncs verified KYC status (Instant or Full) from a verified sibling account
 * sharing the same verified email or verified phone so dual-role/multi-device logins
 * stay consistent without copying unique PAN/Aadhaar hashes.
 */
async function syncVerifiedKycFromSibling(user) {
  if (!user) return false;
  const alreadyFull = user.kycTier === 'full' || user.kycFullStatus === 'approved';
  const alreadyInstant = user.kycStatus === 'verified' || user.kycTier === 'instant';
  if (alreadyFull) return false;

  const identityFilters = [];
  if (user.isEmailVerified === true && user.email) {
    identityFilters.push({ email: user.email.toLowerCase().trim(), isEmailVerified: true });
  }
  if (user.isPhoneVerified === true && user.phone) {
    const clean10 = String(user.phone).replace(/\D/g, '').slice(-10);
    if (clean10.length === 10) {
      identityFilters.push({
        phone: { $in: [clean10, `+91${clean10}`, `91${clean10}`, user.phone.trim()] },
        isPhoneVerified: true
      });
    }
  }
  if (identityFilters.length === 0) return false;

  const kycSibling = await User.findOne({
    _id: { $ne: user._id },
    $or: identityFilters,
    $and: [
      {
        $or: [
          { kycStatus: 'verified' },
          { kycTier: { $in: ['instant', 'full'] } },
          { kycFullStatus: 'approved' }
        ]
      }
    ]
  }).sort({ kycFullApprovedAt: -1, kycVerifiedAt: -1 });

  if (!kycSibling) return false;

  let changed = false;
  const sibFull = kycSibling.kycTier === 'full' || kycSibling.kycFullStatus === 'approved';
  const sibInstant = kycSibling.kycStatus === 'verified' || kycSibling.kycTier === 'instant' || sibFull;

  if (sibInstant && !alreadyInstant) {
    user.kycStatus = 'verified';
    user.kycTier = sibFull ? 'full' : 'instant';
    user.kycVerifiedName = user.kycVerifiedName || kycSibling.kycVerifiedName || '';
    user.kycPanMasked = user.kycPanMasked || kycSibling.kycPanMasked || '';
    user.kycAadhaarLast4 = user.kycAadhaarLast4 || kycSibling.kycAadhaarLast4 || '';
    user.kycVerifiedAt = user.kycVerifiedAt || kycSibling.kycVerifiedAt || new Date();
    changed = true;
  }
  if (sibFull && !alreadyFull) {
    user.kycTier = 'full';
    user.kycFullStatus = 'approved';
    user.kycFullApprovedAt = user.kycFullApprovedAt || kycSibling.kycFullApprovedAt || new Date();
    changed = true;
  }
  if (changed) {
    await user.save();
  }
  return changed;
}
// M-02: Mask sensitive financial identifiers in standard user responses
const maskBankDetails = (bd) => {
  if (!bd) return {};
  const masked = typeof bd.toObject === 'function' ? bd.toObject() : { ...bd };
  if (masked.accountNumber && typeof masked.accountNumber === 'string') {
    const acc = masked.accountNumber.trim();
    masked.accountNumber = acc.length > 4 ? 'X'.repeat(Math.max(0, acc.length - 4)) + acc.slice(-4) : acc;
  }
  if (masked.upiId && typeof masked.upiId === 'string' && masked.upiId.includes('@')) {
    const parts = masked.upiId.split('@');
    const name = parts[0];
    const maskedName = name.length > 2 ? name[0] + '*'.repeat(Math.max(0, name.length - 2)) + name.slice(-1) : name;
    masked.upiId = `${maskedName}@${parts[1]}`;
  }
  return masked;
};

// DPDP Act, 2023 Statutory Consent helpers (shared across email, OTP, and Google registration)
const hasDpdpConsent = (body = {}) => {
  const singleBoxConsent = Boolean(body.agreedToDpdpConsent);
  const termsAndPrivacyConsent = singleBoxConsent || Boolean(body.termsAndPrivacyConsent || body.agreedToTerms);
  const logisticsProcessingConsent = singleBoxConsent || Boolean(body.logisticsProcessingConsent || body.consentLogistics);
  return termsAndPrivacyConsent && logisticsProcessingConsent;
};

const buildConsentRecord = (req) => {
  const clientIp = (
    req.headers['cf-connecting-ip'] ||
    (typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'].split(',')[0].trim() : null) ||
    req.ip ||
    req.socket?.remoteAddress ||
    ''
  );
  const clientUserAgent = (req.headers['user-agent'] || '').slice(0, 300);
  return {
    consentVersion: 'DPDP-2023-v1.0',
    agreedAt: new Date(),
    is18Plus: true,
    termsAndPrivacyConsent: true,
    logisticsProcessingConsent: true,
    ipAddress: clientIp,
    userAgent: clientUserAgent
  };
};
const OTP_TTL_MS = 3 * 60 * 1000;
const isOtpExpired = (otpDoc) => {
  if (!otpDoc || !otpDoc.createdAt) return true;
  return (Date.now() - new Date(otpDoc.createdAt).getTime()) > OTP_TTL_MS;
};
const emailOtpCooldowns = new Map();
const checkEmailOtpCooldown = async (key) => {
  try {
    const { redisClient, isConnected } = require('../config/redis');
    if (redisClient && isConnected()) {
      const redisKey = `otp_cooldown:${key}`;
      const acquired = await redisClient.set(redisKey, '1', 'EX', 60, 'NX');
      if (!acquired) {
        const ttl = await redisClient.ttl(redisKey);
        return ttl > 0 ? ttl : 60;
      }
      return 0;
    }
  } catch (_) { }

  const now = Date.now();
  const prev = emailOtpCooldowns.get(key);
  if (prev && (now - prev) < 60 * 1000) {
    return Math.ceil((60 * 1000 - (now - prev)) / 1000);
  }
  if (emailOtpCooldowns.size > 5000) {
    for (const [k, ts] of emailOtpCooldowns) {
      if (now - ts >= 60 * 1000) emailOtpCooldowns.delete(k);
    }
  }
  emailOtpCooldowns.set(key, now);
  return 0;
};
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const axios = require('axios');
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
  try { return require(`../${type}/${name}`); } catch { }
  return require(`./${name}`);
}

const User = loadMod('models', 'User');
const Otp = loadMod('models', 'Otp');
const smsService = loadMod('services', 'smsService');
const { validateIndianMobile, checkAndRecordSmsQuota } = loadMod('utils', 'smsPumpingGuard');
const emailVerifierService = loadMod('services', 'emailVerifierService');
const emailService = loadMod('services', 'emailService');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error('CRITICAL SECURITY ERROR: JWT_SECRET environment variable is not defined.');
}

// Helper: Generate Access Token (7 days) with tokenVersion for instant revocation
const generateAccessToken = (userOrId, tokenVersion = 0) => {
  let id = userOrId;
  let version = tokenVersion;
  if (userOrId && typeof userOrId === 'object' && userOrId._id) {
    id = userOrId._id;
    version = userOrId.tokenVersion !== undefined ? userOrId.tokenVersion : 0;
  }
  return jwt.sign({ id, tokenVersion: version }, JWT_SECRET, {
    expiresIn: '7d',
    algorithm: 'HS256',
    issuer: 'securekaro-api',
    audience: 'securekaro-app'
  });
};

// Helper: Generate short-lived scoped token for Google-signup users pending phone verification
const generatePhoneVerificationToken = (userOrId, tokenVersion = 0) => {
  let id = userOrId;
  let version = tokenVersion;
  if (userOrId && typeof userOrId === 'object' && userOrId._id) {
    id = userOrId._id;
    version = userOrId.tokenVersion !== undefined ? userOrId.tokenVersion : 0;
  }
  return jwt.sign({ id, tokenVersion: version, scope: 'phone_verification', phoneVerificationPending: true }, JWT_SECRET, {
    expiresIn: '1h',
    algorithm: 'HS256',
    issuer: 'securekaro-api',
    audience: 'securekaro-app'
  });
};

const isGooglePhoneVerificationPending = (user) => {
  if (!user) return false;
  const isGoogleUser = user.authProvider === 'google' || (Boolean(user.googleId) && !user.phone);
  return isGoogleUser && (!user.phone || user.isPhoneVerified !== true);
};

// Helper: Generate unique referral code in format SK-XXXXX
const generateReferralCode = async () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // No O/0/1/I confusion
  let code, exists;
  do {
    const suffix = Array.from({ length: 5 }, () => chars[crypto.randomInt(0, chars.length)]).join('');
    code = `SK-${suffix}`;
    exists = await User.findOne({ referralCode: code });
  } while (exists);
  return code;
};

const hasUserSetPassword = (user) => {
  if (!user) return false;
  if (user.passwordSetByUser === true) return true;
  if (user.authProvider === 'google' || user.authProvider === 'phone_otp' || Boolean(user.googleId)) return false;
  if (user.passwordHash) return true;
  return user.authProvider === 'local';
};

// Helper: Format standardized user response with all profile & Pro subscription fields
const formatUserResponse = (user, activeRole = null) => {
  return {
    id: user._id,
    _id: user._id,
    email: user.email,
    phone: user.phone,
    fullName: user.fullName,
    avatarUrl: user.avatarUrl,
    role: user.role,
    activeRole: activeRole || user.role,
    isPro: Boolean(user.isPro),
    proPlan: user.proPlan || (user.isPro ? 'Pro' : 'Standard'),
    proUpgradedAt: user.proUpgradedAt || null,
    bankDetails: maskBankDetails(user.bankDetails),
    walletBalance: user.walletBalance || 0,
    cashbackBalance: user.cashbackBalance || 0,
    escrowBalance: user.escrowBalance || 0,
    address: user.address,
    city: user.city,
    state: user.state,
    pincode: user.pincode,
    pickupAddress: user.pickupAddress,
    platformType: user.platformType || 'independent',
    isEmailVerified: Boolean(user.isEmailVerified),
    isPhoneVerified: Boolean(user.isPhoneVerified),
    hasPassword: hasUserSetPassword(user),
    requiresPhoneVerification: isGooglePhoneVerificationPending(user),
    referralCode: user.referralCode || '',
    referralCredits: user.referralCredits || 0,
    isAdmin: Boolean(user.isAdmin),
    adminRole: user.adminRole || null,
    kycStatus: user.kycStatus || 'unverified',
    kycTier: user.kycTier || 'none',
    kycFullStatus: user.kycFullStatus || 'none',
    kycFullReviewReason: user.kycFullReviewReason || '',
    totalShipments: Number(user.totalShipments || 0),
    shipmentsCount: Number(user.totalShipments || 0)
  };
};



/**
 * @desc    Register a new user (Supplier or Receiver)
 * @route   POST /api/v1/auth/signup
 * @access  Public
 */
const signup = async (req, res) => {
  const { email, password, phone, fullName, referralCode: usedReferralCode } = req.body;
  const role = req.body.role === 'Supplier' ? 'Supplier' : 'Receiver';

  try {
    if (!email || !password || !phone || !fullName) {
      return res.status(400).json({ error: 'All fields (email, password, phone, fullName) are required' });
    }

    const normalizedEmail = email.toLowerCase().trim();

    const cooldownSec = await checkEmailOtpCooldown(`email:${normalizedEmail}:${role}`);
    if (cooldownSec > 0) {
      res.setHeader('Retry-After', String(cooldownSec));
      return res.status(429).json({
        error: `Please wait ${cooldownSec} seconds before requesting another email OTP.`,
        retryAfterSec: cooldownSec
      });
    }
    const normalizedPhone = phone.trim().replace(/\s+/g, '');

    // Check if user account with this exact { email, role } or { phone, role } already exists
    const userExists = await User.findOne({
      $or: [
        { email: normalizedEmail, role },
        { phone: normalizedPhone, role }
      ]
    });

    if (userExists) {
      return res.status(400).json({ error: `A ${role} account with this email or phone number already exists` });
    }

    // Look up referrer if a referral code was provided
    let referrer = null;
    if (usedReferralCode && usedReferralCode.trim()) {
      referrer = await User.findOne({ referralCode: usedReferralCode.trim().toUpperCase() });
    }

    // Hash password
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    // Generate unique referral code for this new user
    const newReferralCode = await generateReferralCode();

    const address = req.body.address || req.body.pickupAddress?.street || '';
    const city = req.body.city || req.body.pickupAddress?.city || '';
    const state = req.body.state || req.body.pickupAddress?.state || '';
    const pincode = req.body.pincode || req.body.pickupAddress?.pincode || '';
    const pickupAddress = req.body.pickupAddress || {
      street: address,
      city,
      state,
      pincode,
      landmark: req.body.landmark || ''
    };

    // DPDP Act, 2023 Statutory Consent & Timestamp Audit Trail
    if (!hasDpdpConsent(req.body)) {
      return res.status(400).json({
        error: 'DPDP Act Consent Required: You must affirmatively agree to the Terms, Privacy Policy, and logistics data processing to register.'
      });
    }

    const consentRecord = buildConsentRecord(req);

    // Create user with explicit role, referral code, consentRecord, and optional referredBy
    const user = await User.create({
      email: normalizedEmail,
      passwordHash,
      phone: normalizedPhone,
      fullName,
      role,
      address,
      city,
      state,
      pincode,
      pickupAddress,
      referralCode: newReferralCode,
      referredBy: referrer ? referrer._id : null,
      consentRecord
    });

    if (user) {
      const accessToken = generateAccessToken(user);
      setAuthCookie(res, accessToken);

      res.status(201).json({
        accessToken,
        user: formatUserResponse(user)
      });
    } else {
      res.status(400).json({ error: 'Invalid user data' });
    }
  } catch (error) {
    console.error('Signup Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Authenticate user & get token (Role Scoped)
 * @route   POST /api/v1/auth/login
 * @access  Public
 */
const login = async (req, res) => {
  const { email, password } = req.body;
  const requestedRole = req.body.role;

  try {
    if (!email || !password) {
      return res.status(400).json({ error: 'Please enter both email or mobile number and password' });
    }

    const rawInput = (email || '').toString().trim();
    const cleanPhone = rawInput.replace(/\D/g, '').slice(-10);
    const isPhone = !rawInput.includes('@') && cleanPhone.length === 10;
    const normalizedEmail = rawInput.toLowerCase();

    // SECURITY: Block password login for OTP placeholder emails
    if (
      normalizedEmail.endsWith('@securekaro-otp.in') ||
      normalizedEmail.endsWith('@safecart-otp.in') ||
      normalizedEmail.includes('-otp.in')
    ) {
      return res.status(401).json({
        error: 'This account was created via Phone OTP. Please log in using Phone Number & OTP code, or use Forgot Password to set a password.'
      });
    }

    // Demo account shortcut: ensure dedicated non-admin demo user exists with its fixed evaluator password
    const DEMO_ACCOUNT_EMAIL = 'demo@securekaro.in';
    const DEMO_ACCOUNT_PASSWORD = process.env.DEMO_ACCOUNT_PASSWORD || 'Demo@SecureKaro2026';
    if (!isPhone && normalizedEmail === DEMO_ACCOUNT_EMAIL && password === DEMO_ACCOUNT_PASSWORD) {
      const demoUser = await ensureDemoAccount();
      _ipLockout?.recordSuccess(req);
      const accessToken = generateAccessToken(demoUser);
      setAuthCookie(res, accessToken);
      return res.json({
        accessToken,
        user: formatUserResponse(demoUser)
      });
    }

    const userQuery = isPhone
      ? { phone: { $in: [rawInput, cleanPhone, `+91${cleanPhone}`] } }
      : { email: normalizedEmail };

    const inputLabel = isPhone ? 'mobile number' : 'email';

    // Check for user matching specific role, falling back across roles if needed
    let user;
    if (requestedRole) {
      user = await User.findOne({ ...userQuery, role: requestedRole }).select('+passwordHash');
    }
    if (!user) {
      user = await User.findOne({ ...userQuery, role: 'Supplier' }).select('+passwordHash');
    }
    if (!user) {
      user = await User.findOne(userQuery).select('+passwordHash');
    }
    if (!user) {
      return res.status(401).json({ error: `Invalid ${inputLabel} or password` });
    }

    // SECURITY: Account Lockout check against distributed brute force (#05)
    if (user.lockUntil && user.lockUntil > Date.now()) {
      const minutesRemaining = Math.max(1, Math.ceil((user.lockUntil.getTime() - Date.now()) / (60 * 1000)));
      return res.status(423).json({
        error: `Account is temporarily locked due to multiple failed login attempts. Please try again after ${minutesRemaining} minute${minutesRemaining > 1 ? 's' : ''} or reset your password.`
      });
    }

    let isMatch = await bcrypt.compare(password, user.passwordHash);

    // Self-heal verified sibling role accounts (e.g. Supplier vs Receiver) if password was set on the other verified role
    if (!isMatch && user.isEmailVerified === true && user.email) {
      const verifiedSiblings = await User.find({
        _id: { $ne: user._id },
        email: user.email,
        isEmailVerified: true,
        passwordSetByUser: true
      }).select('+passwordHash');

      for (const sibling of verifiedSiblings) {
        if (sibling.lockUntil && sibling.lockUntil > Date.now()) continue;
        if (sibling.passwordHash && await bcrypt.compare(password, sibling.passwordHash)) {
          user.passwordHash = sibling.passwordHash;
          user.authProvider = 'local';
          user.passwordSetByUser = true;
          user.failedLoginAttempts = 0;
          user.lockUntil = null;
          await user.save();
          isMatch = true;
          break;
        }
      }
    }

    if (user && isMatch) {
      // Reset failed attempts upon successful authentication
      _ipLockout?.recordSuccess(req);
      if (user.failedLoginAttempts > 0 || user.lockUntil) {
        user.failedLoginAttempts = 0;
        user.lockUntil = null;
        await user.save();
      }

      // Sync Pro status from verified sibling account under same email if active
      if (!user.isPro && user.isEmailVerified === true) {
        const proSibling = await User.findOne({ email: normalizedEmail, isEmailVerified: true, isPro: true });
        if (proSibling && isProSubscriptionActive(proSibling)) {
          user.isPro = true;
          user.proPlan = proSibling.proPlan || 'Pro';
          user.proUpgradedAt = proSibling.proUpgradedAt;
          await user.save();
        }
      }
      await syncVerifiedKycFromSibling(user);

      const accessToken = generateAccessToken(user);
      setAuthCookie(res, accessToken);

      res.json({
        accessToken,
        user: formatUserResponse(user)
      });
    } else {
      // Record per-IP failure (escalating 5 -> 15 -> 30 min lockout after 5 attempts)
      const ipFail = _ipLockout?.recordFailure(req);

      // Increment failed account attempts and trigger escalating lockout (5 -> 15 -> 30 min)
      user.failedLoginAttempts = (user.failedLoginAttempts || 0) + 1;
      if (user.failedLoginAttempts >= 5) {
        user.lockUntil = new Date(Date.now() + (ipFail?.lockoutMinutes || 5) * 60 * 1000);
        await user.save();
        const { logSecurityEvent } = require('../utils/securityMonitor');
        logSecurityEvent({
          event: 'ACCOUNT_LOCKED_FAILED_LOGIN',
          severity: 'high',
          userId: user._id,
          req,
          details: { attempts: user.failedLoginAttempts }
        });
        const mins = ipFail?.lockoutMinutes || 5;
        return res.status(423).json({
          error: `Locked for ${mins} minutes due to 5 consecutive failed login attempts. Please reset your password if you forgot it.`
        });
      }
      await user.save();
      if (ipFail?.locked) {
        const { logSecurityEvent } = require('../utils/securityMonitor');
        logSecurityEvent({ event: 'IP_LOCKED_FAILED_LOGIN', severity: 'high', userId: user._id, req });
        return res.status(429).json({
          error: `Too many failed attempts from your IP. Locked for ${ipFail.lockoutMinutes} minutes.`
        });
      }
      res.status(401).json({ error: 'Invalid email or password' });
    }
  } catch (error) {
    console.error('Login Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Send Dynamic Phone SMS OTP (Saved in MongoDB with 5-min TTL and Role Scope)
 * @route   POST /api/v1/auth/send-otp
 * @access  Public
 */
const sendOtp = async (req, res) => {
  let { phone, email, role, purpose } = req.body;
  if (typeof phone === 'object' && phone !== null) {
    email = phone.email || email;
    role = phone.role || role;
    purpose = phone.purpose || purpose;
    phone = phone.phone;
  }
  role = role === 'Receiver' ? 'Receiver' : 'Supplier';

  if (!phone || typeof phone !== 'string') {
    return res.status(400).json({ error: 'Phone number is required' });
  }

  const phoneCheck = validateIndianMobile(phone);
  if (!phoneCheck.valid) {
    return res.status(400).json({ error: phoneCheck.error });
  }

  try {
    const normalizedPhone = phoneCheck.e164;
    const last10 = phoneCheck.clean10;
    const phoneVariants = [
      normalizedPhone,
      last10,
      `+91${last10}`
    ];

    const hasAuthSession = Boolean(
      req.headers.authorization ||
      req.cookies?.token ||
      req.cookies?.securekaro_token
    );
    const isVerificationOnly = purpose === 'verification' ||
      purpose === 'bank_verification' ||
      hasAuthSession;

    // Only enforce duplicate user check for NEW SIGNUPS, never for verification on an existing account
    if (!isVerificationOnly) {
      // Check if user with this phone or email already exists for this specific role
      const existingUsers = await User.find({
        $or: [
          { phone: { $in: phoneVariants }, role },
          ...(email ? [{ email: email.toLowerCase().trim(), role }] : [])
        ]
      });

      for (const existingUser of existingUsers) {
        const isPlaceholder = existingUser.email && (
          existingUser.email.endsWith('@securekaro-otp.in') ||
          existingUser.email.endsWith('@safecart-otp.in') ||
          existingUser.email.includes('-otp.in')
        );
        if (!isPlaceholder) {
          return res.status(400).json({ error: `A ${role} account with this phone number or email already exists. Please sign in instead.` });
        }
      }
    }

    // Anti-SMS-Pumping: enforce 60s cooldown, hourly/daily per-phone caps & global circuit breaker
    const smsQuota = checkAndRecordSmsQuota(last10);
    if (!smsQuota.allowed) {
      res.setHeader('Retry-After', String(smsQuota.retryAfterSec));
      return res.status(smsQuota.status).json({
        error: smsQuota.error,
        retryAfterSec: smsQuota.retryAfterSec
      });
    }

    // Generate 6-digit cryptographically secure OTP (#14)
    const otpCode = crypto.randomInt(100000, 1000000).toString();

    // Delete previous OTPs for this phone and role
    await Otp.deleteMany({ identifier: { $in: phoneVariants }, type: 'phone', role });

    // Save new OTP in MongoDB with explicit purpose binding
    const hashedOtp = await bcrypt.hash(otpCode, 8);
    await Otp.create({
      identifier: normalizedPhone,
      otp: hashedOtp,
      type: 'phone',
      role,
      purpose: isVerificationOnly ? 'verification' : 'auth',
      attempts: 0
    });

    const smsPurpose = purpose === 'bank_verification' || purpose === 'bank_update'
      ? 'BANK_DETAILS_UPDATE'
      : (isVerificationOnly || purpose === 'phone_update' || purpose === 'update_phone' ? 'PHONE_UPDATE' : 'SIGNUP_AUTH');

    // Dispatch SMS asynchronously after OTP is saved so the client advances immediately without waiting 10s+ for carrier APIs
    setImmediate(() => {
      smsService.sendSmsOtp(normalizedPhone, otpCode, smsPurpose, { quotaChecked: true })
        .catch((smsErr) => console.warn('[SMS SERVICE Dispatch Warning]:', smsErr.message));
    });

    res.json({
      message: `Verification code sent to ${normalizedPhone} (${role} Portal). Valid for 3 minutes.`
    });
  } catch (error) {
    console.error('Send Phone OTP Error:', error);
    res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
};

/**
 * @desc    Verify Dynamic Phone OTP against MongoDB
 * @route   POST /api/v1/auth/verify-otp
 * @access  Public
 */
const verifyOtp = async (req, res) => {
  let { phone, code, role, purpose, createIfNotFound } = req.body;
  if (typeof phone === 'object' && phone !== null) {
    code = phone.code || phone.otp || code;
    role = phone.role || role;
    purpose = phone.purpose || purpose;
    createIfNotFound = phone.createIfNotFound !== undefined ? phone.createIfNotFound : createIfNotFound;
    phone = phone.phone;
  }
  code = code || req.body.otp;
  role = role === 'Receiver' ? 'Receiver' : 'Supplier';

  if (!phone || !code) {
    return res.status(400).json({ error: 'Phone and OTP code are required' });
  }

  try {
    const rawNormalized = (phone || '').toString().trim().replace(/\s+/g, '');
    const phoneCheck = validateIndianMobile(rawNormalized);
    const normalizedPhone = phoneCheck.valid ? phoneCheck.e164 : rawNormalized;
    const phoneIdentifiers = phoneCheck.valid
      ? [...new Set([rawNormalized, phoneCheck.e164, phoneCheck.clean10, `+91${phoneCheck.clean10}`])]
      : [rawNormalized];

    // Query MongoDB for valid OTP matching phone and role
    const validOtp = await Otp.findOne({
      identifier: { $in: phoneIdentifiers },
      type: 'phone',
      role
    }).sort({ createdAt: -1 });

    if (!validOtp || isOtpExpired(validOtp)) {
      if (validOtp) await Otp.deleteOne({ _id: validOtp._id });
      return res.status(400).json({ error: 'Invalid or expired verification code' });
    }

    // H-02: Invalidate OTP after 5 consecutive incorrect attempts
    if ((validOtp.attempts || 0) >= 5) {
      await Otp.deleteOne({ _id: validOtp._id });
      const { logSecurityEvent } = require('../utils/securityMonitor');
      logSecurityEvent({ event: 'OTP_BRUTE_FORCE_LOCKOUT', severity: 'high', req, details: { purpose: validOtp.purpose } });
      return res.status(429).json({ error: 'Too many failed attempts. This verification code has been invalidated for security. Please request a new code.' });
    }

    const isVerificationOnly = purpose === 'verification' ||
      createIfNotFound === false ||
      Boolean(req.headers.authorization);

    // Prevent a verification-only OTP from being used for auth login/signup
    if (validOtp.purpose === 'verification' && !isVerificationOnly) {
      return res.status(400).json({ error: 'Invalid verification code purpose. Please request a login/signup code.' });
    }

    const isOtpMatch = await bcrypt.compare(code.trim(), validOtp.otp);
    if (!isOtpMatch) {
      await Otp.findOneAndUpdate({ _id: validOtp._id, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } });
      const ipFail = _ipLockout?.recordFailure(req);
      if (ipFail?.locked) {
        return res.status(429).json({ error: `Too many failed attempts from your IP. Locked for ${ipFail.lockoutMinutes} minutes.` });
      }
      return res.status(400).json({ error: 'Invalid verification code' });
    }

    // Atomically consume OTP so concurrent requests cannot reuse the same OTP
    const consumedOtp = await Otp.findOneAndDelete({ _id: validOtp._id });
    if (!consumedOtp) {
      return res.status(400).json({ error: 'Invalid or expired verification code' });
    }
    _ipLockout?.recordSuccess(req);

    const last10 = normalizedPhone.replace(/\D/g, '').slice(-10);
    const phoneVariants = [
      normalizedPhone,
      last10,
      `+91${last10}`
    ];

    if (isVerificationOnly) {
      const authHeader = req.headers.authorization;
      const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;
      const sessionToken = bearerToken || req.cookies?.token || req.cookies?.securekaro_token;
      if (sessionToken) {
        try {
          const decoded = jwt.verify(sessionToken, JWT_SECRET, {
            algorithms: ['HS256'],
            issuer: 'securekaro-api',
            audience: 'securekaro-app'
          });
          const authUser = decoded?.id ? await User.findById(decoded.id) : null;
          if (authUser && (decoded.tokenVersion ?? 0) === (authUser.tokenVersion || 0)) {
            const existingPhoneUsers = await User.find({
              phone: { $in: phoneVariants },
              role: authUser.role,
              _id: { $ne: authUser._id }
            });
            for (const existing of existingPhoneUsers) {
              const isPlaceholder = existing.email && (
                existing.email.endsWith('@securekaro-otp.in') ||
                existing.email.endsWith('@safecart-otp.in') ||
                existing.email.includes('-otp.in')
              );
              if (isPlaceholder) {
                await User.deleteOne({ _id: existing._id });
              } else if (existing.email && existing.email.toLowerCase().trim() !== authUser.email?.toLowerCase().trim()) {
                return res.status(400).json({ error: 'This mobile number is already registered and verified with another account.' });
              }
            }

            authUser.phone = normalizedPhone;
            authUser.isPhoneVerified = true;
            await authUser.save();

            if (authUser.email && authUser.isEmailVerified === true) {
              await User.updateMany(
                { email: authUser.email.toLowerCase().trim(), isEmailVerified: true, _id: { $ne: authUser._id } },
                { $set: { phone: normalizedPhone, isPhoneVerified: true } }
              );
            }

            const accessToken = generateAccessToken(authUser);
            setAuthCookie(res, accessToken);

            return res.json({
              message: 'Phone verification code verified successfully',
              verified: true,
              isPhoneVerified: true,
              phone: authUser.phone,
              accessToken,
              user: formatUserResponse(authUser)
            });
          }
        } catch (_) {
          // Invalid or expired session token; fall through to unauthenticated verification response
        }
      }

      return res.json({
        message: 'Phone verification code verified successfully',
        verified: true,
        phone: normalizedPhone
      });
    }

    // Find user matching phone and role
    let user = await User.findOne({ phone: { $in: phoneVariants }, role });
    let isNew = false;

    if (!user) {
      if (req.body.isSignUp === false || req.body.createIfNotFound === false) {
        return res.status(401).json({
          error: 'Invalid mobile number or account not found. Please check your number or Sign Up first.'
        });
      }

      if (!hasDpdpConsent(req.body)) {
        return res.status(400).json({
          error: 'DPDP Act Consent Required: You must affirmatively agree to the Terms, Privacy Policy, and 18+ confirmation to register.',
          requiresDpdpConsent: true
        });
      }

      isNew = true;
      let passwordHash;
      if (req.body.password && typeof req.body.password === 'string' && req.body.password.trim().length >= 6) {
        const salt = await bcrypt.genSalt(10);
        passwordHash = await bcrypt.hash(req.body.password.trim(), salt);
      } else {
        const unguessableSecret = crypto.randomBytes(32).toString('hex');
        const salt = await bcrypt.genSalt(10);
        passwordHash = await bcrypt.hash(unguessableSecret, salt);
      }

      const newReferralCode = await generateReferralCode();
      let referrer = null;
      if (req.body.referralCode && req.body.referralCode.trim()) {
        referrer = await User.findOne({ referralCode: req.body.referralCode.trim().toUpperCase() });
      }

      const assignedFullName = (req.body.fullName || '').toString().trim() || `${role} ${normalizedPhone.slice(-4)}`;
      let assignedEmail = `${normalizedPhone.replace(/[^0-9]/g, '')}_${role.toLowerCase()}@securekaro-otp.in`;
      if (req.body.email && req.body.email.includes('@')) {
        const candidateEmail = req.body.email.toLowerCase().trim();
        const existingEmailUser = await User.findOne({ email: candidateEmail, role });
        if (!existingEmailUser) {
          assignedEmail = candidateEmail;
        }
      }

      user = await User.create({
        phone: normalizedPhone,
        email: assignedEmail,
        passwordHash,
        fullName: assignedFullName,
        role,
        referralCode: newReferralCode,
        referredBy: referrer ? referrer._id : null,
        isPhoneVerified: true,
        consentRecord: buildConsentRecord(req)
      });
    } else {
      user.isPhoneVerified = true;
      // If user had a placeholder name, upgrade to the real name if provided
      if (req.body.fullName && typeof req.body.fullName === 'string' && req.body.fullName.trim()) {
        const isPlaceholderName = !user.fullName ||
          user.fullName.startsWith('Supplier ') ||
          user.fullName.startsWith('Receiver ') ||
          user.fullName.startsWith('User ') ||
          user.fullName === `${role} ${normalizedPhone.slice(-4)}`;
        if (isPlaceholderName) {
          user.fullName = req.body.fullName.trim();
        }
      }
      // SECURITY: Do not attach an unverified email or silently overwrite password during Phone OTP login.
      // Password changes must go through authenticated change-password or forgot/reset-password flows.
      await user.save();
    }

    // Sync Pro status from verified sibling account under same email if active
    if (!user.isPro && user.isEmailVerified === true && user.email) {
      const proSibling = await User.findOne({
        email: user.email.toLowerCase().trim(),
        isEmailVerified: true,
        isPro: true
      });
      if (proSibling && isProSubscriptionActive(proSibling)) {
        user.isPro = true;
        user.proPlan = proSibling.proPlan || 'Pro';
        user.proUpgradedAt = proSibling.proUpgradedAt;
        await user.save();
      }
    }
    await syncVerifiedKycFromSibling(user);

    const accessToken = generateAccessToken(user);
    setAuthCookie(res, accessToken);

    res.json({
      accessToken,
      isNewUser: isNew,
      user: formatUserResponse(user)
    });
  } catch (error) {
    console.error('Verify Phone OTP Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Send Dynamic Email OTP (Saved in MongoDB with 5-min TTL and Role Scope)
 * @route   POST /api/v1/auth/send-email-otp
 * @access  Public
 */
const sendEmailOtp = async (req, res) => {
  const { email } = req.body;
  const role = req.body.role === 'Supplier' ? 'Supplier' : 'Receiver';

  if (!email) {
    return res.status(400).json({ error: 'Email address is required' });
  }

  try {
    const normalizedEmail = email.toLowerCase().trim();

    const cooldownSec = await checkEmailOtpCooldown(`email:${normalizedEmail}:${role}`);
    if (cooldownSec > 0) {
      res.setHeader('Retry-After', String(cooldownSec));
      return res.status(429).json({
        error: `Please wait ${cooldownSec} seconds before requesting another email OTP.`,
        retryAfterSec: cooldownSec
      });
    }

    // Verify email deliverability
    const validation = await emailVerifierService.verifyEmailAddress(normalizedEmail);
    if (!validation.isDeliverable) {
      return res.status(400).json({
        error: 'Email verification failed',
        message: validation.reason || 'Provided email address is invalid or undeliverable'
      });
    }

    // Generate 6-digit cryptographically secure email OTP (#14)
    const otpCode = crypto.randomInt(100000, 1000000).toString();

    // Delete previous email OTPs for this role
    await Otp.deleteMany({ identifier: normalizedEmail, type: 'email', role });

    // Save new OTP in MongoDB
    const hashedEmailOtp = await bcrypt.hash(otpCode, 8);
    await Otp.create({
      identifier: normalizedEmail,
      otp: hashedEmailOtp,
      type: 'email',
      role,
      attempts: 0
    });

    // Dispatch transactional email via Resend
    let emailDispatched = false;
    let emailWarning = null;
    try {
      const emailRes = await emailService.sendOtpEmail(normalizedEmail, otpCode, role);
      if (emailRes.success) {
        emailDispatched = true;
      } else {
        emailWarning = emailRes.reason || emailRes.error;
      }
    } catch (sendErr) {
      console.warn('[EMAIL OTP] Resend dispatch error:', sendErr.message);
      emailWarning = sendErr.message;
    }

    res.json({
      message: emailDispatched
        ? `Email verification code sent to ${normalizedEmail} (${role} Portal). Valid for 3 minutes.`
        : `Verification code generated for ${normalizedEmail}. ${emailWarning ? `(Notice: ${emailWarning})` : ''}`,
      emailStatus: validation.status || 'valid',
      emailDispatched
    });
  } catch (error) {
    console.error('Send Email OTP Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Verify Dynamic Email OTP against MongoDB
 * @route   POST /api/v1/auth/verify-email-otp
 * @access  Public
 */
const verifyEmailOtp = async (req, res) => {
  const { email, code } = req.body;
  const role = req.body.role === 'Supplier' ? 'Supplier' : 'Receiver';

  if (!email || !code) {
    return res.status(400).json({ error: 'Email and OTP code are required' });
  }

  try {
    const normalizedEmail = email.toLowerCase().trim();

    const validOtp = await Otp.findOne({
      identifier: normalizedEmail,
      type: 'email',
      role
    }).sort({ createdAt: -1 });

    if (!validOtp || isOtpExpired(validOtp)) {
      if (validOtp) await Otp.deleteOne({ _id: validOtp._id });
      return res.status(400).json({ error: 'Invalid or expired email verification code' });
    }

    // H-02: Invalidate OTP after 5 consecutive incorrect attempts
    if ((validOtp.attempts || 0) >= 5) {
      await Otp.deleteOne({ _id: validOtp._id });
      return res.status(429).json({ error: 'Too many failed attempts. This email verification code has been invalidated. Please request a new code.' });
    }

    const isEmailOtpMatch = await bcrypt.compare(code.trim(), validOtp.otp);
    if (!isEmailOtpMatch) {
      await Otp.findOneAndUpdate({ _id: validOtp._id, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } });
      const ipFail = _ipLockout?.recordFailure(req);
      if (ipFail?.locked) {
        return res.status(429).json({ error: `Too many failed attempts from your IP. Locked for ${ipFail.lockoutMinutes} minutes.` });
      }
      return res.status(400).json({ error: 'Invalid or expired email verification code' });
    }

    const consumedEmailOtp = await Otp.findOneAndDelete({ _id: validOtp._id });
    if (!consumedEmailOtp) {
      return res.status(400).json({ error: 'Invalid or expired email verification code' });
    }
    _ipLockout?.recordSuccess(req);

    // Mark email verified for user matching email and role
    const user = await User.findOne({ email: normalizedEmail, role });
    if (user) {
      user.isEmailVerified = true;
      await user.save();
    }

    res.json({
      message: 'Email address successfully verified!',
      email: normalizedEmail,
      role,
      isEmailVerified: true
    });
  } catch (error) {
    console.error('Verify Email OTP Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Logout user (revokes active token version if authenticated)
 * @route   POST /api/v1/auth/logout
 * @access  Public / Optional Auth
 */
const logout = async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;
    const token = bearerToken || req.cookies?.token || req.cookies?.securekaro_token;
    if (token) {
      try {
        const decoded = jwt.verify(token, JWT_SECRET, {
          algorithms: ['HS256'],
          issuer: 'securekaro-api',
          audience: 'securekaro-app'
        });
        if (decoded && decoded.id) {
          await User.findByIdAndUpdate(decoded.id, { $inc: { tokenVersion: 1 } });
        }
      } catch {
        // Token already expired or invalid, nothing to invalidate
      }
    }
  } catch {
    // Graceful ignore
  }
  res.clearCookie('token', { httpOnly: true, secure: true, sameSite: 'none' });
  res.clearCookie('securekaro_token', { httpOnly: true, secure: true, sameSite: 'none' });
  res.json({ message: 'Successfully logged out', success: true });
};

/**
 * @desc    Forgot Password - Send OTP to email or phone
 * @route   POST /api/v1/auth/forgot-password
 * @access  Public
 */
const forgotPassword = async (req, res) => {
  let { email, phone, role } = req.body;
  if (typeof email === 'object' && email !== null) {
    role = email.role || role;
    phone = email.phone || phone;
    email = email.email;
  }
  role = role === 'Receiver' ? 'Receiver' : 'Supplier';

  const rawPhone = (phone || '').toString().trim().replace(/\s+/g, '');
  const rawEmail = (email || '').toString().toLowerCase().trim();

  if (!rawEmail && !rawPhone) {
    return res.status(400).json({ error: 'Email address or mobile number is required' });
  }

  try {
    let user = null;
    let identifier = '';

    if (rawPhone) {
      const last10 = rawPhone.replace(/\D/g, '').slice(-10);
      const phoneQueries = [
        { phone: rawPhone },
        { phone: last10 },
        { phone: `+91${last10}` }
      ];
      user = await User.findOne({ $or: phoneQueries, role });
      if (!user) {
        user = await User.findOne({ $or: phoneQueries });
      }
      identifier = rawPhone;
    } else {
      user = await User.findOne({ email: rawEmail, role });
      if (!user) {
        user = await User.findOne({ email: rawEmail });
      }
      identifier = rawEmail;
    }

    if (!user) {
      // Prevent account enumeration: return identical 200 response regardless of whether account exists
      return res.json({
        message: `If an account exists with this ${rawPhone ? 'mobile number' : 'email address'}, a password reset verification code has been dispatched. Valid for 3 minutes.`,
        smsDispatched: false,
        emailDispatched: false
      });
    }

    // Sync role with actual account role
    role = user.role || role;

    const resetCooldownSec = await checkEmailOtpCooldown(`reset:${identifier}:${role}`);
    if (resetCooldownSec > 0) {
      res.setHeader('Retry-After', String(resetCooldownSec));
      return res.status(429).json({
        error: `Please wait ${resetCooldownSec} seconds before requesting another password reset code.`,
        retryAfterSec: resetCooldownSec
      });
    }

    // Generate 6-digit cryptographically secure email OTP (#14)
    const otpCode = crypto.randomInt(100000, 1000000).toString();

    // Store OTP under identifier and user.phone/email
    await Otp.deleteMany({ identifier, type: 'password_reset', role });
    if (user.phone && user.phone !== identifier) {
      await Otp.deleteMany({ identifier: user.phone, type: 'password_reset', role });
    }

    const hashedResetOtp = await bcrypt.hash(otpCode, 8);
    await Otp.create({
      identifier,
      otp: hashedResetOtp,
      type: 'password_reset',
      role,
      attempts: 0
    });

    // If user has a mobile phone, send SMS OTP (Allowed per policy: Forgot Password OTP)
    const phoneToSendSms = user.phone || rawPhone;
    let smsDispatched = false;
    if (phoneToSendSms) {
      try {
        await smsService.sendSmsOtp(phoneToSendSms, otpCode, 'PASSWORD_RESET');
        smsDispatched = true;
      } catch (smsErr) {
        console.warn('[FORGOT PASSWORD] SMS OTP dispatch warning:', smsErr.message);
      }
    }

    // If user has an email, dispatch password reset email via Resend
    let emailDispatched = false;
    if (rawEmail) {
      try {
        const emailRes = await emailService.sendPasswordResetEmail(rawEmail, otpCode, role);
        if (emailRes.success) emailDispatched = true;
      } catch (emailErr) {
        console.warn('[FORGOT PASSWORD] Resend dispatch warning:', emailErr.message);
      }
    }

    res.json({
      message: `If a ${role} account exists with this ${rawPhone ? 'phone number' : 'email address'}, a password reset verification code has been dispatched. Valid for 3 minutes.`,
      smsDispatched,
      emailDispatched,
      identifier
    });
  } catch (error) {
    console.error('Forgot Password Error:', error);
    res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
};

/**
 * @desc    Reset Password with OTP verification
 * @route   POST /api/v1/auth/reset-password
 * @access  Public
 */
const resetPassword = async (req, res) => {
  let { email, phone, code, newPassword, role } = req.body;
  if (typeof email === 'object' && email !== null) {
    code = email.code || code;
    newPassword = email.newPassword || newPassword;
    role = email.role || role;
    phone = email.phone || phone;
    email = email.email;
  }
  role = role === 'Receiver' ? 'Receiver' : 'Supplier';

  const rawPhone = (phone || '').toString().trim().replace(/\s+/g, '');
  const rawEmail = (email || '').toString().toLowerCase().trim();
  const cleanCode = (code || '').toString().trim();

  if ((!rawEmail && !rawPhone) || !cleanCode || !newPassword) {
    return res.status(400).json({ error: 'Email or phone, OTP code, and new password are required' });
  }

  try {
    const identifiersToCheck = [];
    if (rawEmail) identifiersToCheck.push(rawEmail);
    if (rawPhone) {
      identifiersToCheck.push(rawPhone);
      const last10 = rawPhone.replace(/\D/g, '').slice(-10);
      identifiersToCheck.push(last10, `+91${last10}`);
    }

    // Find valid OTP matching identifier (check with role first, fallback to without role)
    let validOtp = await Otp.findOne({
      identifier: { $in: identifiersToCheck },
      type: 'password_reset',
      role
    }).sort({ createdAt: -1 });

    if (!validOtp) {
      validOtp = await Otp.findOne({
        identifier: { $in: identifiersToCheck },
        type: 'password_reset'
      }).sort({ createdAt: -1 });
    }

    if (!validOtp || isOtpExpired(validOtp)) {
      if (validOtp) await Otp.deleteOne({ _id: validOtp._id });
      return res.status(400).json({ error: 'Invalid or expired password reset OTP code' });
    }

    const effectiveRole = validOtp.role || role;

    // H-02: Invalidate OTP after 5 consecutive incorrect attempts
    if ((validOtp.attempts || 0) >= 5) {
      await Otp.deleteMany({ identifier: { $in: identifiersToCheck }, type: 'password_reset' });
      return res.status(429).json({ error: 'Too many failed attempts. This password reset code has been invalidated. Please request a new code.' });
    }

    const isResetMatch = await bcrypt.compare(cleanCode, validOtp.otp);
    if (!isResetMatch) {
      await Otp.findOneAndUpdate({ _id: validOtp._id, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } });
      const ipFail = _ipLockout?.recordFailure(req);
      if (ipFail?.locked) {
        return res.status(429).json({ error: `Too many failed attempts from your IP. Locked for ${ipFail.lockoutMinutes} minutes.` });
      }
      return res.status(400).json({ error: 'Invalid or expired password reset OTP code' });
    }

    const consumedResetOtp = await Otp.findOneAndDelete({ _id: validOtp._id });
    if (!consumedResetOtp) {
      return res.status(400).json({ error: 'Invalid or expired password reset OTP code' });
    }
    _ipLockout?.recordSuccess(req);

    let user = null;
    if (rawEmail) {
      user = await User.findOne({ email: rawEmail, role: effectiveRole }) || await User.findOne({ email: rawEmail });
    }
    if (!user && rawPhone) {
      const last10 = rawPhone.replace(/\D/g, '').slice(-10);
      const phoneFilter = {
        $or: [
          { phone: rawPhone },
          { phone: last10 },
          { phone: `+91${last10}` }
        ]
      };
      user = await User.findOne({ ...phoneFilter, role: effectiveRole }) || await User.findOne(phoneFilter);
    }

    if (!user) {
      return res.status(404).json({ error: `No account found matching this identifier.` });
    }

    const salt = await bcrypt.genSalt(10);
    user.passwordHash = await bcrypt.hash(newPassword, salt);
    // Invalidate all previously issued JWT tokens on password change & clear any login lockout
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    user.failedLoginAttempts = 0;
    user.lockUntil = null;
    await user.save();

    // Send security confirmation email if user has email
    if (user.email) {
      try {
        await emailService.sendPasswordChangedAlert(user.email, role);
      } catch (alertErr) {
        console.warn('[RESET PASSWORD] Confirmation alert warning:', alertErr.message);
      }
    }

    res.json({
      message: `Password successfully reset for ${role} account! You can now log in.`,
      success: true
    });
  } catch (error) {
    console.error('Reset Password Error:', error);
    res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
};

/**
 * @desc    Authenticate or Register via Google OAuth
 * @route   POST /api/v1/auth/google
 * @access  Public
 */
const googleAuth = async (req, res) => {
  const { email, fullName, avatarUrl, googleId, referralCode: usedReferralCode, idToken, googleOAuthIdToken, firebaseIdToken } = req.body;
  const requestedRole = req.body.role === 'Supplier' ? 'Supplier' : (req.body.role === 'Receiver' ? 'Receiver' : null);

  try {
    if (!email) {
      return res.status(400).json({ error: 'Email is required for Google Sign-In' });
    }

    const normalizedEmail = email.toLowerCase().trim();

    // ── Security Hardening: Cryptographic Token Verification ────────────────
    const candidateTokens = [googleOAuthIdToken, idToken, firebaseIdToken].filter(t => t && typeof t === 'string' && t.trim().length > 0);

    if (candidateTokens.length === 0) {
      return res.status(401).json({ error: 'Google ID token is required for secure authentication.' });
    }

    let isVerified = false;
    let verifiedEmail = null;
    let verifiedSub = null;
    const verifyReasons = [];

    for (const token of candidateTokens) {
      const trimmed = token.trim();

      // Method 1: Google OAuth2 tokeninfo endpoint (for direct Google OAuth tokens)
      const allowedGoogleClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
      if (allowedGoogleClientId) {
        try {
          const verifyRes = await axios.get(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(trimmed)}`, {
            timeout: 6000
          });
          const tokenData = verifyRes.data;
          const tokenEmail = (tokenData?.email || '').toLowerCase().trim();
          const isEmailVerified = tokenData?.email_verified === true || tokenData?.email_verified === 'true';
          const tokenAud = String(tokenData?.aud || '').trim();

          if (tokenEmail && tokenEmail === normalizedEmail && isEmailVerified && tokenAud === allowedGoogleClientId) {
            isVerified = true;
            verifiedEmail = tokenEmail;
            verifiedSub = String(tokenData?.sub || '').trim() || null;
            break;
          }
          verifyReasons.push(`oauth:mismatch(aud=${tokenAud === allowedGoogleClientId},email=${tokenEmail === normalizedEmail},verified=${isEmailVerified})`);
        } catch {
          verifyReasons.push('oauth:tokeninfo_rejected');
        }
      }

      // Method 2: Cryptographic Firebase Auth ID Token verification using Google's official X.509 public certs
      try {
        const expectedProjectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
        if (!expectedProjectId) {
          console.error('[Security Alert] FIREBASE_PROJECT_ID is not configured; refusing Firebase token verification.');
          verifyReasons.push('firebase:missing_FIREBASE_PROJECT_ID');
        } else {
          const unverified = jwt.decode(trimmed, { complete: true });
          const kid = unverified?.header?.kid;
          const alg = unverified?.header?.alg;
          const iss = String(unverified?.payload?.iss || '');
          const expectedIss = `https://securetoken.google.com/${expectedProjectId}`;

          if (!kid || alg !== 'RS256' || iss !== expectedIss) {
            verifyReasons.push(`firebase:header_or_iss_mismatch(alg=${alg},iss=${iss})`);
          } else {
            const certsRes = await axios.get(
              'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com',
              { timeout: 6000 }
            );
            const cert = certsRes.data?.[kid];
            if (!cert) {
              verifyReasons.push('firebase:cert_kid_not_found');
            } else {
              const payload = jwt.verify(trimmed, cert, {
                algorithms: ['RS256'],
                audience: expectedProjectId,
                issuer: expectedIss
              });
              const tokenEmail = (payload.email || payload.firebase?.identities?.email?.[0] || '').toLowerCase().trim();
              const isEmailVerified = payload.email_verified === true || payload.firebase?.sign_in_provider === 'google.com';
              if (tokenEmail && tokenEmail === normalizedEmail && isEmailVerified && payload.sub) {
                isVerified = true;
                verifiedEmail = tokenEmail;
                verifiedSub = String(payload.sub).trim();
                break;
              }
              verifyReasons.push(`firebase:claim_mismatch(emailMatch=${tokenEmail === normalizedEmail},verified=${isEmailVerified},hasSub=${Boolean(payload.sub)})`);
            }
          }
        }
      } catch (jwtErr) {
        console.warn('[Security Alert] Firebase JWT verification failed:', jwtErr.message);
        verifyReasons.push(`firebase:jwt_err(${jwtErr.message})`);
      }
    }

    if (!isVerified || !verifiedEmail || verifiedEmail !== normalizedEmail) {
      console.warn(`[Security Alert] Google authentication verification failed: payload=${normalizedEmail}, reasons=${verifyReasons.join('; ')}`);
      return res.status(401).json({ error: 'Invalid or expired Google authentication token. Please sign in again.' });
    }
    // ────────────────────────────────────────────────────────────────────────

    // Check if user already exists: prefer requestedRole, then Supplier (seller portal default), then any account
    let user = null;
    if (requestedRole) {
      user = await User.findOne({ email: normalizedEmail, role: requestedRole });
    }
    if (!user) {
      user = await User.findOne({ email: normalizedEmail, role: 'Supplier' });
    }
    if (!user) {
      user = await User.findOne({ email: normalizedEmail });
    }

    let isNewUser = false;

    if (!user) {
      if (req.body.isSignUp === false) {
        return res.status(401).json({
          error: 'No account found for this Google email. Please check your email or Sign Up first.'
        });
      }
      if (!hasDpdpConsent(req.body)) {
        return res.status(400).json({
          error: 'DPDP Act Consent Required: Please confirm you are 18+ and agree to the Terms & Privacy Policy before creating an account.',
          requiresDpdpConsent: true
        });
      }
      isNewUser = true;
      const salt = await bcrypt.genSalt(10);
      const dummyPassword = await bcrypt.hash(`google-auth-${crypto.randomBytes(24).toString('hex')}`, salt);

      // Check for referrer if referral code provided
      let referrer = null;
      if (usedReferralCode && usedReferralCode.trim()) {
        referrer = await User.findOne({ referralCode: usedReferralCode.trim().toUpperCase() });
      }

      const newReferralCode = await generateReferralCode();

      const effectiveGoogleId = verifiedSub || (googleId && String(googleId).trim()) || '';

      user = await User.create({
        email: normalizedEmail,
        fullName: fullName || normalizedEmail.split('@')[0],
        avatarUrl: avatarUrl || '',
        googleId: effectiveGoogleId,
        authProvider: 'google',
        passwordHash: dummyPassword,
        role: requestedRole || 'Supplier',
        isEmailVerified: true,
        isPhoneVerified: false,
        referralCode: newReferralCode,
        referredBy: referrer ? referrer._id : null,
        consentRecord: buildConsentRecord(req)
      });
    } else {
      const effectiveGoogleId = verifiedSub || (googleId && String(googleId).trim()) || '';
      if (!user.googleId && effectiveGoogleId) user.googleId = effectiveGoogleId;
      if (!user.avatarUrl && avatarUrl) user.avatarUrl = avatarUrl;
      user.isEmailVerified = true;
      if (!user.referralCode) {
        user.referralCode = await generateReferralCode();
      }
      await user.save();
    }

    // Sync Pro status from verified sibling account under same email if active
    if (!user.isPro) {
      const proSibling = await User.findOne({ email: normalizedEmail, isEmailVerified: true, isPro: true });
      if (proSibling && isProSubscriptionActive(proSibling)) {
        user.isPro = true;
        user.proPlan = proSibling.proPlan || 'Pro';
        user.proUpgradedAt = proSibling.proUpgradedAt;
        await user.save();
      }
    }
    await syncVerifiedKycFromSibling(user);

    // Sync user-set password from verified sibling account under same email if missing on this role
    if (!user.passwordSetByUser && user.isEmailVerified === true) {
      const pwdSibling = await User.findOne({
        _id: { $ne: user._id },
        email: normalizedEmail,
        isEmailVerified: true,
        passwordSetByUser: true
      }).select('+passwordHash');
      if (pwdSibling?.passwordHash) {
        user.passwordHash = pwdSibling.passwordHash;
        user.authProvider = 'local';
        user.passwordSetByUser = true;
        await user.save();
      }
    }

    const requiresPhoneVerification = isGooglePhoneVerificationPending(user);
    const accessToken = requiresPhoneVerification
      ? generatePhoneVerificationToken(user)
      : generateAccessToken(user);
    setAuthCookie(res, accessToken);

    res.json({
      accessToken,
      isNewUser,
      requiresPhoneVerification,
      user: formatUserResponse(user)
    });
  } catch (error) {
    console.error('Google Auth Error:', error);
    res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
};

/**
 * @desc    Switch active user role between Supplier and Receiver
 * @route   POST /api/v1/auth/switch-role
 * @access  Private
 */
const switchRole = async (req, res) => {
  const { targetRole } = req.body;
  const role = targetRole === 'Supplier' ? 'Supplier' : 'Receiver';

  try {
    const currentUser = req.user;
    if (!currentUser) {
      return res.status(401).json({ error: 'Not authorized' });
    }
    if (currentUser.isSuspended) {
      return res.status(403).json({
        error: 'Your account has been suspended. Role switching is disabled.',
        isSuspended: true
      });
    }

    if (currentUser.role === role) {
      return res.json({
        accessToken: generateAccessToken(currentUser),
        isNewAccount: false,
        user: formatUserResponse(currentUser, role)
      });
    }

    // Check if user has an existing alternate account with target role under same verified email
    const alternateUser = await User.findOne({
      email: currentUser.email.toLowerCase().trim(),
      role: role
    });

    if (alternateUser) {
      if (alternateUser.isSuspended) {
        return res.status(403).json({
          error: 'Target role account is suspended. Please contact support@securekaro.in.',
          isSuspended: true
        });
      }
      if (!currentUser.isEmailVerified || !alternateUser.isEmailVerified) {
        return res.status(403).json({
          error: 'Email verification is required on both accounts before switching to an existing alternate role.'
        });
      }
      if (!alternateUser.phone && currentUser.phone) {
        alternateUser.phone = currentUser.phone;
      }
      // Ensure alternate account inherits Pro status if currentUser is Pro
      if (isProSubscriptionActive(currentUser) && !alternateUser.isPro) {
        alternateUser.isPro = true;
        alternateUser.proPlan = currentUser.proPlan || 'Pro';
        alternateUser.proUpgradedAt = currentUser.proUpgradedAt || new Date();
      }
      if (currentUser.passwordSetByUser && !alternateUser.passwordSetByUser) {
        const fullCurrent = await User.findById(currentUser._id).select('+passwordHash');
        if (fullCurrent?.passwordHash) {
          alternateUser.passwordHash = fullCurrent.passwordHash;
          alternateUser.authProvider = 'local';
          alternateUser.passwordSetByUser = true;
        }
      }
      await alternateUser.save();
      await syncVerifiedKycFromSibling(alternateUser);
      const accessToken = generateAccessToken(alternateUser);
      setAuthCookie(res, accessToken);
      return res.json({
        accessToken,
        isNewAccount: false,
        user: formatUserResponse(alternateUser, role)
      });
    }

    // ── TRUE DUAL-ACCOUNT ISOLATION ─────────────────────────────────────────
    // No alternate account exists — auto-create a NEW isolated document for
    // the target role. The original account is NEVER mutated or deleted.
    //
    // What is CLONED   → identity: name, avatar, phone, bankDetails, credentials, Pro status
    // What starts FRESH → wallet, cashback, escrow interest, withdrawals (all 0)
    let newAccount;
    try {
      let targetPasswordHash = currentUser.passwordHash;
      if (!targetPasswordHash) {
        const fullUser = await User.findById(currentUser._id).select('+passwordHash');
        targetPasswordHash = fullUser?.passwordHash || (await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10));
      }
      newAccount = await User.create({
        email: currentUser.email,
        passwordHash: targetPasswordHash,
        authProvider: currentUser.authProvider || 'local',
        passwordSetByUser: Boolean(currentUser.passwordSetByUser),
        phone: currentUser.phone || undefined,
        fullName: currentUser.fullName,
        avatarUrl: currentUser.avatarUrl || '',
        googleId: currentUser.googleId || '',
        role,
        bankDetails: {
          accountHolderName: currentUser.bankDetails?.accountHolderName || '',
          accountNumber: currentUser.bankDetails?.accountNumber || '',
          ifscCode: currentUser.bankDetails?.ifscCode || '',
          bankName: currentUser.bankDetails?.bankName || '',
          upiId: currentUser.bankDetails?.upiId || ''
        },
        isEmailVerified: currentUser.isEmailVerified || false,
        isPhoneVerified: currentUser.isPhoneVerified || false,
        walletBalance: 0,
        cashbackBalance: 0,
        totalEscrowInterestEarned: 0,
        totalCashbackEarned: 0,
        totalWithdrawn: 0,
        isPro: isProSubscriptionActive(currentUser),
        proPlan: currentUser.proPlan || (currentUser.isPro ? 'Pro' : 'Standard'),
        ...(currentUser.kycStatus === 'verified' || currentUser.kycTier === 'instant' || currentUser.kycTier === 'full' || currentUser.kycFullStatus === 'approved'
          ? {
              kycStatus: 'verified',
              kycTier: (currentUser.kycTier === 'full' || currentUser.kycFullStatus === 'approved') ? 'full' : 'instant',
              kycFullStatus: (currentUser.kycTier === 'full' || currentUser.kycFullStatus === 'approved') ? 'approved' : 'none',
              kycVerifiedName: currentUser.kycVerifiedName || '',
              kycPanMasked: currentUser.kycPanMasked || '',
              kycAadhaarLast4: currentUser.kycAadhaarLast4 || '',
              kycVerifiedAt: currentUser.kycVerifiedAt || new Date(),
              ...(currentUser.kycFullApprovedAt ? { kycFullApprovedAt: currentUser.kycFullApprovedAt } : {})
            }
          : {}),
        proUpgradedAt: currentUser.proUpgradedAt || (currentUser.isPro ? new Date() : null)
      });
    } catch (createErr) {
      // Race condition: another concurrent request already created this account
      if (createErr.code === 11000) {
        const raceAccount = await User.findOne({
          email: currentUser.email.toLowerCase().trim(),
          role
        });
        if (raceAccount) {
          if (currentUser.isEmailVerified !== true || raceAccount.isEmailVerified !== true) {
            return res.status(403).json({
              error: 'Both accounts must have a verified email address to switch roles safely.'
            });
          }
          if (isProSubscriptionActive(currentUser) && !raceAccount.isPro) {
            raceAccount.isPro = true;
            raceAccount.proPlan = currentUser.proPlan || 'Pro';
            raceAccount.proUpgradedAt = currentUser.proUpgradedAt;
            await raceAccount.save();
          }
          return res.json({
            accessToken: generateAccessToken(raceAccount),
            isNewAccount: false,
            user: formatUserResponse(raceAccount, role)
          });
        }
      }
      throw createErr;
    }

    const accessToken = generateAccessToken(newAccount);
    setAuthCookie(res, accessToken);
    return res.json({
      accessToken,
      isNewAccount: true,
      user: formatUserResponse(newAccount, role)
    });
  } catch (error) {
    console.error('Switch Role Error:', error);
    res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
};

/**
 * @desc    Get current authenticated user
 * @route   GET /api/v1/auth/me
 * @access  Private (allows Google-signup users pending phone verification)
 */
const getMe = async (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Not authorized' });
  }
  try {
    await syncVerifiedKycFromSibling(req.user);
  } catch (syncErr) {
    console.warn('[getMe] Sibling KYC sync notice:', syncErr.message);
  }
  return res.json({
    user: formatUserResponse(req.user)
  });
};

const DEMO_ACCOUNT_EMAIL = 'demo@securekaro.in';
const DEMO_ACCOUNT_PASSWORD = process.env.DEMO_ACCOUNT_PASSWORD || '';

const ensureDemoAccount = async () => {
  let user = await User.findOne({ email: DEMO_ACCOUNT_EMAIL, role: 'Supplier' }).select('+passwordHash');
  const expectedHash = await bcrypt.hash(DEMO_ACCOUNT_PASSWORD, 10);

  if (!user) {
    user = await User.create({
      email: DEMO_ACCOUNT_EMAIL,
      passwordHash: expectedHash,
      authProvider: 'local',
      passwordSetByUser: true,
      phone: '9999900001',
      fullName: 'SecureKaro Demo Seller',
      role: 'Supplier',
      isAdmin: false,
      isEmailVerified: true,
      isPhoneVerified: true,
      address: '100 Demo Business Park, Sector 5',
      city: 'Kolkata',
      state: 'West Bengal',
      pincode: '700091',
      pickupAddress: {
        line1: '100 Demo Business Park, Sector 5',
        city: 'Kolkata',
        state: 'West Bengal',
        pincode: '700091'
      },
      referralCode: 'DEMO' + crypto.randomBytes(3).toString('hex').toUpperCase(),
      consentRecord: {
        accepted: true,
        version: '1.0',
        acceptedAt: new Date()
      }
    });
  } else {
    let changed = false;
    const passwordMatches = user.passwordHash ? await bcrypt.compare(DEMO_ACCOUNT_PASSWORD, user.passwordHash) : false;
    if (!passwordMatches) {
      user.passwordHash = expectedHash;
      changed = true;
    }
    if (user.isAdmin) { user.isAdmin = false; changed = true; }
    if (!user.passwordSetByUser) { user.passwordSetByUser = true; changed = true; }
    if (user.authProvider !== 'local') { user.authProvider = 'local'; changed = true; }
    if (!user.isEmailVerified) { user.isEmailVerified = true; changed = true; }
    if (!user.isPhoneVerified) { user.isPhoneVerified = true; changed = true; }
    if (user.failedLoginAttempts > 0 || user.lockUntil) {
      user.failedLoginAttempts = 0;
      user.lockUntil = null;
      changed = true;
    }
    if (changed) await user.save();
  }
  return user;
};

// @desc    Sign in to dedicated non-admin Demo Supplier account (for reviewer/visitor evaluation)
// @route   POST /api/v1/auth/demo-login
// @access  Public (rate-limited)
const demoLogin = async (req, res) => {
  if (process.env.NODE_ENV === 'production' && process.env.ENABLE_DEMO_LOGIN !== 'true') {
    return res.status(404).json({ error: 'Not found' });
  }
  if (!DEMO_ACCOUNT_PASSWORD) {
    return res.status(503).json({ error: 'Demo login is not configured.' });
  }
  try {
    const user = await ensureDemoAccount();

    const accessToken = generateAccessToken(user);
    setAuthCookie(res, accessToken);

    return res.json({
      accessToken,
      user: formatUserResponse(user)
    });
  } catch (error) {
    console.error('Demo Login Error:', error);
    return res.status(500).json({ error: 'Unable to access demo account right now. Please try again.' });
  }
};

module.exports = {
  setIpLockout,
  signup,
  login,
  demoLogin,
  sendOtp,
  verifyOtp,
  sendEmailOtp,
  verifyEmailOtp,
  forgotPassword,
  resetPassword,
  googleAuth,
  switchRole,
  getMe,
  logout,
  syncVerifiedKycFromSibling
};


