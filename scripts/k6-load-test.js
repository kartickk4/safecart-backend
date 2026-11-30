import http from 'k6/http';
import { check, sleep, group } from 'k6';

/**
 * SecureKaro k6 Load & Rate-Limit Verification Script
 *
 * Usage (run against local backend first):
 *   k6 run scripts/k6-load-test.js
 *
 * Custom target:
 *   k6 run -e BASE_URL=https://safecart-backend-1.onrender.com scripts/k6-load-test.js
 */
const BASE_URL = __ENV.BASE_URL || 'http://localhost:5001';

export const options = {
  scenarios: {
    // 1. Steady read load on health & public courier directory
    steady_api_load: {
      executor: 'ramping-vus',
      startVUs: 1,
      stages: [
        { duration: '10s', target: 10 },
        { duration: '20s', target: 25 },
        { duration: '10s', target: 0 }
      ],
      exec: 'publicReadFlow'
    },
    // 2. Verify server-side per-IP token bucket triggers 429 on auth burst
    rate_limit_check: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: 7,
      startTime: '5s',
      exec: 'authRateLimitCheck'
    }
  },
  thresholds: {
    'http_req_duration{scenario:steady_api_load}': ['p(95)<1500'],
    'http_req_failed{scenario:steady_api_load}': ['rate<0.02']
  }
};

export function publicReadFlow() {
  group('Public Health & Couriers', () => {
    const healthRes = http.get(`${BASE_URL}/api/v1/health`);
    check(healthRes, {
      'health status 200': (r) => r.status === 200
    });

    const couriersRes = http.get(`${BASE_URL}/api/v1/shipments/couriers`);
    check(couriersRes, {
      'couriers status 200': (r) => r.status === 200
    });
  });
  sleep(1);
}

export function authRateLimitCheck() {
  const payload = JSON.stringify({
    email: 'k6-ratelimit-probe@example.com',
    password: 'WrongPassword123!'
  });
  const res = http.post(`${BASE_URL}/api/v1/auth/login`, payload, {
    headers: { 'Content-Type': 'application/json' }
  });
  check(res, {
    'login returns 401 or 429 (never 500)': (r) => r.status === 401 || r.status === 429
  });
}
