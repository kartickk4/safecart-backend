const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.JWT_SECRET = 'synthetic_monitor_test_secret_32chars';

const mockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; }
});

test('1. securityMonitor.sanitizeDetails redacts passwords, OTPs, tokens, secrets, and bank fields', () => {
  const { sanitizeDetails } = require('../src/utils/securityMonitor');
  const cleaned = sanitizeDetails({
    password: 'SecretPassword123',
    otp: '123456',
    token: 'jwt.token.val',
    authorization: 'Bearer abc',
    accountNumber: '1234567890',
    upiId: 'user@upi',
    safeField: 'visible'
  });
  assert.equal(cleaned.password, '[REDACTED]');
  assert.equal(cleaned.otp, '[REDACTED]');
  assert.equal(cleaned.token, '[REDACTED]');
  assert.equal(cleaned.authorization, '[REDACTED]');
  assert.equal(cleaned.accountNumber, '[REDACTED]');
  assert.equal(cleaned.upiId, '[REDACTED]');
  assert.equal(cleaned.safeField, 'visible');
});

test('2. Unauthorized admin & 2FA attempts emit structured security alerts via logger', async () => {
  const logger = require('../src/utils/logger');
  const origWarn = logger.warn;
  const loggedEvents = [];
  logger.warn = (payload) => { loggedEvents.push(payload); };

  try {
    const { admin, requireAdmin2FA } = require('../src/middleware/auth');

    const resAdmin = mockRes();
    admin({ user: { _id: '507f1f77bcf86cd799439011', role: 'Supplier' }, headers: {}, path: '/admin', method: 'GET' }, resAdmin, () => {});
    assert.equal(resAdmin.statusCode, 403);

    const res2FA = mockRes();
    await requireAdmin2FA({
      user: { _id: '507f1f77bcf86cd799439099', is2FAEnabled: true },
      headers: { 'x-2fa-token': 'invalid.jwt.token' },
      path: '/admin',
      method: 'POST'
    }, res2FA, () => {});
    assert.equal(res2FA.statusCode, 403);

    assert.ok(loggedEvents.some(e => e.securityEvent === true && e.event === 'UNAUTHORIZED_ADMIN_ACCESS'));
    assert.ok(loggedEvents.some(e => e.securityEvent === true && e.event === 'INVALID_2FA_TOKEN'));
  } finally {
    logger.warn = origWarn;
  }
});

test('3. adminController.revokeUserSessions requires operations/super_admin, bumps tokenVersion, and writes AuditLog', async () => {
  const User = require('../src/models/User');
  const AuditLog = require('../src/models/AuditLog');
  const origUpdate = User.findByIdAndUpdate;
  const origAuditCreate = AuditLog.create;

  let auditRecord = null;
  User.findByIdAndUpdate = () => ({
    select: async () => ({
      _id: '507f1f77bcf86cd799439011',
      email: 'victim@example.test',
      role: 'Supplier',
      tokenVersion: 4
    })
  });
  AuditLog.create = async (doc) => { auditRecord = doc; return doc; };

  try {
    const { revokeUserSessions } = require('../src/controllers/adminController');

    // support_admin blocked
    const resSupport = mockRes();
    await revokeUserSessions({
      user: { _id: '507f1f77bcf86cd799439088', role: 'Admin', adminRole: 'support_admin' },
      params: { id: '507f1f77bcf86cd799439011' },
      headers: {}
    }, resSupport);
    assert.equal(resSupport.statusCode, 403);

    // operations_admin / super_admin succeeds
    const resOk = mockRes();
    await revokeUserSessions({
      user: { _id: '507f1f77bcf86cd799439099', email: 'admin@example.test', role: 'Admin', adminRole: 'super_admin' },
      params: { id: '507f1f77bcf86cd799439011' },
      headers: {}
    }, resOk);
    assert.equal(resOk.statusCode, 200);
    assert.equal(resOk.body.tokenVersion, 4);
    assert.equal(auditRecord.action, 'REVOKE_USER_SESSIONS');
  } finally {
    User.findByIdAndUpdate = origUpdate;
    AuditLog.create = origAuditCreate;
  }
});

test('4. DPDP Breach Response SOP exists with containment, rotation, and session revocation steps', () => {
  const sop = fs.readFileSync(path.resolve(__dirname, '../docs/DPDP_BREACH_RESPONSE_SOP.md'), 'utf8');
  assert.ok(sop.includes('Rotate compromised secrets'));
  assert.ok(sop.includes('Revoke active sessions'));
  assert.ok(sop.includes('Preserve forensic logs'));
});
