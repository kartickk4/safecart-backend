/**
 * kycVerificationService.js
 * Zero-loophole, fail-closed PAN + Aadhaar + Selfie + Pickup Address KYC verification.
 * Never persists raw 12-digit Aadhaar numbers or raw document/selfie images.
 */

const crypto = require('crypto');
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

const aadhaarQrService = require('./aadhaarQrService');
const addressRtoService = require('./addressRtoService');
const aiRouterService = require('./aiRouterService');
const deepvueService = require('./deepvueService');
const User = loadMod('models', 'User');

const PAN_REGEX = /^[A-Z]{3}[ABCFGHLJPTF][A-Z]\d{4}[A-Z]$/;
const HONORIFICS = new Set(['MR', 'MRS', 'MS', 'MX', 'DR', 'SHRI', 'SMT', 'KUMARI', 'LATE']);

function maskPan(pan) {
  const clean = String(pan || '').trim().toUpperCase();
  if (clean.length !== 10) return '';
  return `${clean.slice(0, 2)}******${clean.slice(-2)}`;
}

function normalizeNameTokens(name) {
  return String(name || '')
    .toUpperCase()
    .replace(/[^A-Z\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t && !HONORIFICS.has(t));
}

/**
 * Validate Indian PAN format and 5th-letter surname rule.
 * For Individual PANs (4th letter === 'P'), 5th letter must match first letter of surname (last token).
 */
function validatePanWithName(panNumber, fullName) {
  const pan = String(panNumber || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!PAN_REGEX.test(pan)) {
    return {
      valid: false,
      validFormat: false,
      surnameMatch: false,
      panNormalized: pan,
      panMasked: '',
      reason: 'Invalid PAN format. Expected 10-character PAN (e.g., ABCDE1234F).'
    };
  }

  const tokens = normalizeNameTokens(fullName);
  if (tokens.length === 0) {
    return {
      valid: false,
      validFormat: true,
      surnameMatch: false,
      panNormalized: pan,
      panMasked: maskPan(pan),
      reason: 'Full name is required to verify PAN 5th-character surname rule.'
    };
  }

  const fourthChar = pan[3];
  const fifthChar = pan[4];
  const expectedChar = fourthChar === 'P'
    ? tokens[tokens.length - 1][0]
    : tokens[0][0];

  const surnameMatch = fifthChar === expectedChar;
  if (!surnameMatch) {
    return {
      valid: false,
      validFormat: true,
      surnameMatch: false,
      panNormalized: pan,
      panMasked: maskPan(pan),
      reason: `PAN 5th character (${fifthChar}) does not match surname initial (${expectedChar}).`
    };
  }

  return {
    valid: true,
    validFormat: true,
    surnameMatch: true,
    panNormalized: pan,
    panMasked: maskPan(pan),
    reason: 'PAN format and 5th-character check passed.'
  };
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

/**
 * Fuzzy name matching across PAN, Aadhaar, and user profile.
 * Handles word-order differences and minor OCR typos.
 */
function matchNames(nameA, nameB) {
  const tokensA = normalizeNameTokens(nameA);
  const tokensB = normalizeNameTokens(nameB);
  if (tokensA.length === 0 || tokensB.length === 0) {
    return { matched: false, score: 0 };
  }

  const sortedA = [...tokensA].sort().join(' ');
  const sortedB = [...tokensB].sort().join(' ');
  if (sortedA === sortedB) {
    return { matched: true, score: 1 };
  }

  // Token overlap (handles middle name present on ID vs omitted on profile)
  const setB = new Set(tokensB);
  let common = 0;
  for (const t of tokensA) {
    if (setB.has(t)) common += 1;
  }
  const minLen = Math.min(tokensA.length, tokensB.length);
  const overlapScore = minLen > 0 ? common / minLen : 0;

  const maxLen = Math.max(sortedA.length, sortedB.length);
  const editScore = maxLen > 0 ? 1 - levenshtein(sortedA, sortedB) / maxLen : 0;

  const score = Number(Math.max(overlapScore * 0.9, editScore).toFixed(3));
  return {
    matched: score >= 0.75,
    score
  };
}

/**
 * Normalize DD/MM/YYYY, DD-MM-YYYY, or YYYY-MM-DD into YYYY-MM-DD.
 */
function normalizeDob(dob) {
  const raw = String(dob || '').trim();
  if (!raw) return null;

  let match = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (match) {
    return `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  }

  match = raw.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (match) {
    return `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`;
  }

  return null;
}

function matchDob(dobA, dobB) {
  const normA = normalizeDob(dobA);
  const normB = normalizeDob(dobB);
  if (!normA || !normB) return false;
  return normA === normB;
}

/**
 * Salted SHA-256 hash for duplicate PAN/Aadhaar prevention without storing raw IDs.
 */
function hashKycIdentifier(type, value) {
  const salt = (process.env.KYC_HASH_SALT || process.env.JWT_SECRET || '').trim();
  if (!salt) {
    throw new Error('KYC_HASH_SALT or JWT_SECRET must be configured for KYC identifier hashing');
  }
  const normalized = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!normalized) {
    throw new Error(`Cannot hash empty ${type} identifier`);
  }
  return crypto
    .createHmac('sha256', salt)
    .update(`${type}:${normalized}`)
    .digest('hex');
}

function makeError(statusCode, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.extra = extra;
  return err;
}

/**
 * Execute full fail-closed KYC verification for an authenticated, phone+email verified user.
 */
async function verifyUserKyc({ user, payload = {}, deps = {} }) {
  const qrSvc = deps.aadhaarQrService || aadhaarQrService;
  const aiSvc = deps.aiRouterService || aiRouterService;
  const rtoSvc = deps.addressRtoService || addressRtoService;
  const deepvueSvc = deps.deepvueService || deepvueService;
  const UserModel = deps.User || User;

  if (!user || !user._id) {
    throw makeError(401, 'Authenticated user is required for KYC verification.');
  }
  if (user.isPhoneVerified !== true || user.isEmailVerified !== true) {
    throw makeError(403, 'Both phone number and email address must be verified before KYC.');
  }

  const {
    panNumber,
    panImage,
    aadhaarQrRaw,
    aadhaarNumber,
    aadhaarFrontImage,
    aadhaarBackImage,
    selfieImage,
    pickupAddress
  } = payload;

  if (!panNumber || !panImage) {
    throw makeError(400, 'PAN number and PAN card photo are required.');
  }
  if (!selfieImage) {
    throw makeError(400, 'Live selfie image is required for identity verification.');
  }

  // 1. PAN format + 5th-letter check against user profile name
  const panCheck = validatePanWithName(panNumber, user.fullName);
  if (!panCheck.valid) {
    throw makeError(400, panCheck.reason, { checks: { panFormatValid: panCheck.validFormat, panSurnameMatch: panCheck.surnameMatch } });
  }

  // 2. Duplicate PAN check
  const kycPanHash = hashKycIdentifier('pan', panCheck.panNormalized);
  const existingPanUser = await UserModel.findOne({ kycPanHash, _id: { $ne: user._id } });
  if (existingPanUser) {
    throw makeError(409, 'This PAN is already linked to another verified account.');
  }

  // 2b. Live Income Tax / NSDL PAN verification (Deepvue AI)
  let panRegistryVerified = false;
  let panRegistryTransientError = false;
  if (deepvueSvc && typeof deepvueSvc.verifyPanWithDeepvue === 'function') {
    const panRegistryResult = await deepvueSvc.verifyPanWithDeepvue(panCheck.panNormalized);
    if (panRegistryResult && panRegistryResult.configured) {
      if (panRegistryResult.valid === false) {
        throw makeError(400, panRegistryResult.error || 'PAN number does not exist or is inactive in Income Tax records.', {
          checks: { panFormatValid: panCheck.validFormat, panSurnameMatch: panCheck.surnameMatch, panRegistryVerified: false }
        });
      }
      if (panRegistryResult.valid === true) {
        if (panRegistryResult.fullName) {
          const registryNameMatch = matchNames(user.fullName, panRegistryResult.fullName);
          if (!registryNameMatch.matched) {
            throw makeError(400, 'PAN holder name in Income Tax records does not match your profile name.', {
              checks: { panFormatValid: panCheck.validFormat, panSurnameMatch: panCheck.surnameMatch, panRegistryVerified: false }
            });
          }
        }
        panRegistryVerified = true;
      } else if (panRegistryResult.transientError) {
        panRegistryTransientError = true;
      }
    }
  }

  // 3. Pickup address & pincode check via addressRtoService
  const addrObj = pickupAddress && typeof pickupAddress === 'object' ? pickupAddress : {};
  const cleanPincode = String(addrObj.pincode || payload.pickupPincode || user.pickupAddress?.pincode || user.pincode || '')
    .replace(/\D/g, '')
    .slice(0, 6);
  const fullPickupAddress = [
    addrObj.street || user.pickupAddress?.street || user.address,
    addrObj.landmark || user.pickupAddress?.landmark,
    addrObj.city || user.pickupAddress?.city || user.city,
    addrObj.state || user.pickupAddress?.state || user.state,
    cleanPincode
  ].filter(Boolean).join(', ');

  const rtoReport = rtoSvc.verifyAddressAndPredictRto({
    address: fullPickupAddress,
    pincode: cleanPincode,
    paymentMode: 'prepaid',
    amount: 0
  });

  if (!rtoReport.isValidPincode || !(addrObj.street || user.pickupAddress?.street || user.address)) {
    throw makeError(400, 'Valid pickup street address and 6-digit pincode are required.');
  }

  // 4. Aadhaar verification (Secure QR primary, front+back fallback)
  let qrData = null;
  let aadhaarLast4;
  let kycAadhaarHash;
  let aadhaarChecksumValid;
  let qrSignatureVerified = false;
  const reviewReasons = [];
  if (panRegistryTransientError) {
    reviewReasons.push('Live PAN registry verification temporarily unavailable — queued for manual verification.');
  }

  if (aadhaarQrRaw && String(aadhaarQrRaw).trim().length > 0) {
    try {
      qrData = qrSvc.parseAadhaarSecureQr(String(aadhaarQrRaw).trim());
    } catch (qrErr) {
      throw makeError(400, `Invalid Aadhaar Secure QR code: ${qrErr.message}`);
    }

    aadhaarLast4 = qrData.aadhaarLast4;
    aadhaarChecksumValid = Boolean(aadhaarLast4);
    qrSignatureVerified = Boolean(qrData.signatureVerified);

    if (!qrSignatureVerified) {
      reviewReasons.push(qrData.signatureReason || 'Aadhaar QR RSA signature could not be verified');
    }

    if (aadhaarNumber) {
      const cleanAadhaar = String(aadhaarNumber).replace(/[\s-]+/g, '');
      if (!qrSvc.isValidAadhaarNumber(cleanAadhaar)) {
        throw makeError(400, 'Aadhaar number failed Verhoeff checksum validation.');
      }
      if (aadhaarLast4 && cleanAadhaar.slice(-4) !== aadhaarLast4) {
        throw makeError(400, 'Aadhaar number last 4 digits do not match Secure QR.');
      }
      aadhaarChecksumValid = true;
      kycAadhaarHash = hashKycIdentifier('aadhaar', cleanAadhaar);
    } else {
      const qrFingerprint = `${qrData.name}|${qrData.dob}|${aadhaarLast4}|${qrData.pincode}`;
      kycAadhaarHash = hashKycIdentifier('aadhaar_qr', qrFingerprint);
    }
  } else {
    if (!aadhaarNumber || !aadhaarFrontImage || !aadhaarBackImage) {
      throw makeError(400, 'Provide Aadhaar Secure QR or 12-digit Aadhaar number with front and back photos.');
    }
    const cleanAadhaar = String(aadhaarNumber).replace(/[\s-]+/g, '');
    if (!qrSvc.isValidAadhaarNumber(cleanAadhaar)) {
      throw makeError(400, 'Aadhaar number failed Verhoeff checksum validation.');
    }
    aadhaarChecksumValid = true;
    aadhaarLast4 = cleanAadhaar.slice(-4);
    kycAadhaarHash = hashKycIdentifier('aadhaar', cleanAadhaar);
  }

  // 5. Duplicate Aadhaar check
  const existingAadhaarUser = await UserModel.findOne({ kycAadhaarHash, _id: { $ne: user._id } });
  if (existingAadhaarUser) {
    throw makeError(409, 'This Aadhaar is already linked to another verified account.');
  }

  // 6. Gemini Vision OCR + Tamper + Selfie Match (fail-closed if vision unavailable or fails)
  let panOcr = null;
  let aadhaarOcr = null;
  let nameMatch = matchNames(user.fullName, qrData ? qrData.name : user.fullName);
  let dobMatch = true;
  let selfieMatch = false;

  const visionAvailable = typeof aiSvc.hasVisionSupport === 'function' ? aiSvc.hasVisionSupport() : Boolean(process.env.GEMINI_API_KEY);
  if (!visionAvailable) {
    reviewReasons.push('Vision OCR & selfie verification service is not configured');
  } else {
    panOcr = await aiSvc.extractKycDocumentFromImage(panImage, 'pan');
    if (!panOcr || !panOcr.extracted || !panOcr.isValidDocument) {
      reviewReasons.push(panOcr?.error || 'Could not clearly read PAN card image');
    } else {
      if (panOcr.isLikelyTampered) {
        throw makeError(400, 'PAN card image flagged for potential tampering. Please upload a clear original photo.');
      }
      if (panOcr.documentNumber && panOcr.documentNumber.toUpperCase() !== panCheck.panNormalized) {
        throw makeError(400, 'Submitted PAN number does not match the PAN card image.');
      }
      if (panOcr.fullName) {
        const panNameCheck = matchNames(user.fullName, panOcr.fullName);
        if (!panNameCheck.matched) {
          throw makeError(400, 'Name on PAN card does not match your account profile name.');
        }
        nameMatch = panNameCheck;
      }
    }

    if (!qrData && aadhaarFrontImage) {
      aadhaarOcr = await aiSvc.extractKycDocumentFromImage(aadhaarFrontImage, 'aadhaar_front');
      if (!aadhaarOcr || !aadhaarOcr.extracted || !aadhaarOcr.isValidDocument) {
        reviewReasons.push(aadhaarOcr?.error || 'Could not clearly read Aadhaar front image');
      } else if (aadhaarOcr.isLikelyTampered) {
        throw makeError(400, 'Aadhaar card image flagged for potential tampering.');
      }
    }

    const aadhaarName = qrData?.name || aadhaarOcr?.fullName;
    if (aadhaarName) {
      const aadhaarNameCheck = matchNames(user.fullName, aadhaarName);
      if (!aadhaarNameCheck.matched) {
        throw makeError(400, 'Name on Aadhaar does not match your account profile name.');
      }
      nameMatch = aadhaarNameCheck;
    }

    const aadhaarDob = qrData?.dob || aadhaarOcr?.dob;
    if (panOcr?.dob && aadhaarDob) {
      dobMatch = matchDob(panOcr.dob, aadhaarDob);
      if (!dobMatch) {
        throw makeError(400, 'Date of birth on PAN card does not match Aadhaar.');
      }
    }

    const idPhotoForSelfie = aadhaarFrontImage || panImage;
    const selfieResult = await aiSvc.compareSelfieWithId(selfieImage, idPhotoForSelfie);
    if (!selfieResult || selfieResult.error) {
      reviewReasons.push(selfieResult?.error || 'Selfie comparison could not be completed');
    } else if (!selfieResult.isLiveSelfie) {
      throw makeError(400, 'Selfie failed liveness check. Please capture a live photo directly.');
    } else if (!selfieResult.matched) {
      throw makeError(400, 'Live selfie does not match the photo on your ID document.');
    } else {
      selfieMatch = true;
    }
  }

  // 7. Determine fail-closed final KYC status & tier
  let kycStatus;
  let kycTier;

  if (qrData) {
    if (qrSignatureVerified && reviewReasons.length === 0 && selfieMatch && dobMatch && nameMatch.matched) {
      kycStatus = 'verified';
      kycTier = 'full_cryptographic';
    } else {
      kycStatus = 'pending_review';
      kycTier = qrSignatureVerified ? 'full_cryptographic' : 'basic';
    }
  } else {
    if (reviewReasons.length === 0 && selfieMatch && dobMatch && nameMatch.matched) {
      kycStatus = 'verified';
      kycTier = 'basic';
    } else {
      kycStatus = 'pending_review';
      kycTier = 'none';
    }
  }

  const verifiedName = (qrData?.name || panOcr?.fullName || user.fullName || '').trim();
  const kycVerifiedAt = kycStatus === 'verified' ? new Date() : null;
  const kycReviewReason = kycStatus === 'verified' ? '' : (reviewReasons.join('; ') || 'Queued for manual verification');

  // 8. Persist ONLY safe masked/hashed fields on User (NEVER raw 12-digit Aadhaar or raw images)
  user.kycStatus = kycStatus;
  user.kycTier = kycTier;
  user.kycVerifiedName = verifiedName;
  user.kycPanMasked = panCheck.panMasked;
  user.kycAadhaarLast4 = aadhaarLast4;
  user.kycQrSignatureVerified = qrSignatureVerified;
  user.kycVerifiedAt = kycVerifiedAt;
  user.kycReviewReason = kycReviewReason;
  user.kycPanHash = kycPanHash;
  user.kycAadhaarHash = kycAadhaarHash;

  user.pickupAddress = {
    street: (addrObj.street || user.pickupAddress?.street || user.address || '').trim(),
    city: (addrObj.city || user.pickupAddress?.city || user.city || '').trim(),
    state: (addrObj.state || user.pickupAddress?.state || user.state || '').trim(),
    pincode: cleanPincode,
    landmark: (addrObj.landmark || user.pickupAddress?.landmark || '').trim()
  };
  if (!user.pincode) user.pincode = cleanPincode;

  await user.save();

  return {
    success: true,
    kycStatus,
    kycTier,
    kycVerifiedName: verifiedName,
    kycPanMasked: panCheck.panMasked,
    kycAadhaarLast4: aadhaarLast4,
    kycQrSignatureVerified: qrSignatureVerified,
    kycVerifiedAt: kycVerifiedAt ? kycVerifiedAt.toISOString() : null,
    kycReviewReason,
    checks: {
      panFormatValid: panCheck.validFormat,
      panSurnameMatch: panCheck.surnameMatch,
      panRegistryVerified,
      aadhaarChecksumValid,
      qrSignatureVerified,
      nameMatchScore: nameMatch.score,
      dobMatch,
      selfieMatch,
      addressValid: rtoReport.isValidPincode,
      rtoRiskLevel: rtoReport.riskLevel
    }
  };
}

module.exports = {
  PAN_REGEX,
  maskPan,
  validatePanWithName,
  matchNames,
  normalizeDob,
  matchDob,
  hashKycIdentifier,
  verifyUserKyc
};
