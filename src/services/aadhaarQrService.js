/**
 * aadhaarQrService.js
 * UIDAI Aadhaar Verhoeff checksum validator, Secure QR (V1/V2/V3/V4) binary parser,
 * and fail-closed RSA-2048 SHA-256 signature verification.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// Verhoeff dihedral group D5 multiplication table
const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]
];

// Verhoeff permutation table
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8]
];

const DEFAULT_CERTS_DIR = path.resolve(__dirname, '..', 'certs', 'uidai');

/**
 * Validate a numeric string using the Verhoeff checksum algorithm.
 * @param {string} numStr
 * @returns {boolean}
 */
function verifyVerhoeff(numStr) {
  if (typeof numStr !== 'string' && typeof numStr !== 'number') return false;
  const clean = String(numStr).replace(/\s+/g, '');
  if (!/^\d+$/.test(clean) || clean.length === 0) return false;

  let c = 0;
  for (let i = 0; i < clean.length; i++) {
    const digit = clean.charCodeAt(clean.length - 1 - i) - 48;
    c = VERHOEFF_D[c][VERHOEFF_P[i % 8][digit]];
  }
  return c === 0;
}

/**
 * Validate a 12-digit Indian Aadhaar number (starts with 2-9 + passes Verhoeff).
 * @param {string} aadhaarNumber
 * @returns {boolean}
 */
function isValidAadhaarNumber(aadhaarNumber) {
  const clean = String(aadhaarNumber || '').replace(/[\s-]+/g, '');
  if (!/^[2-9]\d{11}$/.test(clean)) return false;
  return verifyVerhoeff(clean);
}

/**
 * Convert a base-10 BigInt string into a big-endian Buffer.
 * @param {string} bigIntStr
 * @returns {Buffer}
 */
function bigIntStringToBuffer(bigIntStr) {
  const clean = String(bigIntStr || '').trim();
  if (!/^\d+$/.test(clean) || clean.length < 10) {
    throw new Error('Invalid UIDAI Secure QR numeric payload');
  }
  let hex = BigInt(clean).toString(16);
  if (hex.length % 2 !== 0) {
    hex = '0' + hex;
  }
  return Buffer.from(hex, 'hex');
}

/**
 * Load UIDAI public keys from PEM strings and/or `.cer`/`.pem`/`.crt` files in `certsDir`.
 * @param {Object} [options]
 * @param {string} [options.certsDir]
 * @param {string|string[]} [options.publicKeysPem]
 * @returns {Array<{ label: string, key: crypto.KeyObject }>}
 */
function loadUidaiPublicKeys(options = {}) {
  const keys = [];
  const certsDir = options.certsDir || DEFAULT_CERTS_DIR;

  const tryAddPemOrCert = (rawContent, label) => {
    if (!rawContent) return;
    const text = Buffer.isBuffer(rawContent) ? rawContent.toString('utf8') : String(rawContent);

    // Extract all PEM CERTIFICATE or PUBLIC KEY blocks if present
    const pemBlocks = text.match(/-----BEGIN (?:CERTIFICATE|PUBLIC KEY|RSA PUBLIC KEY)-----[\s\S]*?-----END (?:CERTIFICATE|PUBLIC KEY|RSA PUBLIC KEY)-----/g);
    if (pemBlocks && pemBlocks.length > 0) {
      pemBlocks.forEach((block, idx) => {
        try {
          if (block.includes('BEGIN CERTIFICATE')) {
            const x509 = new crypto.X509Certificate(block);
            keys.push({ label: `${label}#${idx + 1}`, key: x509.publicKey });
          } else {
            keys.push({ label: `${label}#${idx + 1}`, key: crypto.createPublicKey(block) });
          }
        } catch (_) {
          // Ignore malformed block
        }
      });
      return;
    }

    // Fallback: DER-encoded binary .cer certificate
    if (Buffer.isBuffer(rawContent)) {
      try {
        const x509 = new crypto.X509Certificate(rawContent);
        keys.push({ label, key: x509.publicKey });
      } catch (_) {
        // Ignore invalid DER cert
      }
    }
  };

  // 1. Explicit override (e.g. unit tests)
  if (options.publicKeysPem) {
    const list = Array.isArray(options.publicKeysPem) ? options.publicKeysPem : [options.publicKeysPem];
    list.forEach((item, idx) => tryAddPemOrCert(item, `opt:${idx}`));
  }

  // 2. Environment variable UIDAI_PUBLIC_KEYS_PEM
  if (process.env.UIDAI_PUBLIC_KEYS_PEM) {
    tryAddPemOrCert(process.env.UIDAI_PUBLIC_KEYS_PEM, 'env:UIDAI_PUBLIC_KEYS_PEM');
  }

  // 3. Certificate files in src/certs/uidai/
  if (certsDir && fs.existsSync(certsDir)) {
    try {
      const files = fs.readdirSync(certsDir);
      for (const file of files) {
        if (/\.(cer|pem|crt)$/i.test(file)) {
          const fullPath = path.join(certsDir, file);
          const buf = fs.readFileSync(fullPath);
          tryAddPemOrCert(buf, `file:${file}`);
        }
      }
    } catch (_) {
      // Directory unreadable — fail-closed if no other keys
    }
  }

  return keys;
}

