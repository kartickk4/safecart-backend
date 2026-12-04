const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const zlib = require('zlib');

const aadhaarQrService = require('../src/services/aadhaarQrService');
const kycVerificationService = require('../src/services/kycVerificationService');
const User = require('../src/models/User');
const profileController = require('../src/controllers/profileController');

/**
 * Build a synthetic UIDAI Secure QR (V2/V3/V4) numeric payload signed with RSA-2048.
 */
function buildSyntheticSecureQr({
  version = 'V3',
  emailMobileIndicator = '0',
  referenceId = '987620260101120000123',
  name = 'Rahul Sharma',
  dob = '15-08-1995',
  gender = 'M',
  careOf = 'S/O Suresh Sharma',
  district = 'New Delhi',
  landmark = 'Near Metro Gate 2',
  house = '42B',
  location = 'Connaught Place',
  pincode = '110001',
  postOffice = 'Connaught Place',
  state = 'Delhi',
  street = 'Janpath Road',
  subDistrict = 'New Delhi',
  vtc = 'New Delhi',
  privateKey = null
} = {}) {
  const fields = [
    version,
    emailMobileIndicator,
    referenceId,
    name,
    dob,
    gender,
    careOf,
    district,
    landmark,
    house,
    location,
    pincode,
    postOffice,
    state,
    street,
    subDistrict,
    vtc
  ];

  const textBuf = Buffer.from(fields.join('\xff') + '\xff', 'latin1');
  // Include 0xFF bytes in synthetic photo to verify parser does not split binary photo bytes
  const photoBuf = Buffer.from([0x00, 0x00, 0x00, 0x0c, 0xff, 0xd8, 0xff, 0xd9, 0x11, 0x22]);
  const signedData = Buffer.concat([textBuf, photoBuf]);

  let signature = Buffer.alloc(256, 0xaa);
  if (privateKey) {
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(signedData);
    signer.end();
    signature = signer.sign(privateKey);
  }

  const fullPayload = Buffer.concat([signedData, signature]);
  const compressed = zlib.deflateSync(fullPayload);
  return BigInt('0x' + compressed.toString('hex')).toString(10);
}

describe('Aadhaar Verhoeff Checksum & Secure QR Service', () => {
  it('validates Verhoeff checksums accurately', () => {
    // Find the unique valid Verhoeff check digit (0-9) for 11-digit base '23412341234'
    const base = '23412341234';
    let validAadhaar = null;
    for (let d = 0; d <= 9; d++) {
      if (aadhaarQrService.verifyVerhoeff(base + String(d))) {
        validAadhaar = base + String(d);
        break;
      }
    }
    assert.ok(validAadhaar, 'Expected a valid Verhoeff check digit for base');
    assert.equal(aadhaarQrService.verifyVerhoeff(validAadhaar), true);
    assert.equal(aadhaarQrService.isValidAadhaarNumber(validAadhaar), true);

    // Single-digit mutation fails
    const badDigit = String((Number(validAadhaar.slice(-1)) + 1) % 10);
    const mutated = base + badDigit;
    assert.equal(aadhaarQrService.verifyVerhoeff(mutated), false);
    assert.equal(aadhaarQrService.isValidAadhaarNumber(mutated), false);

    // Adjacent transposition of last two distinct digits fails
    const transposed = validAadhaar.slice(0, 10) + validAadhaar[11] + validAadhaar[10];
    if (validAadhaar[10] !== validAadhaar[11]) {
      assert.equal(aadhaarQrService.verifyVerhoeff(transposed), false);
    }

    // Invalid prefix (0 or 1) or wrong length fails Aadhaar check
    assert.equal(aadhaarQrService.isValidAadhaarNumber('123456789012'), false);
    assert.equal(aadhaarQrService.isValidAadhaarNumber('23412341234'), false);
  });

  it('parses UIDAI Secure QR V3 and fails closed when no UIDAI certs are configured', () => {
    const prevPem = process.env.UIDAI_PUBLIC_KEYS_PEM;
    delete process.env.UIDAI_PUBLIC_KEYS_PEM;
    try {
      const qrRaw = buildSyntheticSecureQr({ version: 'V3' });
      const parsed = aadhaarQrService.parseAadhaarSecureQr(qrRaw, { certsDir: '/nonexistent-dir' });

      assert.equal(parsed.version, 'V3');
      assert.equal(parsed.aadhaarLast4, '9876');
      assert.equal(parsed.name, 'Rahul Sharma');
      assert.equal(parsed.dob, '15-08-1995');
      assert.equal(parsed.pincode, '110001');
      assert.equal(parsed.signatureVerified, false);
      assert.match(parsed.signatureReason, /No UIDAI public key/i);
    } finally {
      if (prevPem !== undefined) process.env.UIDAI_PUBLIC_KEYS_PEM = prevPem;
    }
  });

  it('verifies valid RSA-2048 Secure QR signature and rejects tampered payload', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });

    const prevPem = process.env.UIDAI_PUBLIC_KEYS_PEM;
    process.env.UIDAI_PUBLIC_KEYS_PEM = publicKey;
    try {
      const validQr = buildSyntheticSecureQr({ version: 'V4', privateKey });
      const parsed = aadhaarQrService.parseAadhaarSecureQr(validQr, { certsDir: '/nonexistent-dir' });

      assert.equal(parsed.version, 'V4');
      assert.equal(parsed.signatureVerified, true);
      assert.equal(parsed.aadhaarLast4, '9876');

      // Tamper with a character in the compressed BigInt string -> either inflate error or signatureVerified=false
      const unsignedQr = buildSyntheticSecureQr({ version: 'V4', privateKey: null });
      const tamperedParsed = aadhaarQrService.parseAadhaarSecureQr(unsignedQr, { certsDir: '/nonexistent-dir' });
      assert.equal(tamperedParsed.signatureVerified, false);
    } finally {
      if (prevPem === undefined) delete process.env.UIDAI_PUBLIC_KEYS_PEM;
      else process.env.UIDAI_PUBLIC_KEYS_PEM = prevPem;
    }
  });
});

