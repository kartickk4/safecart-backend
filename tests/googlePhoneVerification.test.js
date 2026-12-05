const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const axios = require('axios');

process.env.JWT_SECRET = 'synthetic_google_phone_test_secret_32chars_min';
process.env.GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';

const mockRes = () => ({
  statusCode: 200,
  headers: {},
  cookies: [],
  clearedCookies: [],
  body: null,
  status(code) { this.statusCode = code; return this; },
  setHeader(k, v) { this.headers[k] = v; },
  json(payload) { this.body = payload; return this; },
  cookie(name, val, opts) { this.cookies.push({ name, val, opts }); return this; },
  clearCookie(name, opts) { this.clearedCookies.push({ name, opts }); return this; }
});

test('1. googleAuth for new user issues scoped pending token and requiresPhoneVerification=true', async () => {
  const User = require('../src/models/User');
  const origAxiosGet = axios.get;
  const origUserFindOne = User.findOne;
  const origUserCreate = User.create;

  axios.get = async () => ({
    data: {
      email: 'newgoogle@example.com',
      email_verified: true,
      aud: process.env.GOOGLE_CLIENT_ID,
      sub: 'google-sub-123'
    }
  });

  let createdDoc = null;
  User.findOne = async () => null;
  User.create = async (doc) => {
    createdDoc = {
      _id: '507f1f77bcf86cd799439055',
      tokenVersion: 0,
      ...doc
    };
    return createdDoc;
  };

  try {
    const { googleAuth } = require('../src/controllers/authController');
    const req = {
      body: {
        email: 'newgoogle@example.com',
        fullName: 'Google User',
        googleOAuthIdToken: 'mock-google-id-token',
        agreedToDpdpConsent: true,
        role: 'Supplier'
      },
      headers: {},
      ip: '127.0.0.1'
    };
    const res = mockRes();
    await googleAuth(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.isNewUser, true);
    assert.equal(res.body.requiresPhoneVerification, true);
    assert.equal(res.body.user.requiresPhoneVerification, true);
    assert.equal(res.body.user.isPhoneVerified, false);
    assert.equal(createdDoc.authProvider, 'google');
    assert.equal(createdDoc.googleId, 'google-sub-123');
    assert.equal(createdDoc.isPhoneVerified, false);

    const decoded = jwt.verify(res.body.accessToken, process.env.JWT_SECRET);
    assert.equal(decoded.scope, 'phone_verification');
    assert.equal(decoded.phoneVerificationPending, true);
    assert.equal(res.cookies.some(c => c.name === 'token' && c.val === res.body.accessToken), true);
  } finally {
    axios.get = origAxiosGet;
    User.findOne = origUserFindOne;
    User.create = origUserCreate;
  }
});