/**
 * Verify RSA-2048 SHA-256 signature over signedData.
 * Strictly fail-closed: returns signatureVerified=false if no keys are configured.
 * @param {Buffer} signedData
 * @param {Buffer} signature
 * @param {Object} [options]
 * @returns {{ signatureVerified: boolean, matchedCert: string|null, reason: string }}
 */
function verifyUidaiSignature(signedData, signature, options = {}) {
  if (!Buffer.isBuffer(signedData) || !Buffer.isBuffer(signature) || signature.length !== 256) {
    return {
      signatureVerified: false,
      matchedCert: null,
      reason: 'Invalid signed payload or signature length (expected 256 bytes)'
    };
  }

  const keys = loadUidaiPublicKeys(options);
  if (keys.length === 0) {
    return {
      signatureVerified: false,
      matchedCert: null,
      reason: 'No UIDAI public key certificates configured (fail-closed)'
    };
  }

  for (const { label, key } of keys) {
    try {
      const verifier = crypto.createVerify('RSA-SHA256');
      verifier.update(signedData);
      verifier.end();
      if (verifier.verify(key, signature)) {
        return {
          signatureVerified: true,
          matchedCert: label,
          reason: 'RSA-SHA256 signature verified against UIDAI public key'
        };
      }
    } catch (_) {
      // Try next key
    }
  }

  return {
    signatureVerified: false,
    matchedCert: null,
    reason: 'RSA-SHA256 signature verification failed against all configured UIDAI keys'
  };
}

/**
 * Parse a UIDAI Secure QR V1/V2/V3/V4 numeric payload and verify its RSA-2048 signature.
 *
 * Binary layout after zlib.inflateSync:
 *   [Optional "V2\xff" | "V3\xff" | "V4\xff"]
 *   [16 text fields separated by byte 0xFF (255)]:
 *     0: emailMobileIndicator ('0'=none, '1'=email, '2'=mobile, '3'=both)
 *     1: referenceId (first 4 digits = Aadhaar last4)
 *     2: name
 *     3: dob (DD-MM-YYYY or DD/MM/YYYY)
 *     4: gender (M/F/T)
 *     5: careOf
 *     6: district
 *     7: landmark
 *     8: house
 *     9: location
 *    10: pincode
 *    11: postOffice
 *    12: state
 *    13: street
 *    14: subDistrict
 *    15: vtc
 *   [Optional 32-byte email/mobile SHA-256 hashes depending on indicator]
 *   [Photo bytes (JPEG2000)]
 *   [Trailing 256-byte RSA-2048 SHA-256 signature]
 *
 * @param {string} rawQrString
 * @param {Object} [options]
 * @returns {Object}
 */
