import ws from 'k6/ws';
import { check } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const wsConnectMs = new Trend('ws_connect_ms', true);
const alertDeliveryMs = new Trend('alert_delivery_ms', true);
const alertsReceived = new Counter('alerts_received');

const WS_URL = __ENV.WS_URL || 'ws://127.0.0.1:18080/stream';
const HOLD_MS = Number(__ENV.HOLD_MS || 8000);
const TARGET_VUS = Number(__ENV.WS_VUS || 100);

export const options = {
  stages: [
    { duration: '2s', target: Math.max(1, Math.floor(TARGET_VUS * 0.3)) },
    { duration: '2s', target: TARGET_VUS },
    { duration: '8s', target: TARGET_VUS },
    { duration: '1s', target: 0 },
  ],
  thresholds: {
    checks: ['rate>0.95'],
  },
};

export default function () {
  const started = Date.now();
  const res = ws.connect(WS_URL, {}, function (socket) {
    socket.on('open', () => {
      wsConnectMs.add(Date.now() - started);
    });

    socket.on('message', (data) => {
      alertsReceived.add(1);
      try {
        const parsed = JSON.parse(data);
        const sentTs = Number(parsed.tick_ts || parsed.ts);
        if (Number.isFinite(sentTs) && sentTs > 0) {
          const latency = Date.now() - sentTs;
          if (latency >= 0) alertDeliveryMs.add(latency);
        }
      } catch (_) {}
    });

    socket.setTimeout(() => {
      socket.close();
    }, HOLD_MS);
  });

  check(res, { 'ws handshake 101': (r) => r && r.status === 101 });
}