describe('KYC Verification Service (PAN, Fuzzy Match, Hashing, Fail-Closed Orchestration)', () => {
  it('enforces PAN regex and 5th-letter surname rule', () => {
    const ok = kycVerificationService.validatePanWithName('ABCPS1234F', 'Mr. Rahul Sharma');
    assert.equal(ok.valid, true);
    assert.equal(ok.panMasked, 'AB******4F');

    const badSurname = kycVerificationService.validatePanWithName('ABCPA1234F', 'Rahul Sharma');
    assert.equal(badSurname.valid, false);
    assert.equal(badSurname.validFormat, true);
    assert.equal(badSurname.surnameMatch, false);

    const badFormat = kycVerificationService.validatePanWithName('INVALID123', 'Rahul Sharma');
    assert.equal(badFormat.valid, false);
    assert.equal(badFormat.validFormat, false);
  });

  it('performs fuzzy name matching and canonical DOB matching', () => {
    assert.equal(kycVerificationService.matchNames('Rahul Kumar Sharma', 'SHARMA RAHUL').matched, true);
    assert.equal(kycVerificationService.matchNames('Rahul Sharma', 'Vikram Patel').matched, false);
    assert.equal(kycVerificationService.matchDob('15/08/1995', '1995-08-15'), true);
    assert.equal(kycVerificationService.matchDob('15-08-1995', '1995-08-16'), false);
  });

  it('blocks KYC when phone or email is not verified', async () => {
    await assert.rejects(
      () => kycVerificationService.verifyUserKyc({
        user: { _id: 'u1', fullName: 'Rahul Sharma', isPhoneVerified: true, isEmailVerified: false },
        payload: {}
      }),
      (err) => err.statusCode === 403
    );
  });

  it('rejects duplicate PAN or Aadhaar hashes across accounts', async () => {
    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'test-kyc-secret-key';
    try {
      const mockUserModel = {
        findOne: async (query) => (query.kycPanHash ? { _id: 'other-user' } : null)
      };

      await assert.rejects(
        () => kycVerificationService.verifyUserKyc({
          user: { _id: 'u1', fullName: 'Rahul Sharma', isPhoneVerified: true, isEmailVerified: true },
          payload: {
            panNumber: 'ABCPS1234F',
            panImage: 'data:image/jpeg;base64,' + 'A'.repeat(100),
            selfieImage: 'data:image/jpeg;base64,' + 'B'.repeat(100)
          },
          deps: { User: mockUserModel }
        }),
        (err) => err.statusCode === 409
      );
    } finally {
      if (prevSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevSecret;
    }
  });

  it('verifies full_cryptographic KYC with valid RSA Secure QR + Vision OCR + Selfie, without storing raw Aadhaar or images', async () => {
    const prevSecret = process.env.JWT_SECRET;
    const prevPem = process.env.UIDAI_PUBLIC_KEYS_PEM;
    process.env.JWT_SECRET = 'test-kyc-secret-key';

    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    process.env.UIDAI_PUBLIC_KEYS_PEM = publicKey;

    try {
      const qrRaw = buildSyntheticSecureQr({ version: 'V3', privateKey });
      let savedUser = null;
      const userDoc = {
        _id: 'u1',
        fullName: 'Rahul Sharma',
        isPhoneVerified: true,
        isEmailVerified: true,
        save: async function save() {
          savedUser = { ...this };
        }
      };

      const result = await kycVerificationService.verifyUserKyc({
        user: userDoc,
        payload: {
          panNumber: 'ABCPS1234F',
          panImage: 'data:image/jpeg;base64,' + 'A'.repeat(100),
          aadhaarQrRaw: qrRaw,
          selfieImage: 'data:image/jpeg;base64,' + 'B'.repeat(100),
          pickupAddress: {
            street: '42B Janpath Road, Near Metro Gate 2',
            city: 'New Delhi',
            state: 'Delhi',
            pincode: '110001'
          }
        },
        deps: {
          User: { findOne: async () => null },
          aadhaarQrService: {
            ...aadhaarQrService,
            parseAadhaarSecureQr: (raw) => aadhaarQrService.parseAadhaarSecureQr(raw, { certsDir: '/nonexistent-dir' })
          },
          aiRouterService: {
            hasVisionSupport: () => true,
            extractKycDocumentFromImage: async () => ({
              extracted: true,
              isValidDocument: true,
              documentNumber: 'ABCPS1234F',
              fullName: 'RAHUL SHARMA',
              dob: '1995-08-15',
              isLikelyTampered: false
            }),
            compareSelfieWithId: async () => ({
              matched: true,
              isLiveSelfie: true,
              confidence: 0.96
            })
          }
        }
      });

      assert.equal(result.kycStatus, 'verified');
      assert.equal(result.kycTier, 'full_cryptographic');
      assert.equal(result.kycQrSignatureVerified, true);
      assert.equal(result.kycPanMasked, 'AB******4F');
      assert.equal(result.kycAadhaarLast4, '9876');
      assert.ok(savedUser.kycPanHash);
      assert.ok(savedUser.kycAadhaarHash);
      assert.equal(savedUser.panImage, undefined);
      assert.equal(savedUser.selfieImage, undefined);
      assert.equal(savedUser.aadhaarNumber, undefined);
    } finally {
      if (prevSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevSecret;
      if (prevPem === undefined) delete process.env.UIDAI_PUBLIC_KEYS_PEM;
      else process.env.UIDAI_PUBLIC_KEYS_PEM = prevPem;
    }
  });
});

describe('User Schema & Profile Mass-Assignment Protection', () => {
  it('marks kycPanHash and kycAadhaarHash as select:false, unique, sparse on User schema', () => {
    const panHashOpts = User.schema.path('kycPanHash').options;
    const aadhaarHashOpts = User.schema.path('kycAadhaarHash').options;

    assert.equal(panHashOpts.select, false);
    assert.equal(panHashOpts.unique, true);
    assert.equal(panHashOpts.sparse, true);

    assert.equal(aadhaarHashOpts.select, false);
    assert.equal(aadhaarHashOpts.unique, true);
    assert.equal(aadhaarHashOpts.sparse, true);
  });

  it('blocks mass-assignment of any kyc* field in updateProfile', async () => {
    let statusCode = null;
    let body = null;
    const req = {
      user: { _id: 'u1' },
      body: { fullName: 'Attacker', kycStatus: 'verified', kycTier: 'full_cryptographic' }
    };
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        body = payload;
        return this;
      }
    };

    await profileController.updateProfile(req, res);
    assert.equal(statusCode, 403);
    assert.match(body.error, /KYC fields/i);
  });
});
