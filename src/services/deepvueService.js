/**
 * Deepvue AI Verification Service
 * Handles OAuth token caching (`POST /v1/authorize`) and live NSDL/Income Tax
 * PAN verification (`GET /v2/verification/pan-plus` with `/v1/verification/panbasic` fallback).
 */

const PAN_REGEX = /^[A-Z]{3}[ABCFGHLJPT][A-Z][0-9]{4}[A-Z]$/;

let tokenCache = {
  token: null,
  expiresAt: 0,
  clientId: null
};

function getCredentials() {
  const clientId = String(process.env.DEEPVUE_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.DEEPVUE_CLIENT_SECRET || '').trim();
  const baseUrl = String(process.env.DEEPVUE_BASE_URL || 'https://production.deepvue.tech')
    .trim()
    .replace(/\/+$/, '');
  return { clientId, clientSecret, baseUrl };
}

function isConfigured() {
  const { clientId, clientSecret } = getCredentials();
  return Boolean(clientId && clientSecret);
}

function resetTokenCache() {
  tokenCache = { token: null, expiresAt: 0, clientId: null };
}

async function getAccessToken({ fetchImpl = globalThis.fetch, forceRefresh = false } = {}) {
  const { clientId, clientSecret, baseUrl } = getCredentials();
  if (!clientId || !clientSecret) {
    return null;
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    tokenCache.token &&
    tokenCache.clientId === clientId &&
    now < tokenCache.expiresAt - 5 * 60 * 1000
  ) {
    return tokenCache.token;
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret
  });

  const resp = await fetchImpl(`${baseUrl}/v1/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString()
  });

  const payload = await resp.json().catch(() => ({}));
  const token = payload?.data?.token || payload?.access_token || payload?.token;
  if (!resp.ok || !token) {
    throw new Error(payload?.message || payload?.error || `Deepvue auth failed (${resp.status})`);
  }

  const expiresInSec = Number(payload?.expires_in) || 86400;
  tokenCache = {
    token,
    clientId,
    expiresAt: now + expiresInSec * 1000
  };
  return token;
}

function parsePanApiPayload(httpStatus, payload) {
  const d = payload?.data || payload || {};
  const statusStr = String(d.status || d.pan_status || payload?.status || '').toUpperCase();
  const msgStr = String(payload?.message || d?.message || payload?.error || '').toLowerCase();

  // Explicit invalid / non-existent PAN indicators
  if (
    httpStatus === 422 ||
    statusStr === 'INVALID' ||
    statusStr === 'NOT_FOUND' ||
    statusStr === 'FAKE' ||
    d.valid === false ||
    msgStr.includes('invalid pan') ||
    msgStr.includes('not found') ||
    msgStr.includes('does not exist')
  ) {
    return {
      configured: true,
      valid: false,
      status: statusStr || 'INVALID',
      fullName: null,
      category: null,
      aadhaarSeedingStatus: null,
      error: 'PAN number is invalid or does not exist in Income Tax records.'
    };
  }

  if (httpStatus >= 200 && httpStatus < 300) {
    const fullName = String(
      d.full_name || d.name || d.registered_name || d.name_on_card || ''
    ).trim() || null;
    const isValid =
      statusStr === 'VALID' ||
      statusStr === 'ACTIVE' ||
      statusStr === 'EXISTING AND VALID' ||
      d.valid === true ||
      Boolean(fullName);

    return {
      configured: true,
      valid: isValid,
      status: statusStr || (isValid ? 'VALID' : 'UNKNOWN'),
      fullName,
      category: d.category || d.pan_type || null,
      aadhaarSeedingStatus: d.aadhaar_seeding_status ?? d.aadhaar_linked ?? null,
      error: isValid ? null : 'PAN could not be confirmed as valid.'
    };
  }

  return {
    configured: true,
    valid: null,
    transientError: true,
    status: statusStr || `HTTP_${httpStatus}`,
    fullName: null,
    category: null,
    aadhaarSeedingStatus: null,
    error: payload?.message || payload?.error || `Deepvue verification error (${httpStatus})`
  };
}

/**
 * Verify a 10-character PAN against Deepvue AI's live Income Tax / NSDL endpoints.
 */
async function verifyPanWithDeepvue(panNumber, { fetchImpl = globalThis.fetch } = {}) {
  const normalizedPan = String(panNumber || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!PAN_REGEX.test(normalizedPan)) {
    return {
      configured: isConfigured(),
      valid: false,
      status: 'INVALID_FORMAT',
      fullName: null,
      error: 'Invalid PAN format.'
    };
  }

  const { clientSecret, baseUrl } = getCredentials();
  if (!isConfigured()) {
    return { configured: false, valid: null, error: 'Deepvue credentials not configured' };
  }

  try {
    let token = await getAccessToken({ fetchImpl });
    const endpoints = [
      `${baseUrl}/v2/verification/pan-plus?pan_number=${encodeURIComponent(normalizedPan)}`,
      `${baseUrl}/v1/verification/panbasic?pan_number=${encodeURIComponent(normalizedPan)}`
    ];

    for (let i = 0; i < endpoints.length; i += 1) {
      let resp = await fetchImpl(endpoints[i], {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
          'x-api-key': clientSecret,
          'X-Deepvue-Origin': 'securekaro-backend'
        }
      });

      // Retry once if cached token expired prematurely
      if (resp.status === 401) {
        token = await getAccessToken({ fetchImpl, forceRefresh: true });
        resp = await fetchImpl(endpoints[i], {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`,
            'x-api-key': clientSecret,
            'X-Deepvue-Origin': 'securekaro-backend'
          }
        });
      }

      const payload = await resp.json().catch(() => ({}));

      // If pan-plus route isn't enabled on the plan (403/404), fall back to panbasic
      if ((resp.status === 403 || resp.status === 404) && i === 0) {
        continue;
      }

      return parsePanApiPayload(resp.status, payload);
    }

    return {
      configured: true,
      valid: null,
      transientError: true,
      error: 'Deepvue PAN verification endpoint unavailable.'
    };
  } catch (err) {
    return {
      configured: true,
      valid: null,
      transientError: true,
      error: err?.message || 'Deepvue PAN verification request failed'
    };
  }
}

module.exports = {
  isConfigured,
  getAccessToken,
  verifyPanWithDeepvue,
  resetTokenCache
};
