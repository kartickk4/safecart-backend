import http from 'k6/http';
import { check, sleep } from 'k6';

/**
 * SecureKaro Full-Capacity Stress & Soak Test (Run ONLY against Staging!)
 *
 * Stress mode (default — finds breaking point up to 300 concurrent VUs):
 *   k6 run -e BASE_URL=https://staging-api.securekaro.in scripts/k6-stress-soak.js
 *
 * Soak mode (30-minute endurance test for memory leaks / pool exhaustion):
 *   k6 run -e MODE=soak -e BASE_URL=https://staging-api.securekaro.in scripts/k6-stress-soak.js
 */
const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:5001';
const MODE = (__ENV.MODE || 'stress').toLowerCase();

const stressStages = [
  { duration: '30s', target: 50 },
  { duration: '1m', target: 150 },
  { duration: '1m', target: 300 },
  { duration: '30s', target: 0 }
];

const soakStages = [
  { duration: '2m', target: 50 },
  { duration: '26m', target: 50 },
  { duration: '2m', target: 0 }
];

export const options = {
  stages: MODE === 'soak' ? soakStages : stressStages,
  thresholds: {
    http_req_duration: ['p(95)<2000'],
    http_req_failed: ['rate<0.05']
  }
};

export default function () {
  const healthRes = http.get(`${BASE_URL}/api/v1/health`);
  check(healthRes, { 'health 200': (r) => r.status === 200 });

  const couriersRes = http.get(`${BASE_URL}/api/v1/shipments/couriers`);
  check(couriersRes, { 'couriers 200': (r) => r.status === 200 });

  sleep(1);
}