function parseAadhaarSecureQr(rawQrString, options = {}) {
  const compressedBytes = bigIntStringToBuffer(rawQrString);

  let decompressed;
  try {
    decompressed = zlib.inflateSync(compressedBytes);
  } catch (err) {
    throw new Error(`Failed to decompress UIDAI Secure QR payload: ${err.message}`, { cause: err });
  }

  if (decompressed.length <= 260) {
    throw new Error('Decompressed UIDAI Secure QR payload is too short');
  }

  // Slice trailing 256-byte RSA signature first so binary bytes never interfere
  const signatureOffset = decompressed.length - 256;
  const signedData = decompressed.subarray(0, signatureOffset);
  const signature = decompressed.subarray(signatureOffset);

  // Extract first 17 delimiter-separated text segments (optional V2/V3/V4 + 16 fields)
  const fields = [];
  let cursor = 0;
  const maxTextFields = 17;

  for (let i = 0; i < maxTextFields && cursor < signedData.length; i++) {
    const delimIdx = signedData.indexOf(255, cursor);
    if (delimIdx === -1) break;
    fields.push(signedData.subarray(cursor, delimIdx).toString('utf8').trim());
    cursor = delimIdx + 1;
    // If first field is not V2/V3/V4 version marker, we only need 16 text fields total
    if (i === 0 && !/^V[2-4]$/i.test(fields[0])) {
      // Continue until 16 fields collected
      while (fields.length < 16 && cursor < signedData.length) {
        const nextDelim = signedData.indexOf(255, cursor);
        if (nextDelim === -1) break;
        fields.push(signedData.subarray(cursor, nextDelim).toString('utf8').trim());
        cursor = nextDelim + 1;
      }
      break;
    }
  }

  let version = 'V1';
  let offset = 0;
  if (fields.length > 0 && /^V[2-4]$/i.test(fields[0])) {
    version = fields[0].toUpperCase();
    offset = 1;
  }

  if (fields.length - offset < 16) {
    throw new Error(`Malformed UIDAI Secure QR: expected 16 text fields, got ${fields.length - offset}`);
  }

  const emailMobileIndicator = fields[offset];
  const referenceId = fields[offset + 1];
  const name = fields[offset + 2];
  const dob = fields[offset + 3];
  const gender = fields[offset + 4];
  const careOf = fields[offset + 5];
  const district = fields[offset + 6];
  const landmark = fields[offset + 7];
  const house = fields[offset + 8];
  const location = fields[offset + 9];
  const pincode = fields[offset + 10];
  const postOffice = fields[offset + 11];
  const state = fields[offset + 12];
  const street = fields[offset + 13];
  const subDistrict = fields[offset + 14];
  const vtc = fields[offset + 15];

  // Skip optional 32-byte email/mobile hashes before photo bytes
  let photoStart = cursor;
  if (emailMobileIndicator === '1' || emailMobileIndicator === '2') {
    photoStart = Math.min(signedData.length, cursor + 32);
  } else if (emailMobileIndicator === '3') {
    photoStart = Math.min(signedData.length, cursor + 64);
  }
  const photoBytes = signedData.subarray(photoStart);

  const address = [house, street, landmark, location, vtc, subDistrict, district, state, pincode]
    .filter(Boolean)
    .join(', ');

  const aadhaarLast4 = /^\d{4}/.test(referenceId) ? referenceId.slice(0, 4) : '';
  const sigResult = verifyUidaiSignature(signedData, signature, options);

  return {
    version,
    emailMobileIndicator,
    referenceId,
    aadhaarLast4,
    name,
    dob,
    gender,
    careOf,
    house,
    street,
    landmark,
    location,
    vtc,
    postOffice,
    subDistrict,
    district,
    state,
    pincode: String(pincode || '').replace(/\D/g, '').slice(0, 6),
    address,
    photoBytes,
    signatureVerified: sigResult.signatureVerified,
    signatureReason: sigResult.reason,
    matchedCert: sigResult.matchedCert
  };
}

module.exports = {
  verifyVerhoeff,
  isValidAadhaarNumber,
  bigIntStringToBuffer,
  loadUidaiPublicKeys,
  verifyUidaiSignature,
  parseAadhaarSecureQr
};
