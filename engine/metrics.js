'use strict';

const REPORT_INTERVAL_MS = 5000;

function percentile(values, p) {
    if (values.length === 0) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
    return sorted[Math.max(0, idx)];
}

function createMetrics({ intervalMs = REPORT_INTERVAL_MS, log = console.log } = {}) {
    let ticks = 0;
    let totalTicks = 0;
    let latencies = [];
    let windowStart = Date.now();
    let timer = null;

    function recordTick() {
        ticks += 1;
        totalTicks += 1;
    }

    function recordAlertLatency(ms) {
        if (Number.isFinite(ms) && ms >= 0) {
            latencies.push(ms);
        }
    }

    function snapshot() {
        const now = Date.now();
        const elapsedSec = Math.max(0.001, (now - windowStart) / 1000);
        return {
            ticksPerSec: Number((ticks / elapsedSec).toFixed(1)),
            totalTicks,
            alerts: latencies.length,
            p50Ms: percentile(latencies, 50),
            p95Ms: percentile(latencies, 95),
        };
    }

    function report() {
        const snap = snapshot();
        const p50Text = snap.p50Ms === null ? 'n/a' : `${snap.p50Ms.toFixed(1)}ms`;
        const p95Text = snap.p95Ms === null ? 'n/a' : `${snap.p95Ms.toFixed(1)}ms`;

        log(`[metrics] ticks/s=${snap.ticksPerSec.toFixed(1)} alerts=${snap.alerts} p50=${p50Text} p95=${p95Text}`);

        ticks = 0;
        latencies = [];
        windowStart = Date.now();
    }

    function start() {
        if (timer) return;
        windowStart = Date.now();
        timer = setInterval(report, intervalMs);
        timer.unref();
    }

    function stop() {
        if (!timer) return;
        clearInterval(timer);
        timer = null;
    }

    return { recordTick, recordAlertLatency, snapshot, report, start, stop };
}

module.exports = {
    REPORT_INTERVAL_MS,
    percentile,
    createMetrics,
};
