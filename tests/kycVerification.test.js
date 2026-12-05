const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const zlib = require('zlib');

const aadhaarQrService = require('../src/services/aadhaarQrService');
const kycVerificationService = require('../src/services/kycVerificationService');
const User = require('../src/models/User');
const profileController = require('../src/controllers/profileController');
const profileRoutes = require('../src/routes/profileRoutes');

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
            agreedToKycDpdpConsent: true,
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

  it('verifies instant KYC with valid RSA Secure QR + Vision OCR + Selfie + DPDP consent, without storing raw Aadhaar or images', async () => {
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
          agreedToKycDpdpConsent: true,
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
      assert.equal(result.kycTier, 'instant');
      assert.equal(result.kycQrSignatureVerified, true);
      assert.equal(result.kycPanMasked, 'AB******4F');
      assert.equal(result.kycAadhaarLast4, '9876');
      assert.ok(savedUser.kycPanHash);
      assert.ok(savedUser.kycAadhaarHash);
      assert.equal(savedUser.kycDpdpConsent?.consented, true);
      assert.ok(savedUser.kycDpdpConsent?.consentedAt instanceof Date);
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

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
}

describe('PAN Pre-Check Controller & Route (POST /api/v1/profile/kyc/precheck-pan)', () => {
  const validImage = 'data:image/jpeg;base64,' + 'A'.repeat(120);
  const verifiedUser = { _id: 'u1', isPhoneVerified: true, isEmailVerified: true };

  it('registers POST /kyc/precheck-pan with auth and rate-limit middlewares', () => {
    const layer = profileRoutes.stack.find(
      (l) => l.route && l.route.path === '/kyc/precheck-pan' && l.route.methods.post
    );
    assert.ok(layer, 'Expected POST /kyc/precheck-pan route');
    // Expect protect, kycTokenBucket, kycPrecheckLimiter, precheckPan
    assert.ok(layer.route.stack.length >= 4, 'Expected auth + tokenBucket + rateLimiter + handler');
  });

  it('returns 401 when unauthenticated and 403 when phone or email is unverified', async () => {
    const resUnauth = createMockRes();
    await profileController.precheckPan({ body: {} }, resUnauth);
    assert.equal(resUnauth.statusCode, 401);

    const resUnverified = createMockRes();
    await profileController.precheckPan(
      { user: { _id: 'u1', isPhoneVerified: true, isEmailVerified: false }, body: {} },
      resUnverified
    );
    assert.equal(resUnverified.statusCode, 403);
  });

  it('returns 400 on invalid PAN format or invalid base64 image', async () => {
    const resBadPan = createMockRes();
    await profileController.precheckPan(
      { user: verifiedUser, body: { panNumber: 'BADPAN', panImage: validImage } },
      resBadPan
    );
    assert.equal(resBadPan.statusCode, 400);
    assert.equal(resBadPan.body.success, false);
    assert.ok(resBadPan.body.instruction);

    const resBadImg = createMockRes();
    await profileController.precheckPan(
      { user: verifiedUser, body: { panNumber: 'ABCPS1234F', panImage: 'too-short' } },
      resBadImg
    );
    assert.equal(resBadImg.statusCode, 400);
    assert.equal(resBadImg.body.success, false);
    assert.ok(resBadImg.body.instruction);
  });

  it('fails closed when AI extraction fails or throws', async () => {
    const resFail = createMockRes();
    await profileController.precheckPan(
      { user: verifiedUser, body: { panNumber: 'ABCPS1234F', panImage: validImage } },
      resFail,
      {
        aiRouterService: {
          extractKycDocumentFromImage: async () => ({ extracted: false, isValidDocument: false, error: 'timeout' })
        }
      }
    );
    assert.equal(resFail.statusCode, 200);
    assert.equal(resFail.body.success, false);
    assert.equal(resFail.body.readable, false);
    assert.equal(resFail.body.matchesEnteredPan, false);
    assert.match(resFail.body.instruction, /retake/i);

    const resThrow = createMockRes();
    await profileController.precheckPan(
      { user: verifiedUser, body: { panNumber: 'ABCPS1234F', panImage: validImage } },
      resThrow,
      {
        aiRouterService: {
          extractKycDocumentFromImage: async () => { throw new Error('network error'); }
        }
      }
    );
    assert.equal(resThrow.statusCode, 200);
    assert.equal(resThrow.body.success, false);
    assert.equal(resThrow.body.readable, false);
  });

  it('fails closed on tampered, blurry/cut-off, or wrong-document PAN images', async () => {
    const resTamper = createMockRes();
    await profileController.precheckPan(
      { user: verifiedUser, body: { panNumber: 'ABCPS1234F', panImage: validImage } },
      resTamper,
      {
        aiRouterService: {
          extractKycDocumentFromImage: async () => ({
            extracted: true,
            isValidDocument: true,
            documentType: 'pan',
            documentNumber: 'ABCPS1234F',
            isLikelyTampered: true
          })
        }
      }
    );
    assert.equal(resTamper.body.success, false);
    assert.equal(resTamper.body.readable, false);
    assert.match(resTamper.body.instruction, /screen capture|glare|edited/i);

    const resBlurry = createMockRes();
    await profileController.precheckPan(
      { user: verifiedUser, body: { panNumber: 'ABCPS1234F', panImage: validImage } },
      resBlurry,
      {
        aiRouterService: {
          extractKycDocumentFromImage: async () => ({
            extracted: true,
            isValidDocument: false,
            documentType: 'pan',
            isLikelyTampered: false
          })
        }
      }
    );
    assert.equal(resBlurry.body.success, false);
    assert.equal(resBlurry.body.readable, false);
    assert.match(resBlurry.body.instruction, /blurry|cut off|retake/i);
  });

  it('fails closed when extracted PAN does not match entered PAN', async () => {
    const resMismatch = createMockRes();
    await profileController.precheckPan(
      { user: verifiedUser, body: { panNumber: 'ABCPS1234F', panImage: validImage } },
      resMismatch,
      {
        aiRouterService: {
          extractKycDocumentFromImage: async () => ({
            extracted: true,
            isValidDocument: true,
            documentType: 'pan',
            documentNumber: 'XYZAB9876K',
            fullName: 'RAHUL SHARMA',
            isLikelyTampered: false,
            confidence: 0.95
          })
        }
      }
    );
    assert.equal(resMismatch.statusCode, 200);
    assert.equal(resMismatch.body.success, false);
    assert.equal(resMismatch.body.readable, true);
    assert.equal(resMismatch.body.matchesEnteredPan, false);
    assert.equal(resMismatch.body.extractedPanMasked, 'XY******6K');
    assert.equal(resMismatch.body.extractedName, 'RAHUL SHARMA');
    assert.match(resMismatch.body.instruction, /does not match/i);
  });

  it('succeeds when PAN card is readable and matches entered PAN', async () => {
    const resOk = createMockRes();
    await profileController.precheckPan(
      { user: verifiedUser, body: { panNumber: 'abcps1234f', panImage: validImage } },
      resOk,
      {
        aiRouterService: {
          extractKycDocumentFromImage: async () => ({
            extracted: true,
            isValidDocument: true,
            documentType: 'pan',
            documentNumber: 'ABCPS1234F',
            fullName: 'RAHUL SHARMA',
            isLikelyTampered: false,
            confidence: 0.96
          })
        }
      }
    );
    assert.equal(resOk.statusCode, 200);
    assert.deepEqual(resOk.body, {
      success: true,
      readable: true,
      matchesEnteredPan: true,
      extractedPanMasked: 'AB******4F',
      extractedName: 'RAHUL SHARMA',
      instruction: 'PAN card is clear and matches your entered PAN.'
    });
  });

  it('returns panRegistryVerified and registryFullName when Deepvue is configured and valid, and fails closed when invalid', async () => {
    const resDeepvueOk = createMockRes();
    await profileController.precheckPan(
      { user: verifiedUser, body: { panNumber: 'ABCPS1234F', panImage: validImage } },
      resDeepvueOk,
      {
        aiRouterService: {
          extractKycDocumentFromImage: async () => ({
            extracted: true,
            isValidDocument: true,
            documentType: 'pan',
            documentNumber: 'ABCPS1234F',
            fullName: 'RAHUL SHARMA',
            isLikelyTampered: false,
            confidence: 0.96
          })
        },
        deepvueService: {
          verifyPanWithDeepvue: async () => ({
            configured: true,
            valid: true,
            fullName: 'RAHUL SURESH SHARMA'
          })
        }
      }
    );
    assert.equal(resDeepvueOk.statusCode, 200);
    assert.deepEqual(resDeepvueOk.body, {
      success: true,
      readable: true,
      matchesEnteredPan: true,
      extractedPanMasked: 'AB******4F',
      extractedName: 'RAHUL SHARMA',
      panRegistryVerified: true,
      registryFullName: 'RAHUL SURESH SHARMA',
      instruction: 'PAN card is clear and matches your entered PAN.'
    });

    const resDeepvueInvalid = createMockRes();
    await profileController.precheckPan(
      { user: verifiedUser, body: { panNumber: 'ABCPS1234F', panImage: validImage } },
      resDeepvueInvalid,
      {
        aiRouterService: {
          extractKycDocumentFromImage: async () => ({
            extracted: true,
            isValidDocument: true,
            documentType: 'pan',
            documentNumber: 'ABCPS1234F',
            fullName: 'RAHUL SHARMA',
            isLikelyTampered: false,
            confidence: 0.96
          })
        },
        deepvueService: {
          verifyPanWithDeepvue: async () => ({
            configured: true,
            valid: false
          })
        }
      }
    );
    assert.equal(resDeepvueInvalid.statusCode, 200);
    assert.equal(resDeepvueInvalid.body.success, false);
    assert.equal(resDeepvueInvalid.body.panRegistryVerified, false);
    assert.match(resDeepvueInvalid.body.instruction, /invalid or does not exist/i);
  });
});

describe('Aadhaar Pre-Check Controller & Route (POST /api/v1/profile/kyc/precheck-aadhaar)', () => {
  const validImage = 'data:image/jpeg;base64,' + 'A'.repeat(120);
  const verifiedUser = { _id: 'u1', isPhoneVerified: true, isEmailVerified: true };

  it('registers POST /kyc/precheck-aadhaar with auth and rate-limit middlewares', () => {
    const layer = profileRoutes.stack.find(
      (l) => l.route && l.route.path === '/kyc/precheck-aadhaar' && l.route.methods.post
    );
    assert.ok(layer, 'Expected POST /kyc/precheck-aadhaar route');
    assert.ok(layer.route.stack.length >= 4, 'Expected auth + tokenBucket + rateLimiter + handler');
  });

  it('returns 401 when unauthenticated and 403 when phone or email is unverified', async () => {
    const resUnauth = createMockRes();
    await profileController.precheckAadhaar({ body: {} }, resUnauth);
    assert.equal(resUnauth.statusCode, 401);

    const resUnverified = createMockRes();
    await profileController.precheckAadhaar(
      { user: { _id: 'u1', isPhoneVerified: true, isEmailVerified: false }, body: {} },
      resUnverified
    );
    assert.equal(resUnverified.statusCode, 403);
  });

  it('returns 400 when neither valid QR nor valid 12-digit Aadhaar + front/back images are provided', async () => {
    const resBadNum = createMockRes();
    await profileController.precheckAadhaar(
      { user: verifiedUser, body: { aadhaarNumber: '123456789012', aadhaarFrontImage: validImage, aadhaarBackImage: validImage } },
      resBadNum
    );
    assert.equal(resBadNum.statusCode, 400);
    assert.equal(resBadNum.body.success, false);

    const resMissingImgs = createMockRes();
    await profileController.precheckAadhaar(
      {
        user: verifiedUser,
        body: { aadhaarNumber: '234567890127', aadhaarFrontImage: 'short', aadhaarBackImage: validImage }
      },
      resMissingImgs,
      { aadhaarQrService: { isValidAadhaarNumber: () => true } }
    );
    assert.equal(resMissingImgs.statusCode, 400);
    assert.equal(resMissingImgs.body.success, false);
  });

  it('decodes UIDAI Secure QR and returns structured Aadhaar details', async () => {
    const qrPayload = buildSyntheticSecureQr({
      referenceId: '987620260101120000123',
      name: 'Rahul Sharma',
      dob: '15-08-1995',
      gender: 'M',
      house: '42B',
      street: 'Janpath Road',
      district: 'New Delhi',
      state: 'Delhi',
      pincode: '110001'
    });

    const resQr = createMockRes();
    await profileController.precheckAadhaar(
      { user: verifiedUser, body: { aadhaarQrRaw: qrPayload } },
      resQr
    );
    assert.equal(resQr.statusCode, 200);
    assert.equal(resQr.body.success, true);
    assert.equal(resQr.body.readable, true);
    assert.equal(resQr.body.qrSignatureVerified, false);
    assert.equal(resQr.body.extractedAadhaarMasked, 'XXXX-XXXX-9876');
    assert.equal(resQr.body.extractedName, 'Rahul Sharma');
    assert.equal(resQr.body.extractedDob, '15-08-1995');
    assert.equal(resQr.body.extractedGender, 'M');
    assert.match(resQr.body.extractedAddress, /Janpath Road/);

    const resBadQr = createMockRes();
    await profileController.precheckAadhaar(
      { user: verifiedUser, body: { aadhaarQrRaw: 'not-a-valid-uidai-qr' } },
      resBadQr
    );
    assert.equal(resBadQr.statusCode, 200);
    assert.equal(resBadQr.body.success, false);
    assert.equal(resBadQr.body.readable, false);
    assert.match(resBadQr.body.instruction, /Secure QR/i);
  });

  it('extracts Aadhaar details from front+back images via OCR and fails closed on mismatch or tamper', async () => {
    const resOk = createMockRes();
    await profileController.precheckAadhaar(
      {
        user: verifiedUser,
        body: {
          aadhaarNumber: '2345 6789 9876',
          aadhaarFrontImage: validImage,
          aadhaarBackImage: validImage
        }
      },
      resOk,
      {
        aadhaarQrService: { isValidAadhaarNumber: () => true },
        aiRouterService: {
          extractKycDocumentFromImage: async (_img, docType) => {
            if (docType === 'aadhaar_front') {
              return {
                extracted: true,
                isValidDocument: true,
                documentType: 'aadhaar_front',
                documentNumber: '9876',
                fullName: 'RAHUL SHARMA',
                dob: '15/08/1995',
                gender: 'MALE',
                isLikelyTampered: false,
                confidence: 0.94
              };
            }
            return {
              extracted: true,
              isValidDocument: true,
              documentType: 'aadhaar_back',
              address: '42B Janpath Road, New Delhi 110001',
              isLikelyTampered: false,
              confidence: 0.92
            };
          }
        }
      }
    );
    assert.equal(resOk.statusCode, 200);
    assert.deepEqual(resOk.body, {
      success: true,
      readable: true,
      qrSignatureVerified: false,
      extractedAadhaarMasked: 'XXXX-XXXX-9876',
      extractedName: 'RAHUL SHARMA',
      extractedDob: '15/08/1995',
      extractedGender: 'MALE',
      extractedAddress: '42B Janpath Road, New Delhi 110001',
      instruction: 'Aadhaar card photos are clear and match your entered Aadhaar number.'
    });

    const resMismatch = createMockRes();
    await profileController.precheckAadhaar(
      {
        user: verifiedUser,
        body: {
          aadhaarNumber: '234567899876',
          aadhaarFrontImage: validImage,
          aadhaarBackImage: validImage
        }
      },
      resMismatch,
      {
        aadhaarQrService: { isValidAadhaarNumber: () => true },
        aiRouterService: {
          extractKycDocumentFromImage: async (_img, docType) => ({
            extracted: true,
            isValidDocument: true,
            documentType: docType,
            documentNumber: docType === 'aadhaar_front' ? '1111' : null,
            fullName: 'RAHUL SHARMA',
            address: 'Delhi',
            isLikelyTampered: false,
            confidence: 0.95
          })
        }
      }
    );
    assert.equal(resMismatch.statusCode, 200);
    assert.equal(resMismatch.body.success, false);
    assert.equal(resMismatch.body.readable, true);
    assert.match(resMismatch.body.instruction, /does not match/i);
  });

  it('createShipment blocks users whose kycStatus is not verified (403 KYC_VERIFICATION_REQUIRED)', async () => {
    const shipmentController = require('../src/controllers/shipmentController');
    const req = {
      user: {
        _id: '507f1f77bcf86cd799439011',
        phone: '9876543210',
        isPhoneVerified: true,
        kycStatus: 'unverified'
      },
      body: {
        receiverName: 'Amit Kumar',
        receiverPhone: '9876543211',
        amount: 500
      }
    };
    const res = {
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      }
    };

    await shipmentController.createShipment(req, res);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body?.code, 'KYC_VERIFICATION_REQUIRED');
    assert.equal(res.body?.kycStatus, 'unverified');
  });
});

