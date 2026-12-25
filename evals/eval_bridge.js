'use strict';

// Executes expected and compiled rules through the REAL engine/evaluator.js
// so behavioral eval never drifts from production evaluation semantics.
const fs = require('fs');
const { createSymbolState, updateState, evaluate } = require('../engine/evaluator');

function traceRule(rule, scenarios) {
    const out = [];
    const allowed = new Set(rule.symbols || []);
    for (const scenario of scenarios) {
        const states = new Map();
        for (const tick of scenario.ticks) {
            let state = states.get(tick.symbol);
            if (!state) {
                state = createSymbolState();
                states.set(tick.symbol, state);
            }
            const fields = updateState(state, tick);
            const fired = allowed.has(tick.symbol) && evaluate(rule.when, fields);
            out.push(fired ? 1 : 0);
        }
    }
    return out;
}

const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const scenarios = input.scenarios || [];
const pairs = input.pairs || [];
const results = {};

for (const pair of pairs) {
    const expTrace = traceRule(pair.expected, scenarios);
    const actTrace = traceRule(pair.actual, scenarios);
    let match = expTrace.length === actTrace.length;
    if (match) {
        for (let i = 0; i < expTrace.length; i++) {
            if (expTrace[i] !== actTrace[i]) {
                match = false;
                break;
            }
        }
    }
    results[pair.id] = { match, expectedFires: expTrace.reduce((a, b) => a + b, 0), actualFires: actTrace.reduce((a, b) => a + b, 0) };
}

process.stdout.write(JSON.stringify({ results }));
