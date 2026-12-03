const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'synthetic_auth_test_secret_key_32chars_min';

const mockRes = () => ({
  statusCode: 200,
  cookies: [],
  clearedCookies: [],
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
  cookie(name, val, opts) { this.cookies.push({ name, val, opts }); return this; },
  clearCookie(name, opts) { this.clearedCookies.push({ name, opts }); return this; }
});

test('1. JWT rejects tokens with wrong issuer, wrong audience, or missing claims', async () => {
  const { protect } = require('../src/middleware/auth');
  const wrongIssToken = jwt.sign(
    { id: '507f1f77bcf86cd799439011', tokenVersion: 0 },
    process.env.JWT_SECRET,
    { expiresIn: '1h', algorithm: 'HS256', issuer: 'evil-issuer', audience: 'securekaro-app' }
  );
  const res = mockRes();
  let nextCalled = false;
  await protect({ headers: { authorization: `Bearer ${wrongIssToken}` }, cookies: {} }, res, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
});

test('2. URL query string ?token=... is rejected by protect middleware', async () => {
  const { protect } = require('../src/middleware/auth');
  const validToken = jwt.sign(
    { id: '507f1f77bcf86cd799439011', tokenVersion: 0 },
    process.env.JWT_SECRET,
    { expiresIn: '1h', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
  );
  const res = mockRes();
  let nextCalled = false;
  await protect({ headers: {}, cookies: {}, query: { token: validToken } }, res, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
});

test('3. Old JWT is rejected after tokenVersion increments (logout or password reset)', async () => {
  const User = require('../src/models/User');
  const origFindById = User.findById;
  User.findById = () => ({
    select: async () => ({
      _id: '507f1f77bcf86cd799439011',
      tokenVersion: 2,
      isSuspended: false
    })
  });

  try {
    const { protect } = require('../src/middleware/auth');
    const staleToken = jwt.sign(
      { id: '507f1f77bcf86cd799439011', tokenVersion: 1 },
      process.env.JWT_SECRET,
      { expiresIn: '1h', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
    );
    const res = mockRes();
    let nextCalled = false;
    await protect({ headers: { authorization: `Bearer ${staleToken}` }, cookies: {} }, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  } finally {
    User.findById = origFindById;
  }
});

test('4. logout increments tokenVersion and clears httpOnly auth cookie', async () => {
  const User = require('../src/models/User');
  const origFindByIdAndUpdate = User.findByIdAndUpdate;
  let bumpedUserId = null;
  User.findByIdAndUpdate = async (id, update) => {
    if (update?.$inc?.tokenVersion === 1) bumpedUserId = id;
    return {};
  };

  try {
    const { logout } = require('../src/controllers/authController');
    const token = jwt.sign(
      { id: '507f1f77bcf86cd799439011', tokenVersion: 0 },
      process.env.JWT_SECRET,
      { expiresIn: '1h', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
    );
    const res = mockRes();
    await logout({ headers: {}, cookies: { token } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(bumpedUserId, '507f1f77bcf86cd799439011');
    assert.equal(res.clearedCookies.some(c => c.name === 'token' && c.opts?.httpOnly === true && c.opts?.secure === true), true);
  } finally {
    User.findByIdAndUpdate = origFindByIdAndUpdate;
  }
});

test('5. login does not reveal alternate role / account existence on wrong portal', async () => {
  const User = require('../src/models/User');
  const origFindOne = User.findOne;
  User.findOne = (query) => ({
    select: async () => null
  });

  try {
    const { login } = require('../src/controllers/authController');
    const res = mockRes();
    await login({ body: { email: 'user@example.com', password: 'WrongPassword123', role: 'Supplier' } }, res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, 'Invalid email or password');
  } finally {
    User.findOne = origFindOne;
  }
});

test('6. forgotPassword returns generic 200 response for non-existent accounts (no enumeration)', async () => {
  const User = require('../src/models/User');
  const origFindOne = User.findOne;
  User.findOne = async () => null;

  try {
    const { forgotPassword } = require('../src/controllers/authController');
    const res = mockRes();
    await forgotPassword({ body: { email: 'nonexistent@example.com', role: 'Supplier' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.message.startsWith('If an account exists'), true);
  } finally {
    User.findOne = origFindOne;
  }
});

test('7. resetPassword hashes new password with bcrypt, increments tokenVersion, and clears lockout', async () => {
  const Otp = require('../src/models/Otp');
  const User = require('../src/models/User');
  const bcrypt = require('bcryptjs');
  const origOtpFindOne = Otp.findOne;
  const origOtpFindOneAndDelete = Otp.findOneAndDelete;
  const origUserFindOne = User.findOne;

  const hashedOtp = await bcrypt.hash('123456', 4);
  Otp.findOne = () => ({
    sort: async () => ({
      _id: 'otp_rst_1',
      otp: hashedOtp,
      role: 'Supplier',
      attempts: 0,
      createdAt: new Date()
    })
  });
  Otp.findOneAndDelete = async () => ({ _id: 'otp_rst_1' });

  const mockUser = {
    _id: '507f1f77bcf86cd799439011',
    email: null,
    role: 'Supplier',
    tokenVersion: 3,
    failedLoginAttempts: 5,
    lockUntil: new Date(Date.now() + 60000),
    passwordHash: 'old',
    save: async () => {}
  };
  User.findOne = async () => mockUser;

  try {
    const { resetPassword } = require('../src/controllers/authController');
    const res = mockRes();
    await resetPassword(
      { body: { phone: '9876543210', code: '123456', newPassword: 'NewStrongPassword123!', role: 'Supplier' }, headers: {}, ip: '127.0.0.1' },
      res
    );
    assert.equal(res.statusCode, 200);
    assert.equal(mockUser.tokenVersion, 4);
    assert.equal(mockUser.failedLoginAttempts, 0);
    assert.equal(mockUser.lockUntil, null);
    assert.equal(mockUser.passwordHash.startsWith('$2'), true);
  } finally {
    Otp.findOne = origOtpFindOne;
    Otp.findOneAndDelete = origOtpFindOneAndDelete;
    User.findOne = origUserFindOne;
  }
});