describe('Two-Tier KYC (Instant vs Normal/Full KYC, DPDP Consent, Private R2 Upload)', () => {
  it('defines updated User schema enums and fields for two-tier KYC & DPDP consent', () => {
    const tierEnum = User.schema.path('kycTier').options.enum;
    const fullStatusEnum = User.schema.path('kycFullStatus').options.enum;
    const bizTypeEnum = User.schema.path('kycFullDocs.businessDocType').options.enum;

    assert.deepEqual(tierEnum, ['none', 'instant', 'full']);
    assert.deepEqual(fullStatusEnum, ['none', 'pending_review', 'approved', 'rejected']);
    assert.deepEqual(bizTypeEnum, ['udyam', 'trade_licence', '']);
    assert.ok(User.schema.path('kycDpdpConsent.consented'));
    assert.ok(User.schema.path('kycDpdpConsent.consentedAt'));
    assert.ok(User.schema.path('kycFullDocs.panDocKey'));
    assert.ok(User.schema.path('kycFullDocs.businessDocKey'));
    assert.ok(User.schema.path('kycFullDocs.bankDocKey'));
  });

  it('requires explicit agreedToKycDpdpConsent: true in verifyUserKyc (Instant KYC)', async () => {
    await assert.rejects(
      () => kycVerificationService.verifyUserKyc({
        user: { _id: 'u1', fullName: 'Rahul Sharma', isPhoneVerified: true, isEmailVerified: true },
        payload: {
          panNumber: 'ABCPS1234F',
          panImage: 'data:image/jpeg;base64,' + 'A'.repeat(100),
          selfieImage: 'data:image/jpeg;base64,' + 'B'.repeat(100)
        }
      }),
      (err) => err.statusCode === 400 && /DPDP/i.test(err.message)
    );
  });

  it('registers POST /kyc/full with auth and rate-limit middlewares', () => {
    const fullLayer = profileRoutes.stack.find(
      (layer) => layer.route && layer.route.path === '/kyc/full' && layer.route.methods.post
    );
    assert.ok(fullLayer, 'Expected POST /kyc/full route to be registered');
    assert.ok(fullLayer.route.stack.length >= 3, 'Expected protect + rate limiters + handler');
  });

  it('submitFullKyc requires DPDP consent and Instant KYC verified before uploading docs', async () => {
    const userDoc = {
      _id: 'u1',
      isPhoneVerified: true,
      isEmailVerified: true,
      kycStatus: 'unverified',
      kycTier: 'none'
    };

    await assert.rejects(
      () => kycVerificationService.submitFullKyc({
        user: userDoc,
        payload: { agreedToKycDpdpConsent: false }
      }),
      (err) => err.statusCode === 400 && /DPDP/i.test(err.message)
    );

    await assert.rejects(
      () => kycVerificationService.submitFullKyc({
        user: userDoc,
        payload: {
          agreedToKycDpdpConsent: true,
          businessDocType: 'udyam',
          panDocImage: 'data:image/jpeg;base64,' + 'A'.repeat(100),
          businessDocImage: 'data:image/jpeg;base64,' + 'B'.repeat(100),
          bankDocImage: 'data:image/jpeg;base64,' + 'C'.repeat(100)
        }
      }),
      (err) => err.statusCode === 403 && err.extra?.requiresInstantKyc === true
    );
  });

  it('submitFullKyc uploads ONLY PAN, Udyam/Trade Licence, and Bank Passbook to private R2 (never Aadhaar, never public URLs)', async () => {
    let savedUser = null;
    const uploadedFolders = [];
    const userDoc = {
      _id: 'u1',
      fullName: 'Rahul Sharma',
      isPhoneVerified: true,
      isEmailVerified: true,
      kycStatus: 'verified',
      kycTier: 'instant',
      kycFullStatus: 'none',
      save: async function save() {
        savedUser = { ...this };
      }
    };

    let counter = 0;
    const mockR2 = {
      uploadBase64ToR2: async (dataUri, folder) => {
        counter += 1;
        uploadedFolders.push(folder);
        return {
          key: `${folder}/doc-${counter}.jpg`,
          url: `https://public.example.com/${folder}/doc-${counter}.jpg`
        };
      },
      deleteFromR2: async () => {}
    };

    const req = {
      user: userDoc,
      body: {
        agreedToKycDpdpConsent: true,
        businessDocType: 'udyam',
        panDocImage: 'data:image/jpeg;base64,' + 'A'.repeat(100),
        businessDocImage: 'data:image/png;base64,' + 'B'.repeat(100),
        bankDocImage: 'data:image/jpeg;base64,' + 'C'.repeat(100),
        selfieDocImage: 'data:image/jpeg;base64,' + 'E'.repeat(100),
        aadhaarFrontImage: 'data:image/jpeg;base64,' + 'D'.repeat(100)
      }
    };
    const res = createMockRes();
    await profileController.submitFullKyc(req, res, { r2Service: mockR2 });

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.kycTier, 'instant');
    assert.equal(res.body.kycFullStatus, 'pending_review');
    assert.equal(res.body.businessDocType, 'udyam');
    assert.equal(uploadedFolders.length, 4);
    assert.ok(uploadedFolders.every((f) => f === 'kyc-review-docs'));

    assert.equal(savedUser.kycFullStatus, 'pending_review');
    assert.ok(savedUser.kycFullSubmittedAt instanceof Date);
    assert.deepEqual(savedUser.kycFullDocs, {
      panDocKey: 'kyc-review-docs/doc-1.jpg',
      businessDocKey: 'kyc-review-docs/doc-2.jpg',
      businessDocType: 'udyam',
      bankDocKey: 'kyc-review-docs/doc-3.jpg',
      selfieDocKey: 'kyc-review-docs/doc-4.jpg'
    });
    // Never store public URLs or Aadhaar photos
    assert.equal(JSON.stringify(savedUser).includes('public.example.com'), false);
    assert.equal(savedUser.aadhaarFrontImage, undefined);
    assert.equal(savedUser.kycDpdpConsent?.consented, true);
  });

  it('submitFullKyc cleans up uploaded R2 objects if a subsequent upload fails', async () => {
    const deletedKeys = [];
    const userDoc = {
      _id: 'u1',
      isPhoneVerified: true,
      isEmailVerified: true,
      kycStatus: 'verified',
      kycTier: 'instant',
      kycFullStatus: 'none',
      save: async () => {}
    };

    let calls = 0;
    const mockR2 = {
      uploadBase64ToR2: async () => {
        calls += 1;
        if (calls === 2) throw new Error('R2 network error');
        return { key: `kyc-review-docs/doc-${calls}.jpg`, url: 'https://ignored' };
      },
      deleteFromR2: async (key) => {
        deletedKeys.push(key);
      }
    };

    await assert.rejects(
      () => kycVerificationService.submitFullKyc({
        user: userDoc,
        payload: {
          agreedToKycDpdpConsent: true,
          businessDocType: 'trade_licence',
          panDocImage: 'data:image/jpeg;base64,' + 'A'.repeat(100),
          businessDocImage: 'data:image/jpeg;base64,' + 'B'.repeat(100),
          bankDocImage: 'data:image/jpeg;base64,' + 'C'.repeat(100),
          selfieDocImage: 'data:image/jpeg;base64,' + 'E'.repeat(100)
        },
        deps: { r2Service: mockR2 }
      }),
      /R2 network error/
    );

    assert.deepEqual(deletedKeys, ['kyc-review-docs/doc-1.jpg']);
  });

  it('getProfile and getKycStatus expose kycTier, kycFullStatus, kycFullReviewReason and strip kycFullDocs from getProfile', async () => {
    const mockUser = {
      _id: 'u1',
      email: 'seller@example.com',
      isPro: true,
      kycStatus: 'verified',
      kycTier: 'instant',
      kycFullStatus: 'rejected',
      kycFullReviewReason: 'Bank passbook photo was blurry',
      kycFullDocs: {
        panDocKey: 'kyc-review-docs/secret-pan.jpg',
        businessDocKey: 'kyc-review-docs/secret-biz.jpg',
        businessDocType: 'udyam',
        bankDocKey: 'kyc-review-docs/secret-bank.jpg'
      },
      totalShipments: 3,
      toObject() {
        return { ...this };
      }
    };

    const profileRes = createMockRes();
    await profileController.getProfile({ user: mockUser }, profileRes);
    assert.equal(profileRes.statusCode, 200);
    assert.equal(profileRes.body.kycTier, 'instant');
    assert.equal(profileRes.body.kycFullStatus, 'rejected');
    assert.equal(profileRes.body.kycFullReviewReason, 'Bank passbook photo was blurry');
    assert.equal(profileRes.body.kycFullDocs, undefined);

    const kycRes = createMockRes();
    await profileController.getKycStatus({ user: mockUser }, kycRes);
    assert.equal(kycRes.statusCode, 200);
    assert.equal(kycRes.body.kycTier, 'instant');
    assert.equal(kycRes.body.kycFullStatus, 'rejected');
    assert.equal(kycRes.body.kycFullReviewReason, 'Bank passbook photo was blurry');
    assert.equal(kycRes.body.kycFullBusinessDocType, 'udyam');
  });
});
