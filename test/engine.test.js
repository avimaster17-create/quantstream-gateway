'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseStreamFields, parseRulesHash, createProcessor, processEntries } = require('../engine/engine');

const SPIKE_RULE = {
    id: 'tech-vol-spike',
    name: 'Tech volume spike with price drop',
    symbols: ['AAPL', 'NVDA'],
    cooldown_ms: 5000,
    when: {
        all: [
            { field: 'volume_change_pct', op: '>', value: 300 },
            { field: 'price_change_pct', op: '<', value: 0 },
        ],
    },
};

test('parseStreamFields converts flat arrays and rejects bad entries', () => {
    assert.deepEqual(
        parseStreamFields(['symbol', 'AAPL', 'price', '189.42', 'volume', '1200', 'ts', '1735000000000']),
        { symbol: 'AAPL', price: 189.42, volume: 1200, ts: 1735000000000 }
    );
    assert.equal(parseStreamFields(['symbol', '', 'price', '10', 'volume', '1', 'ts', '1']), null);
    assert.equal(parseStreamFields(['symbol', 'AAPL', 'price', 'NaN', 'volume', '1', 'ts', '1']), null);
    assert.equal(parseStreamFields([]), null);
});

test('parseRulesHash skips bad JSON and invalid rules without throwing', () => {
    const rules = parseRulesHash({
        good: JSON.stringify(SPIKE_RULE),
        badJson: '{not json',
        badRule: JSON.stringify({ ...SPIKE_RULE, when: { field: 'hack', op: '>', value: 1 } }),
    });
    assert.equal(rules.length, 1);
    assert.equal(rules[0].id, 'tech-vol-spike');
});

test('processor filters symbols and enforces per-(rule, symbol) cooldown', async () => {
    const fired = [];
    const processor = createProcessor({ onAlert: async (alert) => fired.push(alert) });
    processor.setRules([SPIKE_RULE]);

    // Establish baseline for AAPL and TSLA (TSLA is not in rule.symbols).
    await processor.processTick({ symbol: 'AAPL', price: 100, volume: 100, ts: 1 }, 1000);
    await processor.processTick({ symbol: 'TSLA', price: 200, volume: 100, ts: 2 }, 1000);

    // TSLA spike must be ignored.
    await processor.processTick({ symbol: 'TSLA', price: 190, volume: 1000, ts: 3 }, 2000);
    assert.equal(fired.length, 0);

    // AAPL spike fires at t=2000.
    await processor.processTick({ symbol: 'AAPL', price: 98, volume: 500, ts: 4 }, 2000);
    assert.equal(fired.length, 1);
    assert.equal(fired[0].rule_id, 'tech-vol-spike');

    // Another spike inside 5000ms cooldown must be suppressed.
    await processor.processTick({ symbol: 'AAPL', price: 95, volume: 5000, ts: 5 }, 4000);
    assert.equal(fired.length, 1);

    // Same rule on NVDA is a separate (rule, symbol) cooldown bucket and still fires.
    await processor.processTick({ symbol: 'NVDA', price: 140, volume: 100, ts: 6 }, 4100);
    await processor.processTick({ symbol: 'NVDA', price: 138, volume: 500, ts: 7 }, 4200);
    assert.equal(fired.length, 2);
    assert.equal(fired[1].symbol, 'NVDA');

    // After cooldown expires (t=7001 >= 2000 + 5000), AAPL can fire again.
    await processor.processTick({ symbol: 'AAPL', price: 90, volume: 50000, ts: 8 }, 7001);
    assert.equal(fired.length, 3);
    assert.equal(fired[2].symbol, 'AAPL');
});

test('processEntries only XACKs after onAlert succeeds', async () => {
    const events = [];
    const fakeRedis = {
        xack: async (stream, group, id) => {
            events.push(`ack:${id}`);
        },
    };
    const processor = createProcessor({
        onAlert: async () => {
            events.push('alert');
        },
    });
    processor.setRules([SPIKE_RULE]);

    await processEntries(fakeRedis, 'engine', [
        ['1-0', ['symbol', 'AAPL', 'price', '100', 'volume', '100', 'ts', '1']],
        ['2-0', ['symbol', 'AAPL', 'price', '98', 'volume', '500', 'ts', '2']],
    ], processor);

    assert.deepEqual(events, ['ack:1-0', 'alert', 'ack:2-0']);
});
