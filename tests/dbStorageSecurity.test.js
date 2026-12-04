const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'synthetic_db_storage_test_secret_32ch';

const USER_A = {
  _id: '507f1f77bcf86cd799439011',
  role: 'Supplier',
  isAdmin: false,
  isSuspended: false,
  tokenVersion: 1
};

const USER_B = {
  _id: '507f1f77bcf86cd799439022',
  role: 'Supplier',
  isAdmin: false,
  isSuspended: false,
  tokenVersion: 1
};

const USER_SUBSTRING_SPOOF = {
  _id: '507f1f77bcf86cd79943901',
  role: 'Supplier',
  isAdmin: false,
  isSuspended: false,
  tokenVersion: 1
};

const ADMIN_USER = {
  _id: '507f1f77bcf86cd799439099',
  role: 'Admin',
  isAdmin: true,
  isSuspended: false,
  tokenVersion: 1
};

const signToken = (user) => jwt.sign(
  { id: user._id, tokenVersion: user.tokenVersion },
  process.env.JWT_SECRET,
  { expiresIn: '1h', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
);

const mockRes = () => ({
  statusCode: 200,
  headers: {},
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
  send(payload) { this.body = payload; return this; },
  set(k, v) {
    if (k && typeof k === 'object') {
      Object.assign(this.headers, k);
    } else {
      this.headers[k] = v;
    }
    return this;
  },
  setHeader(k, v) { this.headers[k] = v; return this; }
});

// Minimal valid 1x1 PNG buffer
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('1. r2Service defaults to authenticated /api/v1/upload/file/ URLs when CLOUDFLARE_R2_PUBLIC_URL is unset', async () => {
  const { S3Client } = require('@aws-sdk/client-s3');
  const origSend = S3Client.prototype.send;
  const origPublicUrl = process.env.CLOUDFLARE_R2_PUBLIC_URL;
  const origBucket = process.env.CLOUDFLARE_R2_BUCKET_NAME;
  const origAccount = process.env.CLOUDFLARE_R2_ACCOUNT_ID;
  const origKey = process.env.CLOUDFLARE_R2_ACCESS_KEY_ID;
  const origSecret = process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY;
  const origApiUrl = process.env.API_PUBLIC_URL;

  delete process.env.CLOUDFLARE_R2_PUBLIC_URL;
  process.env.CLOUDFLARE_R2_BUCKET_NAME = 'synthetic-bucket';
  process.env.CLOUDFLARE_R2_ACCOUNT_ID = 'synthetic-account';
  process.env.CLOUDFLARE_R2_ACCESS_KEY_ID = 'synthetic-key';
  process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY = 'synthetic-secret';
  process.env.API_PUBLIC_URL = 'https://api.example.test';
  S3Client.prototype.send = async () => ({});

  try {
    delete require.cache[require.resolve('../src/services/r2Service')];
    const r2Service = require('../src/services/r2Service');
    const result = await r2Service.uploadBufferToR2(
      Buffer.from(TINY_PNG_BASE64, 'base64'),
      'photo.png',
      'image/png',
      `parcels/${USER_A._id}`
    );
    assert.ok(result.key.startsWith(`parcels/${USER_A._id}/`));
    assert.ok(
      result.url.includes(`/api/v1/upload/file/parcels/${USER_A._id}/`),
      `Expected authenticated proxy URL, got ${result.url}`
    );
    assert.equal(result.url.includes('media.securekaro.in'), false);
  } finally {
    S3Client.prototype.send = origSend;
    if (origPublicUrl !== undefined) process.env.CLOUDFLARE_R2_PUBLIC_URL = origPublicUrl;
    else delete process.env.CLOUDFLARE_R2_PUBLIC_URL;
    if (origBucket !== undefined) process.env.CLOUDFLARE_R2_BUCKET_NAME = origBucket;
    else delete process.env.CLOUDFLARE_R2_BUCKET_NAME;
    if (origAccount !== undefined) process.env.CLOUDFLARE_R2_ACCOUNT_ID = origAccount;
    else delete process.env.CLOUDFLARE_R2_ACCOUNT_ID;
    if (origKey !== undefined) process.env.CLOUDFLARE_R2_ACCESS_KEY_ID = origKey;
    else delete process.env.CLOUDFLARE_R2_ACCESS_KEY_ID;
    if (origSecret !== undefined) process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY = origSecret;
    else delete process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY;
    if (origApiUrl !== undefined) process.env.API_PUBLIC_URL = origApiUrl;
    else delete process.env.API_PUBLIC_URL;
  }
});

test('2. handleFileUpload scopes uploaded R2 key to uploader userId segment', async () => {
  const { S3Client } = require('@aws-sdk/client-s3');
  const origSend = S3Client.prototype.send;
  const origPublicUrl = process.env.CLOUDFLARE_R2_PUBLIC_URL;
  const origBucket = process.env.CLOUDFLARE_R2_BUCKET_NAME;
  delete process.env.CLOUDFLARE_R2_PUBLIC_URL;
  process.env.CLOUDFLARE_R2_BUCKET_NAME = 'synthetic-bucket';
  S3Client.prototype.send = async () => ({});

  try {
    delete require.cache[require.resolve('../src/services/r2Service')];
    delete require.cache[require.resolve('../src/controllers/uploadController')];
    const { handleFileUpload } = require('../src/controllers/uploadController');

    const res = mockRes();
    await handleFileUpload({
      user: { _id: USER_A._id },
      body: {
        folder: 'parcels',
        dataUri: `data:image/png;base64,${TINY_PNG_BASE64}`
      },
      query: {}
    }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.ok(
      res.body.key.startsWith(`parcels/${USER_A._id}/`),
      `Expected key scoped to ${USER_A._id}, got ${res.body.key}`
    );
    assert.ok(res.body.url.includes(`/api/v1/upload/file/parcels/${USER_A._id}/`));
  } finally {
    S3Client.prototype.send = origSend;
    if (origPublicUrl !== undefined) process.env.CLOUDFLARE_R2_PUBLIC_URL = origPublicUrl;
    else delete process.env.CLOUDFLARE_R2_PUBLIC_URL;
    if (origBucket !== undefined) process.env.CLOUDFLARE_R2_BUCKET_NAME = origBucket;
    else delete process.env.CLOUDFLARE_R2_BUCKET_NAME;
  }
});

test('3. handleFileServe blocks User B and substring-spoofed userId from accessing User A private file', async () => {
  const User = require('../src/models/User');
  const Shipment = require('../src/models/Shipment');
  const Claim = require('../src/models/Claim');

  const origUserFindById = User.findById;
  const origShipmentFindOne = Shipment.findOne;
  const origClaimFindOne = Claim.findOne;

  let activeUser = USER_B;
  User.findById = () => ({ select: async () => activeUser });
  Shipment.findOne = () => ({ select: () => ({ lean: async () => null }) });
  Claim.findOne = () => ({ select: () => ({ lean: async () => null }) });

  try {
    const { handleFileServe } = require('../src/controllers/uploadController');
    const targetKey = `parcels/${USER_A._id}/private-evidence.png`;

    // User B denied
    const resB = mockRes();
    await handleFileServe({
      params: { 0: targetKey },
      headers: { authorization: `Bearer ${signToken(USER_B)}` },
      cookies: {},
      query: {}
    }, resB);
    assert.equal(resB.statusCode, 403);

    // Substring userId spoof denied (507f1f77bcf86cd79943901 vs 507f1f77bcf86cd799439011)
    activeUser = USER_SUBSTRING_SPOOF;
    const resSpoof = mockRes();
    await handleFileServe({
      params: { 0: targetKey },
      headers: { authorization: `Bearer ${signToken(USER_SUBSTRING_SPOOF)}` },
      cookies: {},
      query: {}
    }, resSpoof);
    assert.equal(resSpoof.statusCode, 403);
  } finally {
    User.findById = origUserFindById;
    Shipment.findOne = origShipmentFindOne;
    Claim.findOne = origClaimFindOne;
  }
});

test('4. handleFileServe allows Shipment party to access packingScalePhotoUrl with private security headers', async () => {
  const User = require('../src/models/User');
  const Shipment = require('../src/models/Shipment');
  const Claim = require('../src/models/Claim');
  const { S3Client } = require('@aws-sdk/client-s3');

  const origUserFindById = User.findById;
  const origShipmentFindOne = Shipment.findOne;
  const origClaimFindOne = Claim.findOne;
  const origSend = S3Client.prototype.send;
  const origBucket = process.env.CLOUDFLARE_R2_BUCKET_NAME;
  const origAccount = process.env.CLOUDFLARE_R2_ACCOUNT_ID;
  const origKey = process.env.CLOUDFLARE_R2_ACCESS_KEY_ID;
  const origSecret = process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY;

  process.env.CLOUDFLARE_R2_BUCKET_NAME = 'synthetic-bucket';
  process.env.CLOUDFLARE_R2_ACCOUNT_ID = 'synthetic-account';
  process.env.CLOUDFLARE_R2_ACCESS_KEY_ID = 'synthetic-key';
  process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY = 'synthetic-secret';

  let capturedShipmentQuery = null;
  User.findById = () => ({ select: async () => USER_A });
  Shipment.findOne = (query) => {
    capturedShipmentQuery = query;
    return {
      select: () => ({
        lean: async () => ({
          _id: '507f1f77bcf86cd799439100',
          senderId: USER_A._id
        })
      })
    };
  };
  Claim.findOne = () => ({ select: () => ({ lean: async () => null }) });
  S3Client.prototype.send = async () => ({
    ContentType: 'image/png',
    Body: {
      pipe: (dest) => {
        dest.send(Buffer.from(TINY_PNG_BASE64, 'base64'));
        return dest;
      }
    }
  });

  try {
    delete require.cache[require.resolve('../src/services/r2Service')];
    delete require.cache[require.resolve('../src/controllers/uploadController')];
    const { handleFileServe } = require('../src/controllers/uploadController');

    const res = mockRes();
    await handleFileServe({
      params: { 0: 'parcels/legacy-scale-photo.png' },
      headers: { authorization: `Bearer ${signToken(USER_A)}` },
      cookies: {},
      query: {}
    }, res);

    assert.equal(res.statusCode, 200);
    assert.ok(
      JSON.stringify(capturedShipmentQuery).includes('packingScalePhotoUrl'),
      'Shipment lookup must include packingScalePhotoUrl'
    );
    assert.equal(res.headers['Cache-Control'], 'private, max-age=300');
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(res.headers['X-Frame-Options'], 'DENY');
    assert.equal(res.headers['Content-Security-Policy'], "default-src 'none'; sandbox;");
  } finally {
    User.findById = origUserFindById;
    Shipment.findOne = origShipmentFindOne;
    Claim.findOne = origClaimFindOne;
    S3Client.prototype.send = origSend;
    if (origBucket !== undefined) process.env.CLOUDFLARE_R2_BUCKET_NAME = origBucket;
    else delete process.env.CLOUDFLARE_R2_BUCKET_NAME;
    if (origAccount !== undefined) process.env.CLOUDFLARE_R2_ACCOUNT_ID = origAccount;
    else delete process.env.CLOUDFLARE_R2_ACCOUNT_ID;
    if (origKey !== undefined) process.env.CLOUDFLARE_R2_ACCESS_KEY_ID = origKey;
    else delete process.env.CLOUDFLARE_R2_ACCESS_KEY_ID;
    if (origSecret !== undefined) process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY = origSecret;
    else delete process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY;
  }
});

test('5. handleFileServe allows Admin user to read private storage objects', async () => {
  const User = require('../src/models/User');
  const { S3Client } = require('@aws-sdk/client-s3');

  const origUserFindById = User.findById;
  const origSend = S3Client.prototype.send;
  const origBucket = process.env.CLOUDFLARE_R2_BUCKET_NAME;
  const origAccount = process.env.CLOUDFLARE_R2_ACCOUNT_ID;
  const origKey = process.env.CLOUDFLARE_R2_ACCESS_KEY_ID;
  const origSecret = process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY;

  process.env.CLOUDFLARE_R2_BUCKET_NAME = 'synthetic-bucket';
  process.env.CLOUDFLARE_R2_ACCOUNT_ID = 'synthetic-account';
  process.env.CLOUDFLARE_R2_ACCESS_KEY_ID = 'synthetic-key';
  process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY = 'synthetic-secret';

  User.findById = () => ({ select: async () => ADMIN_USER });
  S3Client.prototype.send = async () => ({
    ContentType: 'image/png',
    Body: {
      pipe: (dest) => {
        dest.send(Buffer.from(TINY_PNG_BASE64, 'base64'));
        return dest;
      }
    }
  });

  try {
    delete require.cache[require.resolve('../src/services/r2Service')];
    delete require.cache[require.resolve('../src/controllers/uploadController')];
    const { handleFileServe } = require('../src/controllers/uploadController');

    const res = mockRes();
    await handleFileServe({
      params: { 0: `parcels/${USER_A._id}/audit-file.png` },
      headers: { authorization: `Bearer ${signToken(ADMIN_USER)}` },
      cookies: {},
      query: {}
    }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  } finally {
    User.findById = origUserFindById;
    S3Client.prototype.send = origSend;
    if (origBucket !== undefined) process.env.CLOUDFLARE_R2_BUCKET_NAME = origBucket;
    else delete process.env.CLOUDFLARE_R2_BUCKET_NAME;
    if (origAccount !== undefined) process.env.CLOUDFLARE_R2_ACCOUNT_ID = origAccount;
    else delete process.env.CLOUDFLARE_R2_ACCOUNT_ID;
    if (origKey !== undefined) process.env.CLOUDFLARE_R2_ACCESS_KEY_ID = origKey;
    else delete process.env.CLOUDFLARE_R2_ACCESS_KEY_ID;
    if (origSecret !== undefined) process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY = origSecret;
    else delete process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY;
  }
});

test('6. Database models protect sensitive fields (select: false) and AuditLog blocks mutations', async () => {
  const User = require('../src/models/User');
  const AuditLog = require('../src/models/AuditLog');

  assert.equal(User.schema.path('passwordHash').options.select, false);
  assert.equal(User.schema.path('totpSecret').options.select, false);

  await assert.rejects(
    () => AuditLog.updateOne({ _id: '507f1f77bcf86cd799439011' }, { $set: { action: 'TAMPERED' } }),
    /append-only|immutable/i
  );
  await assert.rejects(
    () => AuditLog.deleteOne({ _id: '507f1f77bcf86cd799439011' }),
    /append-only|immutable/i
  );
});

test('7. connectDB handles missing MONGODB_URI safely without leaking credentials', async () => {
  const origUri = process.env.MONGODB_URI;
  const origWarn = console.warn;
  const origLog = console.log;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  console.log = (...args) => warnings.push(args.join(' '));
  delete process.env.MONGODB_URI;

  try {
    delete require.cache[require.resolve('../src/config/db')];
    const connectDB = require('../src/config/db');
    await connectDB();
    assert.ok(warnings.some((msg) => msg.includes('MONGODB_URI is not set')));
    assert.equal(warnings.some((msg) => msg.includes('mongodb://') || msg.includes('mongodb+srv://')), false);
  } finally {
    console.warn = origWarn;
    console.log = origLog;
    if (origUri !== undefined) process.env.MONGODB_URI = origUri;
  }
});

test('8. connectDB refuses production MONGODB_URI when running in preview mode without separate PREVIEW_MONGODB_URI', async () => {
  const origUri = process.env.MONGODB_URI;
  const origPreview = process.env.RENDER_IS_PULL_REQUEST;
  const origPreviewUri = process.env.PREVIEW_MONGODB_URI;
  const origErr = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args.join(' '));

  process.env.MONGODB_URI = 'mongodb+srv://prod-user:secret@prod.example.net/prod';
  process.env.RENDER_IS_PULL_REQUEST = 'true';
  delete process.env.PREVIEW_MONGODB_URI;

  try {
    delete require.cache[require.resolve('../src/config/db')];
    const connectDB = require('../src/config/db');
    await connectDB();
    assert.ok(errors.some((m) => m.includes('Refusing to connect to production MONGODB_URI')));
  } finally {
    console.error = origErr;
    if (origUri !== undefined) process.env.MONGODB_URI = origUri;
    else delete process.env.MONGODB_URI;
    if (origPreview !== undefined) process.env.RENDER_IS_PULL_REQUEST = origPreview;
    else delete process.env.RENDER_IS_PULL_REQUEST;
    if (origPreviewUri !== undefined) process.env.PREVIEW_MONGODB_URI = origPreviewUri;
    else delete process.env.PREVIEW_MONGODB_URI;
  }
});
