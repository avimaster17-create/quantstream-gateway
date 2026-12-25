import http from 'k6/http';
import { check, sleep } from 'k6';

const BRAIN_URL = __ENV.BRAIN_URL || 'http://127.0.0.1:8000';
const TARGET_VUS = Number(__ENV.BRAIN_VUS || 20);

const PROMPTS = [
  "Alert me if any tech stock's volume spikes 300% while the price drops",
  'Alert when AAPL price rises above 200',
  'Alert when NVDA drops below 120',
  'Notify if MSFT price goes above 450',
  'Alert if TSLA volume exceeds 10000',
];

export const options = {
  stages: [
    { duration: '2s', target: Math.max(1, Math.floor(TARGET_VUS * 0.25)) },
    { duration: '8s', target: TARGET_VUS },
    { duration: '1s', target: 0 },
  ],
  thresholds: {
    http_req_failed: ['rate<0.01'],
  },
};

export default function () {
  const text = PROMPTS[__ITER % PROMPTS.length];
  const res = http.post(
    `${BRAIN_URL}/rules/compile`,
    JSON.stringify({ text }),
    { headers: { 'Content-Type': 'application/json' } }
  );

  check(res, {
    'status 200': (r) => r.status === 200,
    'valid rule': (r) => {
      try {
        return r.json('valid') === true;
      } catch (_) {
        return false;
      }
    },
  });

  sleep(0.05);
}
