'use strict';

const net = require('net');

const TICK_HOST = process.env.TICK_HOST || '127.0.0.1';
const TICK_PORT = Number(process.env.TICK_PORT) || 8081;
const CONNECTIONS = Number(process.env.CONNECTIONS) || 8;
const TARGET_RATE = Number(process.env.TARGET_RATE) || 2000;
const WARMUP_S = Number(process.env.WARMUP_S) || 2;
const DURATION_S = Number(process.env.DURATION_S) || 8;

const SYMBOLS = ['AAPL', 'NVDA', 'MSFT', 'TSLA'];
const PRICES = [189.42, 135.50, 425.10, 248.80];

async function run() {
    const sockets = [];
    await Promise.all(
        Array.from({ length: CONNECTIONS }, () =>
            new Promise((resolve, reject) => {
                const s = net.createConnection({ host: TICK_HOST, port: TICK_PORT }, () => resolve(s));
                s.on('error', () => {});
                s.once('error', reject);
                sockets.push(s);
            })
        )
    );

    const startTime = Date.now();
    const warmupEnd = startTime + WARMUP_S * 1000;
    const endTime = warmupEnd + DURATION_S * 1000;
    const stepMs = 10;
    const perConnRate = TARGET_RATE / CONNECTIONS;

    let seq = 0;
    let warmupSent = 0;
    let steadySent = 0;
    let carry = Array(CONNECTIONS).fill(0);

    await new Promise((resolve) => {
        const timer = setInterval(() => {
            const now = Date.now();
            if (now >= endTime) {
                clearInterval(timer);
                resolve();
                return;
            }

            // Linear ramp during warmup, constant target rate during steady-state window.
            const rampFactor = now < warmupEnd
                ? Math.max(0.1, (now - startTime) / (WARMUP_S * 1000))
                : 1;

            for (let c = 0; c < CONNECTIONS; c++) {
                const sock = sockets[c];
                if (sock.destroyed || !sock.writable) continue;
                carry[c] += (perConnRate * rampFactor * stepMs) / 1000;
                const count = Math.floor(carry[c]);
                carry[c] -= count;
                if (count === 0) continue;

                let batch = '';
                for (let i = 0; i < count; i++) {
                    const idx = seq % SYMBOLS.length;
                    seq += 1;
                    const price = Number((PRICES[idx] + ((seq % 7) - 3) * 0.05).toFixed(2));
                    const volume = 900 + (seq % 200);
                    batch += `{"symbol":"${SYMBOLS[idx]}","price":${price},"volume":${volume},"ts":${now}}\n`;
                }
                sock.write(batch);

                if (now < warmupEnd) warmupSent += count;
                else steadySent += count;
            }
        }, stepMs);
    });

    for (const s of sockets) s.end();
    const achievedRate = steadySent / DURATION_S;
    console.log(JSON.stringify({
        targetRate: TARGET_RATE,
        connections: CONNECTIONS,
        warmupSeconds: WARMUP_S,
        steadySeconds: DURATION_S,
        warmupSent,
        steadySent,
        achievedTicksPerSec: Number(achievedRate.toFixed(1)),
    }));
}

run().catch((err) => {
    console.error('tick-blaster error:', err.message);
    process.exit(1);
});
