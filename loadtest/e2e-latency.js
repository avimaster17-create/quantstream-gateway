'use strict';

const net = require('net');
const crypto = require('crypto');
const { decodeFrame, OPCODE_TEXT } = require('../frames');

const HOST = process.env.GATEWAY_HOST || '127.0.0.1';
const GATEWAY_PORT = Number(process.env.GATEWAY_PORT) || 18080;
const TICK_PORT = Number(process.env.TICK_PORT) || 8081;
const SAMPLES = Number(process.env.SAMPLES) || 30;
const WARMUP = Number(process.env.WARMUP) || 5;
const INTERVAL_MS = Number(process.env.INTERVAL_MS) || 120;
const SYMBOL = process.env.PROBE_SYMBOL || 'AAPL';

function percentile(values, p) {
    if (values.length === 0) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
    return sorted[Math.max(0, idx)];
}

function sendMaskedText(socket, text) {
    const payload = Buffer.from(text, 'utf8');
    const mask = crypto.randomBytes(4);
    const header = Buffer.allocUnsafe(payload.length < 126 ? 2 : 4);
    header[0] = 0x81;
    if (payload.length < 126) {
        header[1] = 0x80 | payload.length;
    } else {
        header[1] = 0x80 | 126;
        header.writeUInt16BE(payload.length, 2);
    }
    const masked = Buffer.allocUnsafe(payload.length);
    for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
    socket.write(Buffer.concat([header, mask, masked]));
}

async function connectWs() {
    return new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: HOST, port: GATEWAY_PORT }, () => {
            const key = crypto.randomBytes(16).toString('base64');
            socket.write(
                [
                    'GET /stream HTTP/1.1',
                    `Host: ${HOST}:${GATEWAY_PORT}`,
                    'Upgrade: websocket',
                    'Connection: Upgrade',
                    `Sec-WebSocket-Key: ${key}`,
                    'Sec-WebSocket-Version: 13',
                ].join('\r\n') + '\r\n\r\n'
            );
        });

        let buf = Buffer.alloc(0);
        const onHandshake = (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            const end = buf.indexOf('\r\n\r\n');
            if (end === -1) return;
            const head = buf.subarray(0, end).toString('utf8');
            if (!head.startsWith('HTTP/1.1 101')) {
                reject(new Error(`WebSocket upgrade failed: ${head.split('\r\n')[0]}`));
                return;
            }
            socket.off('data', onHandshake);
            const rest = buf.subarray(end + 4);
            resolve({ socket, initialBuffer: rest });
        };

        socket.on('data', onHandshake);
        socket.once('error', reject);
    });
}

async function run() {
    const { socket: wsSocket, initialBuffer } = await connectWs();
    const tickSocket = await new Promise((resolve, reject) => {
        const s = net.createConnection({ host: HOST, port: TICK_PORT }, () => resolve(s));
        s.once('error', reject);
    });

    const sentAt = new Map();
    const latencies = [];
    let frameBuf = initialBuffer;
    let received = 0;
    const totalNeeded = WARMUP + SAMPLES;

    const done = new Promise((resolve) => {
        wsSocket.on('data', (chunk) => {
            frameBuf = Buffer.concat([frameBuf, chunk]);
            while (frameBuf.length > 0) {
                const frame = decodeFrame(frameBuf);
                if (!frame) break;
                frameBuf = frame.bytesConsumed === frameBuf.length
                    ? Buffer.alloc(0)
                    : frameBuf.subarray(frame.bytesConsumed);
                if (frame.opcode !== OPCODE_TEXT) continue;

                try {
                    const alert = JSON.parse(frame.payload.toString('utf8'));
                    const ts = Number(alert.tick_ts);
                    if (alert.rule_id === 'e2e-probe' && sentAt.has(ts)) {
                        const rtt = Date.now() - sentAt.get(ts);
                        sentAt.delete(ts);
                        received += 1;
                        if (received > WARMUP) latencies.push(rtt);
                        if (received >= totalNeeded) resolve();
                    }
                } catch (_) {}
            }
        });
    });

    // Send a steady stream of matching probe ticks (requires rule "e2e-probe" with cooldown_ms: 0).
    let sent = 0;
    const timer = setInterval(() => {
        if (sent >= totalNeeded) {
            clearInterval(timer);
            return;
        }
        const ts = Date.now();
        sentAt.set(ts, ts);
        sent += 1;
        tickSocket.write(JSON.stringify({ symbol: SYMBOL, price: 999.99, volume: 100, ts }) + '\n');
    }, INTERVAL_MS);

    await Promise.race([
        done,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout after ${received}/${totalNeeded} probe alerts`)), totalNeeded * INTERVAL_MS + 5000)),
    ]);

    clearInterval(timer);
    sendMaskedText(wsSocket, 'bye');
    wsSocket.end();
    tickSocket.end();

    console.log(JSON.stringify({
        warmup: WARMUP,
        samples: latencies.length,
        p50Ms: percentile(latencies, 50),
        p95Ms: percentile(latencies, 95),
        p99Ms: percentile(latencies, 99),
        maxMs: Math.max(...latencies),
    }));
}

run().catch((err) => {
    console.error('e2e-latency error:', err.message);
    process.exit(1);
});