test('2. protect blocks Google-signup user without verified phone on dashboard/protected APIs with 403', async () => {
  const User = require('../src/models/User');
  const origFindById = User.findById;

  User.findById = () => ({
    select: async () => ({
      _id: '507f1f77bcf86cd799439055',
      email: 'newgoogle@example.com',
      authProvider: 'google',
      googleId: 'google-sub-123',
      phone: undefined,
      isPhoneVerified: false,
      isSuspended: false,
      tokenVersion: 0
    })
  });

  try {
    const { protect } = require('../src/middleware/auth');
    const pendingToken = jwt.sign(
      { id: '507f1f77bcf86cd799439055', tokenVersion: 0, scope: 'phone_verification', phoneVerificationPending: true },
      process.env.JWT_SECRET,
      { expiresIn: '1h', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
    );
    const regularToken = jwt.sign(
      { id: '507f1f77bcf86cd799439055', tokenVersion: 0 },
      process.env.JWT_SECRET,
      { expiresIn: '1h', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
    );

    for (const [method, url, token] of [
      ['GET', '/api/v1/shipments', pendingToken],
      ['GET', '/api/v1/wallet', regularToken],
      ['PUT', '/api/v1/profile', pendingToken],
      ['POST', '/api/v1/auth/switch-role', pendingToken]
    ]) {
      const res = mockRes();
      let nextCalled = false;
      await protect(
        { method, originalUrl: url, headers: { authorization: `Bearer ${token}` }, cookies: {} },
        res,
        () => { nextCalled = true; }
      );
      assert.equal(nextCalled, false, `Expected ${method} ${url} to be blocked`);
      assert.equal(res.statusCode, 403);
      assert.equal(res.body.error, 'Phone verification is required to complete signup.');
      assert.equal(res.body.requiresPhoneVerification, true);
    }
  } finally {
    User.findById = origFindById;
  }
});

test('3. protect allows Google-signup user pending phone verification on OTP, me, profile GET, and logout routes', async () => {
  const User = require('../src/models/User');
  const origFindById = User.findById;

  User.findById = () => ({
    select: async () => ({
      _id: '507f1f77bcf86cd799439055',
      email: 'newgoogle@example.com',
      authProvider: 'google',
      googleId: 'google-sub-123',
      phone: undefined,
      isPhoneVerified: false,
      isSuspended: false,
      tokenVersion: 0
    })
  });

  try {
    const { protect } = require('../src/middleware/auth');
    const pendingToken = jwt.sign(
      { id: '507f1f77bcf86cd799439055', tokenVersion: 0, scope: 'phone_verification', phoneVerificationPending: true },
      process.env.JWT_SECRET,
      { expiresIn: '1h', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
    );

    for (const [method, url] of [
      ['GET', '/api/v1/auth/me'],
      ['GET', '/api/v1/profile'],
      ['POST', '/api/v1/profile/send-phone-otp'],
      ['POST', '/api/v1/profile/verify-phone-otp'],
      ['POST', '/api/v1/auth/send-otp'],
      ['POST', '/api/v1/auth/verify-otp'],
      ['POST', '/api/v1/auth/logout']
    ]) {
      const res = mockRes();
      let nextCalled = false;
      await protect(
        { method, originalUrl: url, headers: { authorization: `Bearer ${pendingToken}` }, cookies: {} },
        res,
        () => { nextCalled = true; }
      );
      assert.equal(nextCalled, true, `Expected ${method} ${url} to be allowed`);
      assert.equal(res.statusCode, 200);
    }
  } finally {
    User.findById = origFindById;
  }
});

test('4. profileController.verifyPhoneOtp saves phone, sets isPhoneVerified=true, and issues full session token + cookie', async () => {
  const Otp = require('../src/models/Otp');
  const User = require('../src/models/User');
  const origOtpFindOne = Otp.findOne;
  const origOtpFindOneAndDelete = Otp.findOneAndDelete;
  const origUserFind = User.find;
  const origUserFindById = User.findById;
  const origUserUpdateMany = User.updateMany;

  const hashed = await bcrypt.hash('123456', 4);
  Otp.findOne = () => ({ sort: async () => ({ _id: 'otp_g_1', otp: hashed, attempts: 0, createdAt: new Date() }) });
  Otp.findOneAndDelete = async () => ({ _id: 'otp_g_1' });
  User.find = async () => [];
  User.updateMany = async () => ({ modifiedCount: 0 });

  const mockUser = {
    _id: '507f1f77bcf86cd799439055',
    email: 'newgoogle@example.com',
    role: 'Supplier',
    authProvider: 'google',
    googleId: 'google-sub-123',
    phone: undefined,
    isEmailVerified: true,
    isPhoneVerified: false,
    tokenVersion: 0,
    save: async () => {},
    toObject() { return { ...this }; }
  };

  User.findById = () => ({
    select: async () => ({ phone: mockUser.phone, isPhoneVerified: mockUser.isPhoneVerified }),
    then: (resolve, reject) => Promise.resolve(mockUser).then(resolve, reject)
  });

  try {
    const { verifyPhoneOtp } = require('../src/controllers/profileController');
    const res = mockRes();
    await verifyPhoneOtp(
      { user: { _id: mockUser._id, role: 'Supplier', email: mockUser.email }, body: { phone: '9876543210', otp: '123456' } },
      res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(mockUser.phone, '9876543210');
    assert.equal(mockUser.isPhoneVerified, true);
    assert.equal(res.body.isPhoneVerified, true);
    assert.equal(res.body.user.requiresPhoneVerification, false);
    assert.ok(res.body.accessToken);
    const decoded = jwt.verify(res.body.accessToken, process.env.JWT_SECRET);
    assert.equal(decoded.scope, undefined);
    assert.equal(decoded.phoneVerificationPending, undefined);
    assert.equal(res.cookies.some(c => c.name === 'token' && c.val === res.body.accessToken), true);
  } finally {
    Otp.findOne = origOtpFindOne;
    Otp.findOneAndDelete = origOtpFindOneAndDelete;
    User.find = origUserFind;
    User.findById = origUserFindById;
    User.updateMany = origUserUpdateMany;
  }
});

test('5. authController.verifyOtp with authenticated Google-signup user saves phone, isPhoneVerified=true, and issues full token', async () => {
  const Otp = require('../src/models/Otp');
  const User = require('../src/models/User');
  const origOtpFindOne = Otp.findOne;
  const origOtpFindOneAndDelete = Otp.findOneAndDelete;
  const origUserFind = User.find;
  const origUserFindById = User.findById;
  const origUserUpdateMany = User.updateMany;

  const hashed = await bcrypt.hash('123456', 4);
  Otp.findOne = () => ({ sort: async () => ({ _id: 'otp_g_2', otp: hashed, purpose: 'verification', attempts: 0, createdAt: new Date() }) });
  Otp.findOneAndDelete = async () => ({ _id: 'otp_g_2' });
  User.find = async () => [];
  User.updateMany = async () => ({ modifiedCount: 0 });

  const mockUser = {
    _id: '507f1f77bcf86cd799439055',
    email: 'newgoogle@example.com',
    role: 'Supplier',
    authProvider: 'google',
    googleId: 'google-sub-123',
    phone: undefined,
    isEmailVerified: true,
    isPhoneVerified: false,
    tokenVersion: 0,
    save: async () => {}
  };
  User.findById = async () => mockUser;

  try {
    const { verifyOtp } = require('../src/controllers/authController');
    const pendingToken = jwt.sign(
      { id: mockUser._id, tokenVersion: 0, scope: 'phone_verification', phoneVerificationPending: true },
      process.env.JWT_SECRET,
      { expiresIn: '1h', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
    );
    const res = mockRes();
    await verifyOtp(
      {
        body: { phone: '9876543210', code: '123456', role: 'Supplier', purpose: 'verification' },
        headers: { authorization: `Bearer ${pendingToken}` },
        cookies: {},
        ip: '127.0.0.1'
      },
      res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(mockUser.phone, '9876543210');
    assert.equal(mockUser.isPhoneVerified, true);
    assert.equal(res.body.verified, true);
    assert.equal(res.body.isPhoneVerified, true);
    assert.equal(res.body.user.requiresPhoneVerification, false);
    assert.ok(res.body.accessToken);
    const decoded = jwt.verify(res.body.accessToken, process.env.JWT_SECRET);
    assert.equal(decoded.scope, undefined);
    assert.equal(res.cookies.some(c => c.name === 'token' && c.val === res.body.accessToken), true);
  } finally {
    Otp.findOne = origOtpFindOne;
    Otp.findOneAndDelete = origOtpFindOneAndDelete;
    User.find = origUserFind;
    User.findById = origUserFindById;
    User.updateMany = origUserUpdateMany;
  }
});

test('6. Verified Google user and legacy email/password user are NOT blocked by protect', async () => {
  const User = require('../src/models/User');
  const origFindById = User.findById;

  const { protect } = require('../src/middleware/auth');
  const fullToken = jwt.sign(
    { id: '507f1f77bcf86cd799439055', tokenVersion: 0 },
    process.env.JWT_SECRET,
    { expiresIn: '1h', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
  );

  try {
    // Case A: Google user after phone verification
    User.findById = () => ({
      select: async () => ({
        _id: '507f1f77bcf86cd799439055',
        authProvider: 'google',
        googleId: 'google-sub-123',
        phone: '9876543210',
        isPhoneVerified: true,
        isSuspended: false,
        tokenVersion: 0
      })
    });
    const resGoogleVerified = mockRes();
    let nextGoogle = false;
    await protect(
      { method: 'GET', originalUrl: '/api/v1/shipments', headers: { authorization: `Bearer ${fullToken}` }, cookies: {} },
      resGoogleVerified,
      () => { nextGoogle = true; }
    );
    assert.equal(nextGoogle, true);

    // Case B: Legacy email/password user (authProvider='local', phone present, isPhoneVerified=false)
    User.findById = () => ({
      select: async () => ({
        _id: '507f1f77bcf86cd799439055',
        authProvider: 'local',
        googleId: '',
        phone: '9876543210',
        isPhoneVerified: false,
        isSuspended: false,
        tokenVersion: 0
      })
    });
    const resLegacy = mockRes();
    let nextLegacy = false;
    await protect(
      { method: 'GET', originalUrl: '/api/v1/shipments', headers: { authorization: `Bearer ${fullToken}` }, cookies: {} },
      resLegacy,
      () => { nextLegacy = true; }
    );
    assert.equal(nextLegacy, true);
  } finally {
    User.findById = origFindById;
  }
});
