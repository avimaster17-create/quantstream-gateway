'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { percentile, createMetrics } = require('../engine/metrics');

test('percentile computes nearest-rank p50 and p95 cleanly', () => {
    assert.equal(percentile([], 50), null);
    const sample = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.equal(percentile(sample, 50), 50);
    assert.equal(percentile(sample, 95), 95);
    assert.equal(percentile([10, 5, 20], 50), 10);
});

test('createMetrics logs ticks/s and p50/p95 then resets window', () => {
    const lines = [];
    const metrics = createMetrics({ log: (msg) => lines.push(msg) });
    metrics.recordTick();
    metrics.recordTick();
    metrics.recordAlertLatency(4);
    metrics.recordAlertLatency(12);
    metrics.report();

    assert.equal(lines.length, 1);
    assert.match(lines[0], /ticks\/s=/);
    assert.match(lines[0], /alerts=2 p50=4\.0ms p95=12\.0ms/);

    metrics.report();
    assert.match(lines[1], /alerts=0 p50=n\/a p95=n\/a/);
});
