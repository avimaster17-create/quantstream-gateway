'use strict';

const VOLUME_WINDOW = 20;

function createSymbolState() {
    return {
        prevPrice: null,
        volumes: [], // last N=20 volumes, excluding the current tick
    };
}

// Updates state in place and returns the fields available for evaluating the current tick.
// Derived fields are computed against PRIOR state so a spike does not dilute its own baseline.
function updateState(state, tick) {
    let priceChangePct = null;
    if (state.prevPrice !== null && state.prevPrice !== 0) {
        priceChangePct = ((tick.price - state.prevPrice) / state.prevPrice) * 100;
    }

    let volumeChangePct = null;
    if (state.volumes.length > 0) {
        let sum = 0;
        for (let i = 0; i < state.volumes.length; i++) {
            sum += state.volumes[i];
        }
        const avg = sum / state.volumes.length;
        if (avg !== 0) {
            volumeChangePct = ((tick.volume - avg) / avg) * 100;
        }
    }

    state.prevPrice = tick.price;
    state.volumes.push(tick.volume);
    if (state.volumes.length > VOLUME_WINDOW) {
        state.volumes.shift();
    }

    return {
        price: tick.price,
        volume: tick.volume,
        price_change_pct: priceChangePct,
        volume_change_pct: volumeChangePct,
    };
}

function compare(actual, op, expected) {
    switch (op) {
        case '>': return actual > expected;
        case '>=': return actual >= expected;
        case '<': return actual < expected;
        case '<=': return actual <= expected;
        case '==': return actual === expected;
        case '!=': return actual !== expected;
        default: return false;
    }
}

// Evaluates a validated rule AST against derived tick fields without eval/new Function.
function evaluate(ast, fields) {
    if (Object.prototype.hasOwnProperty.call(ast, 'all')) {
        return ast.all.every((child) => evaluate(child, fields));
    }
    if (Object.prototype.hasOwnProperty.call(ast, 'any')) {
        return ast.any.some((child) => evaluate(child, fields));
    }
    if (Object.prototype.hasOwnProperty.call(ast, 'not')) {
        return !evaluate(ast.not, fields);
    }

    const actual = fields[ast.field];
    // On the first tick, derived fields are null; comparisons against null must fail closed.
    if (actual === null || actual === undefined || !Number.isFinite(actual)) {
        return false;
    }

    return compare(actual, ast.op, ast.value);
}

module.exports = {
    VOLUME_WINDOW,
    createSymbolState,
    updateState,
    evaluate,
};
