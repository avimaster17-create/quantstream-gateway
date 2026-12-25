'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { VOLUME_WINDOW, createSymbolState, updateState, evaluate } = require('../engine/evaluator');
const { validateRule } = require('../engine/rules');

const SPIKE_RULE = {
    id: 'tech-vol-spike',
    name: 'Tech volume spike with price drop',
    symbols: ['AAPL', 'NVDA', 'MSFT', 'TSLA'],
    cooldown_ms: 5000,
    when: {
        all: [
            { field: 'volume_change_pct', op: '>', value: 300 },
            { field: 'price_change_pct', op: '<', value: 0 },
        ],
    },
};

test('evaluates every comparison operator', () => {
    const fields = { price: 100, volume: 500, price_change_pct: 2, volume_change_pct: 10 };
    assert.equal(evaluate({ field: 'price', op: '>', value: 99 }, fields), true);
    assert.equal(evaluate({ field: 'price', op: '>', value: 100 }, fields), false);
    assert.equal(evaluate({ field: 'price', op: '>=', value: 100 }, fields), true);
    assert.equal(evaluate({ field: 'price', op: '<', value: 101 }, fields), true);
    assert.equal(evaluate({ field: 'price', op: '<', value: 100 }, fields), false);
    assert.equal(evaluate({ field: 'price', op: '<=', value: 100 }, fields), true);
    assert.equal(evaluate({ field: 'price', op: '==', value: 100 }, fields), true);
    assert.equal(evaluate({ field: 'price', op: '==', value: 99 }, fields), false);
    assert.equal(evaluate({ field: 'price', op: '!=', value: 99 }, fields), true);
    assert.equal(evaluate({ field: 'price', op: '!=', value: 100 }, fields), false);
});

test('evaluates nested all / any / not combinators', () => {
    const fields = { price: 150, volume: 2000, price_change_pct: -2, volume_change_pct: 350 };
    const ast = {
        all: [
            { field: 'volume_change_pct', op: '>', value: 300 },
            {
                any: [
                    { field: 'price', op: '>', value: 200 },
                    { field: 'price_change_pct', op: '<=', value: -2 },
                ],
            },
            { not: { field: 'price', op: '==', value: 999 } },
        ],
    };
    assert.equal(evaluate(ast, fields), true);
    assert.equal(evaluate({ not: { field: 'price', op: '==', value: 150 } }, fields), false);
});

test('first tick has null derived fields and leaves on null evaluate to false', () => {
    const state = createSymbolState();
    const fields = updateState(state, { symbol: 'AAPL', price: 100, volume: 1000, ts: 1 });

    assert.equal(fields.price, 100);
    assert.equal(fields.volume, 1000);
    assert.equal(fields.price_change_pct, null);
    assert.equal(fields.volume_change_pct, null);

    assert.equal(evaluate({ field: 'price_change_pct', op: '!=', value: 0 }, fields), false);
    assert.equal(evaluate({ field: 'volume_change_pct', op: '>', value: -1000 }, fields), false);
    assert.equal(evaluate(SPIKE_RULE.when, fields), false);
});

test('rolling average uses last N=20 ticks excluding current', () => {
    const state = createSymbolState();
    // Feed 20 ticks of volume 100, then one outlier at 5000 (should not enter avg before evaluation).
    for (let i = 0; i < VOLUME_WINDOW; i++) {
        updateState(state, { symbol: 'NVDA', price: 100, volume: 100, ts: i });
    }
    const afterTwenty = updateState(state, { symbol: 'NVDA', price: 100, volume: 5000, ts: 20 });
    assert.equal(afterTwenty.volume_change_pct, 4900); // (5000 - 100) / 100 * 100

    // Window now has nineteen 100s and one 5000 -> avg = (1900 + 5000) / 20 = 345.
    const next = updateState(state, { symbol: 'NVDA', price: 100, volume: 345, ts: 21 });
    assert.equal(next.volume_change_pct, 0);
    assert.equal(state.volumes.length, VOLUME_WINDOW);
});

test('matches tech-vol-spike example rule on 5x volume jump with price drop', () => {
    const state = createSymbolState();
    updateState(state, { symbol: 'AAPL', price: 190, volume: 1000, ts: 1 });
    updateState(state, { symbol: 'AAPL', price: 190, volume: 1000, ts: 2 });
    const fields = updateState(state, { symbol: 'AAPL', price: 188, volume: 5000, ts: 3 });

    assert.equal(fields.volume_change_pct, 400);
    assert.ok(fields.price_change_pct < 0);
    assert.equal(evaluate(SPIKE_RULE.when, fields), true);

    // Same volume spike with a price rise must NOT match.
    const rising = updateState(state, { symbol: 'AAPL', price: 195, volume: 12000, ts: 4 });
    assert.equal(evaluate(SPIKE_RULE.when, rising), false);
});

test('validateRule accepts valid rule and rejects malformed/untrusted ASTs', () => {
    assert.deepEqual(validateRule(SPIKE_RULE), { ok: true, errors: [] });

    const badField = validateRule({
        ...SPIKE_RULE,
        when: { field: 'secret_key', op: '>', value: 1 },
    });
    assert.equal(badField.ok, false);

    const badOp = validateRule({
        ...SPIKE_RULE,
        when: { field: 'price', op: '===', value: 1 },
    });
    assert.equal(badOp.ok, false);

    const badValue = validateRule({
        ...SPIKE_RULE,
        when: { field: 'price', op: '>', value: '100' },
    });
    assert.equal(badValue.ok, false);

    // Depth 6 must be rejected (limit is 5).
    const tooDeep = validateRule({
        ...SPIKE_RULE,
        when: { not: { not: { not: { not: { not: { field: 'price', op: '>', value: 1 } } } } } },
    });
    assert.equal(tooDeep.ok, false);

    // 21 leaves must be rejected (limit is 20).
    const tooManyLeaves = validateRule({
        ...SPIKE_RULE,
        when: {
            any: Array.from({ length: 21 }, () => ({ field: 'price', op: '>', value: 1 })),
        },
    });
    assert.equal(tooManyLeaves.ok, false);
});
