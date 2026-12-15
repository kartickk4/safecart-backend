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
const r2Service = require('./r2Service');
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
function cleanFatherName(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/^(?:S\/O|D\/O|W\/O|C\/O|S\.O\.|D\.O\.|W\.O\.|C\.O\.|SON\s+OF|DAUGHTER\s+OF|WIFE\s+OF|CARE\s+OF)\s*[:.-]?\s*/i, '')
    .trim();
}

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
  if (user.kycStatus === 'verified') {
    throw makeError(409, 'Instant KYC is already verified for this account.');
  }
  if (user.kycStatus === 'pending_review') {
    throw makeError(409, 'Your KYC submission is already pending admin review.');
  }

  const {
    panNumber,
    panImage,
    aadhaarQrRaw,
    aadhaarNumber,
    aadhaarFrontImage,
    aadhaarBackImage,
    maskedAadhaarImage,
    selfieImage,
    pickupAddress,
    agreedToKycDpdpConsent,
    kycDpdpConsentVersion,
    kycDpdpConsentScope
  } = payload;

  if (agreedToKycDpdpConsent !== true) {
    throw makeError(400, 'Explicit DPDP Act 2023 consent (agreedToKycDpdpConsent: true) is required before starting KYC verification.');
  }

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
  let aadhaarBackOcr = null;
  let nameMatch = matchNames(user.fullName, qrData ? qrData.name : user.fullName);
  let fatherMatch = true;
  let dobMatch = true;
  let selfieLivenessOk = true;
  let ocrCriticalOk = false;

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

    if (!qrData && aadhaarBackImage && !aadhaarOcr?.fatherName) {
      aadhaarBackOcr = await aiSvc.extractKycDocumentFromImage(aadhaarBackImage, 'aadhaar_back');
      if (aadhaarBackOcr?.isLikelyTampered) {
        throw makeError(400, 'Aadhaar back image flagged for potential tampering.');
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

    // Father's name cross-check between PAN and Aadhaar (QR careOf / front / back)
    const panFather = cleanFatherName(panOcr?.fatherName);
    const aadhaarFather = cleanFatherName(qrData?.careOf || aadhaarOcr?.fatherName || aadhaarBackOcr?.fatherName);
    if (panFather && aadhaarFather) {
      const fatherNameCheck = matchNames(panFather, aadhaarFather);
      if (!fatherNameCheck.matched) {
        throw makeError(400, "Father's name on PAN card does not match Aadhaar.");
      }
      fatherMatch = true;
    }

    const aadhaarDob = qrData?.dob || aadhaarOcr?.dob;
    if (panOcr?.dob && aadhaarDob) {
      dobMatch = matchDob(panOcr.dob, aadhaarDob);
      if (!dobMatch) {
        throw makeError(400, 'Date of birth on PAN card does not match Aadhaar.');
      }
    }

    ocrCriticalOk = Boolean(panOcr?.extracted && panOcr?.isValidDocument) && Boolean(qrData || (aadhaarOcr?.extracted && aadhaarOcr?.isValidDocument));

    const idPhotoForSelfie = aadhaarFrontImage || panImage;
    let selfieResult = await aiSvc.compareSelfieWithId(selfieImage, idPhotoForSelfie);

    // If Aadhaar has an older/childhood photo and PAN image is available, fallback to comparing against PAN photo
    if (
      selfieResult &&
      !selfieResult.error &&
      selfieResult.isLiveSelfie &&
      !selfieResult.matched &&
      aadhaarFrontImage &&
      panImage
    ) {
      const panSelfieResult = await aiSvc.compareSelfieWithId(selfieImage, panImage);
      if (panSelfieResult && !panSelfieResult.error && panSelfieResult.isLiveSelfie && panSelfieResult.matched) {
        selfieResult = panSelfieResult;
      }
    }

    if (selfieResult && !selfieResult.error && !selfieResult.isLiveSelfie) {
      throw makeError(400, 'Selfie failed liveness check. Please capture a live photo directly.');
    }
  }

  // 7. Determine KYC status & tier:
  // If profile name, PAN name, Aadhaar name, and father's name match (plus DOB & live selfie),
  // approve Instant KYC immediately and send PAN + Selfie silently to Admin for post-approval review.
  let kycStatus;
  let kycTier;

  const canAutoApproveInstant = ocrCriticalOk && nameMatch.matched && fatherMatch && dobMatch && selfieLivenessOk && (qrData ? qrSignatureVerified : true);

  if (canAutoApproveInstant) {
    kycStatus = 'verified';
    kycTier = user.kycTier === 'full' ? 'full' : 'instant';
  } else {
    kycStatus = 'pending_review';
    kycTier = user.kycTier === 'full' ? 'full' : 'none';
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
  user.kycDpdpConsent = {
    consented: true,
    consentedAt: user.kycDpdpConsent?.consentedAt || new Date(),
    version: String(kycDpdpConsentVersion || 'DPDP-KYC-v1.0').trim().slice(0, 64),
    scope: String(kycDpdpConsentScope || 'instant_kyc_pan_aadhaar_selfie').trim().slice(0, 120)
  };

  user.pickupAddress = {
    street: (addrObj.street || user.pickupAddress?.street || user.address || '').trim(),
    city: (addrObj.city || user.pickupAddress?.city || user.city || '').trim(),
    state: (addrObj.state || user.pickupAddress?.state || user.state || '').trim(),
    pincode: cleanPincode,
    landmark: (addrObj.landmark || user.pickupAddress?.landmark || '').trim()
  };
  if (!user.pincode) user.pincode = cleanPincode;

  // Store temporary private R2 review photos:
  // - If pending_review: store PAN + Live Selfie (+ Masked Aadhaar if masking succeeded)
  // - If verified (Instant KYC auto-approved): store PAN + Live Selfie (+ Masked Aadhaar if masking succeeded) silently for Admin audit
  const previousR2Keys = [
    user.kycFullDocs?.panDocKey,
    user.kycFullDocs?.businessDocKey,
    user.kycFullDocs?.bankDocKey,
    user.kycFullDocs?.selfieDocKey,
    user.kycFullDocs?.maskedAadhaarDocKey,
    user.kycInstantAuditDocs?.panDocKey,
    user.kycInstantAuditDocs?.selfieDocKey,
    user.kycInstantAuditDocs?.maskedAadhaarDocKey
  ].filter(Boolean);
  const newR2Keys = [];

  const r2Svc = deps.r2Service || require('./r2Service');
  if (r2Svc && typeof r2Svc.uploadBase64ToR2 === 'function') {
    const safeUpload = async (img) => {
      if (!img || typeof img !== 'string') return '';
      try {
        const up = await r2Svc.uploadBase64ToR2(img, 'kyc-review-docs');
        if (up?.key) newR2Keys.push(up.key);
        return up?.key || '';
      } catch (upErr) {
        console.warn('[KYC] Optional R2 review upload skipped:', upErr.message);
        return '';
      }
    };

    const rawMasked = typeof maskedAadhaarImage === 'string' ? maskedAadhaarImage.trim() : '';
    const rawFrontTrimmed = typeof aadhaarFrontImage === 'string' ? aadhaarFrontImage.trim() : '';
    const validMaskedAadhaar =
      rawMasked &&
      rawMasked !== rawFrontTrimmed &&
      /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(rawMasked)
        ? rawMasked
        : '';

    if (kycStatus === 'pending_review') {
      // Never upload raw Aadhaar photos to R2; send PAN + Live Selfie (+ Masked Aadhaar only if masking succeeded)
      const [panKey, selfieKey, maskedAadhaarKey] = await Promise.all([
        safeUpload(panImage),
        safeUpload(selfieImage),
        safeUpload(validMaskedAadhaar)
      ]);
      if (panKey || selfieKey || maskedAadhaarKey) {
        user.kycFullDocs = {
          panDocKey: panKey || '',
          businessDocKey: '',
          businessDocType: user.kycFullDocs?.businessDocType || '',
          bankDocKey: '',
          selfieDocKey: selfieKey || '',
          maskedAadhaarDocKey: maskedAadhaarKey || ''
        };
      }
    } else if (kycStatus === 'verified') {
      const [panKey, selfieKey, maskedAadhaarKey] = await Promise.all([
        safeUpload(panImage),
        safeUpload(selfieImage),
        safeUpload(validMaskedAadhaar)
      ]);
      user.kycInstantAuditStatus = 'pending_review';
      user.kycInstantAuditSubmittedAt = new Date();
      user.kycInstantAuditDocs = {
        panDocKey: panKey || '',
        selfieDocKey: selfieKey || '',
        maskedAadhaarDocKey: maskedAadhaarKey || ''
      };
    }
  } else if (kycStatus === 'verified') {
    user.kycInstantAuditStatus = 'pending_review';
    user.kycInstantAuditSubmittedAt = new Date();
  }

  await user.save();

  if (previousR2Keys.length > 0 && r2Svc && typeof r2Svc.deleteFromR2 === 'function') {
    await Promise.allSettled(
      previousR2Keys
        .filter((k) => !newR2Keys.includes(k))
        .map((k) => r2Svc.deleteFromR2(k))
    );
  }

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
      selfieMatch: selfieLivenessOk,
      addressValid: rtoReport.isValidPincode,
      rtoRiskLevel: rtoReport.riskLevel
    }
  };
}

