const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const deepvueService = require('../src/services/deepvueService');

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    }
  };
}

describe('deepvueService', () => {
  const prevId = process.env.DEEPVUE_CLIENT_ID;
  const prevSecret = process.env.DEEPVUE_CLIENT_SECRET;

  beforeEach(() => {
    deepvueService.resetTokenCache();
    process.env.DEEPVUE_CLIENT_ID = 'test_client_id';
    process.env.DEEPVUE_CLIENT_SECRET = 'test_client_secret';
  });

  afterEach(() => {
    deepvueService.resetTokenCache();
    if (prevId === undefined) delete process.env.DEEPVUE_CLIENT_ID;
    else process.env.DEEPVUE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.DEEPVUE_CLIENT_SECRET;
    else process.env.DEEPVUE_CLIENT_SECRET = prevSecret;
  });

  it('returns configured=false when credentials are missing', async () => {
    delete process.env.DEEPVUE_CLIENT_ID;
    delete process.env.DEEPVUE_CLIENT_SECRET;

    const result = await deepvueService.verifyPanWithDeepvue('JKGPD2589L');
    assert.equal(result.configured, false);
    assert.equal(result.valid, null);
  });

  it('caches OAuth access token across calls and parses valid pan-plus response', async () => {
    let authCalls = 0;
    let panCalls = 0;

    const fetchImpl = async (url, opts) => {
      if (url.endsWith('/v1/authorize')) {
        authCalls += 1;
        assert.equal(opts.method, 'POST');
        return jsonResponse(200, { data: { token: 'dv_tok_123' }, expires_in: 86400 });
      }
      if (url.includes('/v2/verification/pan-plus?pan_number=JKGPD2589L')) {
        panCalls += 1;
        assert.equal(opts.headers.Authorization, 'Bearer dv_tok_123');
        assert.equal(opts.headers['x-api-key'], 'test_client_secret');
        return jsonResponse(200, {
          data: {
            status: 'VALID',
            full_name: 'KARTICK DAS',
            category: 'Individual',
            aadhaar_seeding_status: 'Y'
          }
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const r1 = await deepvueService.verifyPanWithDeepvue('JKGPD2589L', { fetchImpl });
    const r2 = await deepvueService.verifyPanWithDeepvue('JKGPD2589L', { fetchImpl });

    assert.equal(authCalls, 1);
    assert.equal(panCalls, 2);
    assert.equal(r1.configured, true);
    assert.equal(r1.valid, true);
    assert.equal(r1.fullName, 'KARTICK DAS');
    assert.equal(r1.status, 'VALID');
    assert.equal(r2.valid, true);
  });

  it('marks non-existent or invalid PAN as valid=false', async () => {
    const fetchImpl = async (url) => {
      if (url.endsWith('/v1/authorize')) {
        return jsonResponse(200, { access_token: 'dv_tok_456', expires_in: 3600 });
      }
      if (url.includes('/v2/verification/pan-plus?pan_number=JKIPD2589L')) {
        return jsonResponse(422, { message: 'Invalid PAN or not found' });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const result = await deepvueService.verifyPanWithDeepvue('JKIPD2589L', { fetchImpl });
    assert.equal(result.configured, true);
    assert.equal(result.valid, false);
  });

  it('falls back to /v1/verification/panbasic when pan-plus returns 404', async () => {
    const visited = [];
    const fetchImpl = async (url) => {
      visited.push(url);
      if (url.endsWith('/v1/authorize')) {
        return jsonResponse(200, { token: 'dv_tok_789', expires_in: 3600 });
      }
      if (url.includes('/v2/verification/pan-plus')) {
        return jsonResponse(404, { message: 'Not subscribed to pan-plus' });
      }
      if (url.includes('/v1/verification/panbasic?pan_number=JKGPD2589L')) {
        return jsonResponse(200, { data: { status: 'VALID', full_name: 'KARTICK DAS' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const result = await deepvueService.verifyPanWithDeepvue('JKGPD2589L', { fetchImpl });
    assert.equal(result.configured, true);
    assert.equal(result.valid, true);
    assert.equal(result.fullName, 'KARTICK DAS');
    assert.ok(visited.some((u) => u.includes('/v2/verification/pan-plus')));
    assert.ok(visited.some((u) => u.includes('/v1/verification/panbasic')));
  });

  it('returns transientError=true on network or 5xx errors', async () => {
    const fetchImpl = async (url) => {
      if (url.endsWith('/v1/authorize')) {
        return jsonResponse(200, { token: 'dv_tok_net', expires_in: 3600 });
      }
      return jsonResponse(503, { message: 'Upstream timeout' });
    };

    const result = await deepvueService.verifyPanWithDeepvue('JKGPD2589L', { fetchImpl });
    assert.equal(result.configured, true);
    assert.equal(result.valid, null);
    assert.equal(result.transientError, true);
  });
});
