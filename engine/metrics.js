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
    let latencies = [];
    let windowStart = Date.now();
    let timer = null;

    function recordTick() {
        ticks += 1;
    }

    function recordAlertLatency(ms) {
        if (Number.isFinite(ms) && ms >= 0) {
            latencies.push(ms);
        }
    }

    function report() {
        const now = Date.now();
        const elapsedSec = Math.max(0.001, (now - windowStart) / 1000);
        const ticksPerSec = (ticks / elapsedSec).toFixed(1);
        const p50 = percentile(latencies, 50);
        const p95 = percentile(latencies, 95);
        const p50Text = p50 === null ? 'n/a' : `${p50.toFixed(1)}ms`;
        const p95Text = p95 === null ? 'n/a' : `${p95.toFixed(1)}ms`;

        log(`[metrics] ticks/s=${ticksPerSec} alerts=${latencies.length} p50=${p50Text} p95=${p95Text}`);

        ticks = 0;
        latencies = [];
        windowStart = now;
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

    return { recordTick, recordAlertLatency, report, start, stop };
}

module.exports = {
    REPORT_INTERVAL_MS,
    percentile,
    createMetrics,
};
