'use strict';

const ALLOWED_FIELDS = new Set(['price', 'volume', 'price_change_pct', 'volume_change_pct']);
const ALLOWED_OPS = new Set(['>', '>=', '<', '<=', '==', '!=']);
const SYMBOL_UNIVERSE = new Set(['AAPL', 'NVDA', 'MSFT', 'TSLA']);
const ALLOWED_RULE_KEYS = new Set(['id', 'name', 'symbols', 'cooldown_ms', 'when']);
const MAX_DEPTH = 5;
const MAX_LEAVES = 20;

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateNode(node, depth, counts, path, errors) {
    if (!isPlainObject(node)) {
        errors.push(`${path}: must be an object`);
        return;
    }

    if (depth > MAX_DEPTH) {
        errors.push(`${path}: exceeds max AST depth of ${MAX_DEPTH}`);
        return;
    }

    const keys = Object.keys(node);
    const hasAll = Object.prototype.hasOwnProperty.call(node, 'all');
    const hasAny = Object.prototype.hasOwnProperty.call(node, 'any');
    const hasNot = Object.prototype.hasOwnProperty.call(node, 'not');
    const combinatorCount = Number(hasAll) + Number(hasAny) + Number(hasNot);

    if (combinatorCount > 1) {
        errors.push(`${path}: cannot mix combinators (all, any, not) in the same node`);
        return;
    }

    if (hasAll || hasAny) {
        const key = hasAll ? 'all' : 'any';
        if (keys.length !== 1) {
            errors.push(`${path}: combinator "${key}" cannot have extra properties`);
            return;
        }
        const children = node[key];
        if (!Array.isArray(children) || children.length === 0) {
            errors.push(`${path}.${key}: must be a non-empty array`);
            return;
        }
        children.forEach((child, i) => {
            validateNode(child, depth + 1, counts, `${path}.${key}[${i}]`, errors);
        });
        return;
    }

    if (hasNot) {
        if (keys.length !== 1) {
            errors.push(`${path}: combinator "not" cannot have extra properties`);
            return;
        }
        validateNode(node.not, depth + 1, counts, `${path}.not`, errors);
        return;
    }

    // Leaf node: must carry exactly { field, op, value }.
    counts.leaves += 1;
    if (counts.leaves > MAX_LEAVES) {
        errors.push(`${path}: exceeds max leaf count of ${MAX_LEAVES}`);
        return;
    }

    for (const key of keys) {
        if (key !== 'field' && key !== 'op' && key !== 'value') {
            errors.push(`${path}: unexpected property "${key}"`);
        }
    }

    if (typeof node.field !== 'string' || !ALLOWED_FIELDS.has(node.field)) {
        errors.push(`${path}.field: unknown field "${node.field}"`);
    }
    if (typeof node.op !== 'string' || !ALLOWED_OPS.has(node.op)) {
        errors.push(`${path}.op: unknown operator "${node.op}"`);
    }
    if (typeof node.value !== 'number' || !Number.isFinite(node.value)) {
        errors.push(`${path}.value: must be a finite number`);
    }
}

// Validates an untrusted rule object (e.g., from Redis or future LLM compiler).
// Returns { ok, errors } so callers never crash on malformed rules.
function validateRule(rule) {
    const errors = [];

    if (!isPlainObject(rule)) {
        return { ok: false, errors: ['rule: must be an object'] };
    }

    for (const key of Object.keys(rule)) {
        if (!ALLOWED_RULE_KEYS.has(key)) {
            errors.push(`${key}: unexpected top-level property`);
        }
    }

    if (typeof rule.id !== 'string' || rule.id.trim().length === 0) {
        errors.push('id: must be a non-empty string');
    }
    if (typeof rule.name !== 'string' || rule.name.trim().length === 0) {
        errors.push('name: must be a non-empty string');
    }
    if (!Array.isArray(rule.symbols) || rule.symbols.length === 0) {
        errors.push('symbols: must be a non-empty array of strings');
    } else {
        rule.symbols.forEach((sym, i) => {
            if (typeof sym !== 'string' || sym.trim().length === 0) {
                errors.push(`symbols[${i}]: must be a non-empty string`);
            } else if (!SYMBOL_UNIVERSE.has(sym)) {
                errors.push(`symbols[${i}]: symbol "${sym}" is not in allowed universe`);
            }
        });
    }
    if (typeof rule.cooldown_ms !== 'number' || !Number.isFinite(rule.cooldown_ms) || rule.cooldown_ms < 0) {
        errors.push('cooldown_ms: must be a non-negative finite number');
    }

    if (!isPlainObject(rule.when)) {
        errors.push('when: must be an object');
    } else {
        validateNode(rule.when, 1, { leaves: 0 }, 'when', errors);
    }

    return { ok: errors.length === 0, errors };
}

module.exports = {
    ALLOWED_FIELDS,
    ALLOWED_OPS,
    SYMBOL_UNIVERSE,
    MAX_DEPTH,
    MAX_LEAVES,
    validateRule,
};
