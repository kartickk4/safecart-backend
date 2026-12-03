const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'synthetic_otp_test_jwt_secret_32chars_min';

const mockRes = () => ({
  statusCode: 200,
  headers: {},
  body: null,
  status(code) { this.statusCode = code; return this; },
  setHeader(k, v) { this.headers[k] = v; },
  json(payload) { this.body = payload; return this; },
  cookie() { return this; }
});

test('1. Incorrect OTP is rejected and increments attempt counter', async () => {
  const Otp = require('../src/models/Otp');
  const origFindOne = Otp.findOne;
  const origFindOneAndUpdate = Otp.findOneAndUpdate;
  let incremented = false;
  const hashed = await bcrypt.hash('654321', 4);

  Otp.findOne = () => ({
    sort: async () => ({
      _id: 'otp_wrong_1',
      otp: hashed,
      purpose: 'auth',
      attempts: 0,
      createdAt: new Date()
    })
  });
  Otp.findOneAndUpdate = async (_q, update) => {
    if (update?.$inc?.attempts === 1) incremented = true;
    return {};
  };

  try {
    const { verifyOtp } = require('../src/controllers/authController');
    const req = { body: { phone: '9876543210', code: '000000', role: 'Supplier' }, headers: {}, ip: '127.0.0.1' };
    const res = mockRes();
    await verifyOtp(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(incremented, true);
  } finally {
    Otp.findOne = origFindOne;
    Otp.findOneAndUpdate = origFindOneAndUpdate;
  }
});

test('2. Expired OTP (> 3 minutes) is rejected and deleted on server', async () => {
  const Otp = require('../src/models/Otp');
  const origFindOne = Otp.findOne;
  const origDeleteOne = Otp.deleteOne;
  let deleted = false;
  const hashed = await bcrypt.hash('123456', 4);

  Otp.findOne = () => ({
    sort: async () => ({
      _id: 'otp_exp_1',
      otp: hashed,
      purpose: 'auth',
      attempts: 0,
      createdAt: new Date(Date.now() - 4 * 60 * 1000) // 4 minutes ago
    })
  });
  Otp.deleteOne = async () => { deleted = true; return {}; };

  try {
    const { verifyOtp } = require('../src/controllers/authController');
    const req = { body: { phone: '9876543210', code: '123456', role: 'Supplier' }, headers: {}, ip: '127.0.0.1' };
    const res = mockRes();
    await verifyOtp(req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(deleted, true);
  } finally {
    Otp.findOne = origFindOne;
    Otp.deleteOne = origDeleteOne;
  }
});

test('3. Reusing a previously consumed OTP is rejected', async () => {
  const Otp = require('../src/models/Otp');
  const origFindOne = Otp.findOne;
  const origFindOneAndDelete = Otp.findOneAndDelete;
  const hashed = await bcrypt.hash('123456', 4);
  let consumed = false;

  Otp.findOne = () => ({
    sort: async () => (consumed ? null : {
      _id: 'otp_reuse_1',
      otp: hashed,
      purpose: 'verification',
      attempts: 0,
      createdAt: new Date()
    })
  });
  Otp.findOneAndDelete = async () => {
    if (consumed) return null;
    consumed = true;
    return { _id: 'otp_reuse_1' };
  };

  try {
    const { verifyOtp } = require('../src/controllers/authController');
    const req = {
      body: { phone: '9876543210', code: '123456', role: 'Supplier', purpose: 'verification' },
      headers: {},
      ip: '127.0.0.1'
    };
    const res1 = mockRes();
    await verifyOtp(req, res1);
    assert.equal(res1.statusCode, 200);
    assert.equal(res1.body.verified, true);

    const res2 = mockRes();
    await verifyOtp(req, res2);
    assert.equal(res2.statusCode, 400);
  } finally {
    Otp.findOne = origFindOne;
    Otp.findOneAndDelete = origFindOneAndDelete;
  }
});

test('4. Resending OTP deletes previous OTP challenge', async () => {
  const Otp = require('../src/models/Otp');
  const User = require('../src/models/User');
  const origDeleteMany = Otp.deleteMany;
  const origCreate = Otp.create;
  const origUserFind = User.find;
  let deleteManyCalled = false;
  let createdHashed = '';

  User.find = async () => [];
  Otp.deleteMany = async () => { deleteManyCalled = true; return {}; };
  Otp.create = async (doc) => { createdHashed = doc.otp; return doc; };

  try {
    const { sendOtp } = require('../src/controllers/authController');
    const req = { body: { phone: '9876543299', role: 'Supplier' }, headers: {}, ip: '127.0.0.1' };
    const res = mockRes();
    await sendOtp(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(deleteManyCalled, true);
    assert.equal(createdHashed.startsWith('$2'), true); // bcrypt hashed, never plaintext
    assert.equal(res.body.otp, undefined);
    assert.equal(res.body.debugOtp, undefined);
  } finally {
    Otp.deleteMany = origDeleteMany;
    Otp.create = origCreate;
    User.find = origUserFind;
  }
});

test('5. Excessive verification attempts (>= 5) invalidate OTP with 429', async () => {
  const Otp = require('../src/models/Otp');
  const origFindOne = Otp.findOne;
  const origDeleteOne = Otp.deleteOne;
  let invalidated = false;
  const hashed = await bcrypt.hash('123456', 4);

  Otp.findOne = () => ({
    sort: async () => ({
      _id: 'otp_attempts_1',
      otp: hashed,
      purpose: 'auth',
      attempts: 5,
      createdAt: new Date()
    })
  });
  Otp.deleteOne = async () => { invalidated = true; return {}; };

  try {
    const { verifyOtp } = require('../src/controllers/authController');
    const req = { body: { phone: '9876543210', code: '123456', role: 'Supplier' }, headers: {}, ip: '127.0.0.1' };
    const res = mockRes();
    await verifyOtp(req, res);
    assert.equal(res.statusCode, 429);
    assert.equal(invalidated, true);
  } finally {
    Otp.findOne = origFindOne;
    Otp.deleteOne = origDeleteOne;
  }
});

test('6. Reusing OTP across different user accounts / roles is rejected', async () => {
  const Otp = require('../src/models/Otp');
  const origFindOne = Otp.findOne;
  const hashed = await bcrypt.hash('123456', 4);

  // OTP was issued for phone 9876543210 and role Supplier
  Otp.findOne = (query) => ({
    sort: async () => {
      if (query.identifier === '+919876543210' && query.role === 'Supplier') {
        return { _id: 'otp_bound_1', otp: hashed, purpose: 'auth', attempts: 0, createdAt: new Date() };
      }
      return null;
    }
  });

  try {
    const { verifyOtp } = require('../src/controllers/authController');
    const reqOtherAccount = { body: { phone: '9111111111', code: '123456', role: 'Supplier' }, headers: {}, ip: '127.0.0.1' };
    const res1 = mockRes();
    await verifyOtp(reqOtherAccount, res1);
    assert.equal(res1.statusCode, 400);

    const reqOtherRole = { body: { phone: '9876543210', code: '123456', role: 'Receiver' }, headers: {}, ip: '127.0.0.1' };
    const res2 = mockRes();
    await verifyOtp(reqOtherRole, res2);
    assert.equal(res2.statusCode, 400);
  } finally {
    Otp.findOne = origFindOne;
  }
});

test('7. Reusing verification-purpose OTP for login/signup or password reset is rejected', async () => {
  const Otp = require('../src/models/Otp');
  const origFindOne = Otp.findOne;
  const hashed = await bcrypt.hash('123456', 4);

  Otp.findOne = (query) => ({
    sort: async () => {
      if (query.type === 'phone') {
        return { _id: 'otp_purpose_1', otp: hashed, purpose: 'verification', attempts: 0, createdAt: new Date() };
      }
      return null;
    }
  });

  try {
    const { verifyOtp, resetPassword } = require('../src/controllers/authController');
    // Attempt to use verification OTP for login/signup (no purpose='verification')
    const resAuth = mockRes();
    await verifyOtp({ body: { phone: '9876543210', code: '123456', role: 'Supplier' }, headers: {}, ip: '127.0.0.1' }, resAuth);
    assert.equal(resAuth.statusCode, 400);

    // Attempt to use phone verification OTP for password reset
    const resReset = mockRes();
    await resetPassword({ body: { phone: '9876543210', code: '123456', newPassword: 'NewPassword123!' }, headers: {}, ip: '127.0.0.1' }, resReset);
    assert.equal(resReset.statusCode, 400);
  } finally {
    Otp.findOne = origFindOne;
  }
});

test('8. Concurrent OTP verification allows at most one consumer', async () => {
  const Otp = require('../src/models/Otp');
  const origFindOne = Otp.findOne;
  const origFindOneAndDelete = Otp.findOneAndDelete;
  const hashed = await bcrypt.hash('123456', 4);
  let deletedCount = 0;

  Otp.findOne = () => ({
    sort: async () => ({
      _id: 'otp_concurrent_1',
      otp: hashed,
      purpose: 'verification',
      attempts: 0,
      createdAt: new Date()
    })
  });
  Otp.findOneAndDelete = async () => {
    if (deletedCount > 0) return null;
    deletedCount += 1;
    return { _id: 'otp_concurrent_1' };
  };

  try {
    const { verifyOtp } = require('../src/controllers/authController');
    const makeReq = () => ({
      body: { phone: '9876543210', code: '123456', role: 'Supplier', purpose: 'verification' },
      headers: {},
      ip: '127.0.0.1'
    });
    const r1 = mockRes();
    const r2 = mockRes();
    await Promise.all([verifyOtp(makeReq(), r1), verifyOtp(makeReq(), r2)]);
    const statuses = [r1.statusCode, r2.statusCode].sort();
    assert.deepEqual(statuses, [200, 400]);
  } finally {
    Otp.findOne = origFindOne;
    Otp.findOneAndDelete = origFindOneAndDelete;
  }
});

test('9. Protected endpoint rejects unauthenticated / unverified requests', async () => {
  const { protect } = require('../src/middleware/auth');
  const reqNoAuth = { headers: {}, cookies: {} };
  const resNoAuth = mockRes();
  let nextCalled = false;
  await protect(reqNoAuth, resNoAuth, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(resNoAuth.statusCode, 401);

  const { verifyPhoneOtp } = require('../src/controllers/profileController');
  const Otp = require('../src/models/Otp');
  const User = require('../src/models/User');
  const origOtpFindOne = Otp.findOne;
  const origOtpFindOneAndDelete = Otp.findOneAndDelete;
  const origUserFind = User.find;
  const origUserFindById = User.findById;
  const hashed = await bcrypt.hash('123456', 4);
  Otp.findOne = () => ({ sort: async () => ({ _id: 'o1', otp: hashed, attempts: 0, createdAt: new Date() }) });
  Otp.findOneAndDelete = async () => ({ _id: 'o1' });
  User.find = async () => [];
  User.findById = () => ({ select: async () => ({ phone: '+919999999999', isPhoneVerified: true }) });

  try {
    // Manipulating frontend flag isOldPhoneStep=false without server-signed oldPhoneToken is rejected (403)
    const resBypass = mockRes();
    await verifyPhoneOtp(
      { user: { _id: '507f1f77bcf86cd799439011' }, body: { phone: '9888888888', otp: '123456', isOldPhoneStep: false } },
      resBypass
    );
    assert.equal(resBypass.statusCode, 403);
  } finally {
    Otp.findOne = origOtpFindOne;
    Otp.findOneAndDelete = origOtpFindOneAndDelete;
    User.find = origUserFind;
    User.findById = origUserFindById;
  }
});

test('10. Manipulating client flags (isPhoneVerified, debugOtp, purpose) cannot bypass backend verification', async () => {
  const { verifyOtp } = require('../src/controllers/authController');
  const Otp = require('../src/models/Otp');
  const origFindOne = Otp.findOne;
  const origFindOneAndDelete = Otp.findOneAndDelete;
  const hashed = await bcrypt.hash('123456', 4);
  Otp.findOne = () => ({ sort: async () => ({ _id: 'o2', otp: hashed, purpose: 'verification', attempts: 0, createdAt: new Date() }) });
  Otp.findOneAndDelete = async () => ({ _id: 'o2' });

  try {
    // Even if client sends purpose='verification', verifyOtp returns verified:true WITHOUT issuing an accessToken
    const res = mockRes();
    await verifyOtp(
      { body: { phone: '9876543210', code: '123456', role: 'Supplier', purpose: 'verification', isPhoneVerified: true }, headers: {}, ip: '127.0.0.1' },
      res
    );
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.accessToken, undefined);

    // Forged oldPhoneToken signed with wrong secret is rejected (403)
    const { verifyPhoneOtp } = require('../src/controllers/profileController');
    const User = require('../src/models/User');
    const origUserFind = User.find;
    const origUserFindById = User.findById;
    User.find = async () => [];
    User.findById = () => ({ select: async () => ({ phone: '+919999999999', isPhoneVerified: true }) });
    try {
      const forgedToken = jwt.sign({ id: '507f1f77bcf86cd799439011', purpose: 'old_phone_verified' }, 'wrong_secret');
      const resForged = mockRes();
      await verifyPhoneOtp(
        { user: { _id: '507f1f77bcf86cd799439011' }, body: { phone: '9888888888', otp: '123456', isOldPhoneStep: false, oldPhoneToken: forgedToken } },
        resForged
      );
      assert.equal(resForged.statusCode, 403);
    } finally {
      User.find = origUserFind;
      User.findById = origUserFindById;
    }
  } finally {
    Otp.findOne = origFindOne;
    Otp.findOneAndDelete = origFindOneAndDelete;
  }
});