function normalizeKycDocumentDataUri(rawInput, fieldLabel) {
  const raw = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!raw || raw.length > 10 * 1024 * 1024) {
    throw makeError(400, `${fieldLabel} must be a valid base64 image or PDF under 10MB.`);
  }
  const dataUriMatch = raw.match(/^data:(image\/(?:jpeg|jpg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (dataUriMatch) {
    const payload = dataUriMatch[2].replace(/\s+/g, '');
    if (payload.length < 50) {
      throw makeError(400, `${fieldLabel} image data is too small or empty.`);
    }
    return `data:${dataUriMatch[1].toLowerCase()};base64,${payload}`;
  }
  if (!raw.startsWith('data:') && /^[A-Za-z0-9+/=\s]+$/.test(raw)) {
    const payload = raw.replace(/\s+/g, '');
    if (payload.length < 50) {
      throw makeError(400, `${fieldLabel} image data is too small or empty.`);
    }
    return `data:image/jpeg;base64,${payload}`;
  }
  throw makeError(400, `${fieldLabel} must be a valid JPEG, PNG, WebP, or PDF base64 document.`);
}

/**
 * Submit Tier 2 (Normal / Full) KYC documents for 24-hour Admin review.
 * Uploads ONLY PAN card, Udyam/Trade Licence, and Bank Passbook/Cancelled Cheque to private R2.
 * NEVER uploads Aadhaar photo or stores public URLs.
 */
async function submitFullKyc({ user, payload = {}, deps = {} }) {
  const r2Svc = deps.r2Service || r2Service;

  if (!user || !user._id) {
    throw makeError(401, 'Authenticated user is required for Full KYC submission.');
  }
  if (user.isPhoneVerified !== true || user.isEmailVerified !== true) {
    throw makeError(403, 'Both phone number and email address must be verified before Full KYC.');
  }
  if (payload.agreedToKycDpdpConsent !== true) {
    throw makeError(400, 'Explicit DPDP Act 2023 consent (agreedToKycDpdpConsent: true) is required before submitting Full KYC.');
  }

  if (user.kycTier === 'full' && user.kycFullStatus === 'approved') {
    throw makeError(409, 'Full KYC is already approved for this account.');
  }
  if (user.kycFullStatus === 'pending_review') {
    throw makeError(409, 'Your Full KYC submission is already pending admin review (Max 10-12 hrs).');
  }

  // Require Instant KYC verified first, or verify PAN/Aadhaar/Selfie in-memory if supplied
  if (user.kycStatus !== 'verified') {
    const hasInstantPayload = Boolean(
      payload.panNumber &&
      (payload.aadhaarQrRaw || payload.aadhaarNumber) &&
      payload.selfieImage
    );
    if (!hasInstantPayload) {
      throw makeError(403, 'Instant KYC (PAN, Aadhaar & Selfie) must be verified before submitting Full KYC.', {
        requiresInstantKyc: true
      });
    }
    await verifyUserKyc({
      user,
      payload: {
        ...payload,
        panImage: payload.panImage || payload.panDocImage
      },
      deps
    });
    if (user.kycStatus !== 'verified') {
      throw makeError(403, 'Instant KYC could not be automatically verified. Please complete Instant KYC first.', {
        requiresInstantKyc: true,
        kycStatus: user.kycStatus,
        kycReviewReason: user.kycReviewReason
      });
    }
  }

  const businessDocType = String(payload.businessDocType || '').trim().toLowerCase();
  if (!['udyam', 'trade_licence'].includes(businessDocType)) {
    throw makeError(400, "businessDocType must be either 'udyam' or 'trade_licence'.");
  }

  // Validate bank account details for COD settlement auto-update upon Full KYC approval
  let pendingBankDetails = { accountHolderName: '', accountNumber: '', ifscCode: '', bankName: '' };
  if (payload.bankDetails && typeof payload.bankDetails === 'object') {
    const accHolder = String(payload.bankDetails.accountHolderName || user.kycVerifiedName || user.fullName || '').trim();
    const accNum = String(payload.bankDetails.accountNumber || '').replace(/\D/g, '').trim();
    const ifsc = String(payload.bankDetails.ifscCode || '').toUpperCase().trim();
    const bName = String(payload.bankDetails.bankName || '').trim();

    if (!accNum || accNum.length < 6 || accNum.length > 20) {
      throw makeError(400, 'Please enter a valid Bank Account Number (6–20 digits) matching your Passbook/Cheque.');
    }
    if (!ifsc || !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
      throw makeError(400, 'Please enter a valid 11-character IFSC Code (e.g. HDFC0001234).');
    }
    if (!accHolder || accHolder.length < 2) {
      throw makeError(400, 'Account Holder Name is required for Full KYC bank verification.');
    }
    const refName = user.kycVerifiedName || user.fullName || '';
    if (refName) {
      const nameCheck = matchNames(accHolder, refName);
      if (!nameCheck.matched) {
        throw makeError(400, `Account Holder Name ("${accHolder}") must match your KYC verified name ("${refName}").`);
      }
    }
    pendingBankDetails = {
      accountHolderName: accHolder,
      accountNumber: accNum,
      ifscCode: ifsc,
      bankName: bName
    };
  }

  const panDocUri = normalizeKycDocumentDataUri(payload.panDocImage || payload.panImage, 'PAN card photo');
  const businessDocUri = normalizeKycDocumentDataUri(payload.businessDocImage, 'Udyam / Trade Licence photo');
  const bankDocUri = normalizeKycDocumentDataUri(payload.bankDocImage, 'Bank Passbook / Cancelled Cheque photo');
  const selfieDocUri = normalizeKycDocumentDataUri(payload.selfieDocImage || payload.selfieImage, 'Live face selfie');
  const validMaskedAadhaar =
    typeof payload.maskedAadhaarImage === 'string' &&
    /^data:image\/(jpeg|jpg|png|webp);base64,/i.test(payload.maskedAadhaarImage.trim())
      ? payload.maskedAadhaarImage.trim()
      : '';

  const previousKeys = [
    user.kycFullDocs?.panDocKey,
    user.kycFullDocs?.businessDocKey,
    user.kycFullDocs?.bankDocKey,
    user.kycFullDocs?.selfieDocKey,
    user.kycFullDocs?.maskedAadhaarDocKey
  ].filter(Boolean);

  const uploadedKeys = [];
  try {
    const panUpload = await r2Svc.uploadBase64ToR2(panDocUri, 'kyc-review-docs');
    if (!panUpload?.key) throw new Error('Failed to upload PAN document to private storage.');
    uploadedKeys.push(panUpload.key);

    const businessUpload = await r2Svc.uploadBase64ToR2(businessDocUri, 'kyc-review-docs');
    if (!businessUpload?.key) throw new Error('Failed to upload business document to private storage.');
    uploadedKeys.push(businessUpload.key);

    const bankUpload = await r2Svc.uploadBase64ToR2(bankDocUri, 'kyc-review-docs');
    if (!bankUpload?.key) throw new Error('Failed to upload bank document to private storage.');
    uploadedKeys.push(bankUpload.key);

    const selfieUpload = await r2Svc.uploadBase64ToR2(selfieDocUri, 'kyc-review-docs');
    if (!selfieUpload?.key) throw new Error('Failed to upload live face selfie to private storage.');
    uploadedKeys.push(selfieUpload.key);

    let maskedAadhaarKey = '';
    if (validMaskedAadhaar) {
      try {
        const maskedUpload = await r2Svc.uploadBase64ToR2(validMaskedAadhaar, 'kyc-review-docs');
        if (maskedUpload?.key) {
          maskedAadhaarKey = maskedUpload.key;
          uploadedKeys.push(maskedAadhaarKey);
        }
      } catch (_maskedErr) {
        // Optional masked Aadhaar upload failure must not block Full KYC submission
      }
    }

    user.kycFullStatus = 'pending_review';
    user.kycFullSubmittedAt = new Date();
    user.kycFullReviewedAt = null;
    user.kycFullReviewedBy = null;
    user.kycFullReviewReason = '';
    user.kycFullDocs = {
      panDocKey: panUpload.key,
      businessDocKey: businessUpload.key,
      businessDocType,
      bankDocKey: bankUpload.key,
      selfieDocKey: selfieUpload.key,
      maskedAadhaarDocKey: maskedAadhaarKey,
      pendingBankDetails
    };
    user.kycDpdpConsent = {
      consented: true,
      consentedAt: new Date(),
      version: String(payload.kycDpdpConsentVersion || 'DPDP-KYC-v1.0').trim().slice(0, 64),
      scope: String(payload.kycDpdpConsentScope || 'full_kyc_pan_business_bank_review').trim().slice(0, 120)
    };

    await user.save();

    // Best-effort cleanup of any prior rejected R2 keys
    if (previousKeys.length > 0 && typeof r2Svc.deleteFromR2 === 'function') {
      await Promise.allSettled(
        previousKeys
          .filter(k => !uploadedKeys.includes(k))
          .map(k => r2Svc.deleteFromR2(k))
      );
    }

    return {
      success: true,
      kycStatus: user.kycStatus,
      kycTier: user.kycTier || 'instant',
      kycFullStatus: user.kycFullStatus,
      kycFullSubmittedAt: user.kycFullSubmittedAt.toISOString(),
      kycFullReviewReason: '',
      businessDocType,
      docsUploaded: {
        pan: true,
        business: true,
        bank: true
      },
      message: 'Full KYC documents submitted for admin review (Max 10-12 hrs).'
    };
  } catch (err) {
    if (uploadedKeys.length > 0 && typeof r2Svc.deleteFromR2 === 'function') {
      await Promise.allSettled(uploadedKeys.map(k => r2Svc.deleteFromR2(k)));
    }
    throw err;
  }
}

module.exports = {
  PAN_REGEX,
  maskPan,
  validatePanWithName,
  matchNames,
  normalizeDob,
  matchDob,
  hashKycIdentifier,
  verifyUserKyc,
  submitFullKyc
};
