'use strict';

const Redis = require('ioredis');
const { validateRule } = require('./rules');
const { createSymbolState, updateState, evaluate } = require('./evaluator');
const { createAlertStore, createPgPool } = require('./store');
const { createMetrics } = require('./metrics');

const STREAM_KEY = 'market:ticks';
const ALERTS_CHANNEL = 'alerts:triggered';
const RULES_HASH_KEY = 'rules';
const RULES_RELOAD_MS = 2000;
const CLAIM_MIN_IDLE_MS = 30000;
const READ_COUNT = 100;
const BLOCK_MS = 1000;

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const DATABASE_URL = process.env.DATABASE_URL || 'postgres://quantstream:quantstream@localhost:5432/quantstream';
const ENGINE_GROUP = process.env.ENGINE_GROUP || 'engine';
const ENGINE_CONSUMER = process.env.ENGINE_CONSUMER || 'engine-1';
const MAX_ALERT_ROWS = Number(process.env.MAX_ALERT_ROWS) || 100000;

// Converts Redis stream flat array ['symbol', 'AAPL', 'price', '189.42', ...] into a validated tick.
function parseStreamFields(fields) {
    if (!Array.isArray(fields) || fields.length === 0) return null;

    const raw = {};
    for (let i = 0; i < fields.length; i += 2) {
        raw[fields[i]] = fields[i + 1];
    }

    const symbol = typeof raw.symbol === 'string' ? raw.symbol.trim() : '';
    const price = Number(raw.price);
    const volume = Number(raw.volume);
    const ts = Number(raw.ts);

    if (!symbol || !Number.isFinite(price) || !Number.isFinite(volume) || !Number.isFinite(ts)) {
        return null;
    }

    return { symbol, price, volume, ts };
}

// Loads and validates all rules from a Redis HGETALL object; bad entries are skipped safely.
function parseRulesHash(hash) {
    const valid = [];
    if (!hash || typeof hash !== 'object') return valid;

    for (const [fieldId, rawJson] of Object.entries(hash)) {
        let parsed;
        try {
            parsed = JSON.parse(rawJson);
        } catch (err) {
            console.warn(`Skipping invalid JSON for rule "${fieldId}":`, err.message);
            continue;
        }

        const result = validateRule(parsed);
        if (!result.ok) {
            console.warn(`Skipping invalid rule "${fieldId}":`, result.errors.join('; '));
            continue;
        }

        valid.push(parsed);
    }

    return valid;
}

function createProcessor({ onAlert } = {}) {
    const symbolStates = new Map();
    const cooldowns = new Map(); // key: `${rule.id}:${symbol}` -> last fired ms
    let rules = [];

    function setRules(nextRules) {
        rules = nextRules;
    }

    async function processTick(tick, now = Date.now()) {
        let state = symbolStates.get(tick.symbol);
        if (!state) {
            state = createSymbolState();
            symbolStates.set(tick.symbol, state);
        }

        const fields = updateState(state, tick);
        const matches = [];

        for (const rule of rules) {
            if (!rule.symbols.includes(tick.symbol)) continue;
            if (!evaluate(rule.when, fields)) continue;

            const cooldownKey = `${rule.id}:${tick.symbol}`;
            const lastFired = cooldowns.get(cooldownKey);
            if (lastFired !== undefined && now - lastFired < rule.cooldown_ms) {
                continue;
            }

            cooldowns.set(cooldownKey, now);

            const alert = {
                rule_id: rule.id,
                rule_name: rule.name,
                symbol: tick.symbol,
                price: tick.price,
                volume: tick.volume,
                matched: fields,
                tick_ts: tick.ts,
            };

            matches.push(alert);
            if (onAlert) {
                await onAlert(alert);
            }
        }

        return matches;
    }

    return { setRules, processTick, getRuleCount: () => rules.length };
}

async function ensureConsumerGroup(redis, stream, group) {
    try {
        await redis.xgroup('CREATE', stream, group, '$', 'MKSTREAM');
        console.log(`Created consumer group "${group}" on stream "${stream}"`);
    } catch (err) {
        // BUSYGROUP means the group already exists, which is expected on restarts.
        if (!err.message || !err.message.includes('BUSYGROUP')) {
            throw err;
        }
    }
}

async function processEntries(redis, group, entries, processor, metrics) {
    for (const [id, fields] of entries) {
        // A trimmed entry may come back with null fields from XAUTOCLAIM; ack so it leaves PEL.
        if (!fields) {
            await redis.xack(STREAM_KEY, group, id);
            continue;
        }

        const tick = parseStreamFields(fields);
        if (!tick) {
            console.warn(`Skipping invalid stream tick ${id}:`, fields);
            await redis.xack(STREAM_KEY, group, id);
            continue;
        }

        await processor.processTick(tick);
        if (metrics) metrics.recordTick();
        // Acknowledge ONLY after state update, evaluation, and alert handling succeed.
        await redis.xack(STREAM_KEY, group, id);
    }
}

async function drainPending(redis, group, consumer, processor, metrics) {
    let total = 0;
    while (true) {
        const res = await redis.xreadgroup(
            'GROUP', group, consumer,
            'COUNT', READ_COUNT,
            'STREAMS', STREAM_KEY, '0'
        );
        if (!res || res.length === 0) break;
        const entries = res[0][1];
        if (!entries || entries.length === 0) break;

        await processEntries(redis, group, entries, processor, metrics);
        total += entries.length;
    }
    if (total > 0) {
        console.log(`Drained ${total} pending entr${total === 1 ? 'y' : 'ies'} for ${consumer}`);
    }
}

async function reclaimStale(redis, group, consumer, processor, metrics) {
    let cursor = '0-0';
    let total = 0;

    do {
        const res = await redis.xautoclaim(
            STREAM_KEY, group, consumer,
            CLAIM_MIN_IDLE_MS, cursor,
            'COUNT', READ_COUNT
        );
        if (!res) break;
        cursor = res[0];
        const entries = res[1] || [];
        if (entries.length > 0) {
            await processEntries(redis, group, entries, processor, metrics);
            total += entries.length;
        }
    } while (cursor !== '0-0');

    if (total > 0) {
        console.log(`Reclaimed ${total} stale entr${total === 1 ? 'y' : 'ies'} (idle > ${CLAIM_MIN_IDLE_MS}ms)`);
    }
}

async function runEngine() {
    const redis = new Redis(REDIS_URL);
    let lastRedisWarnAt = 0;
    let suppressedRedisWarns = 0;
    redis.on('error', (err) => {
        const now = Date.now();
        if (now - lastRedisWarnAt >= 5000) {
            const suffix = suppressedRedisWarns > 0 ? ` (+${suppressedRedisWarns} suppressed)` : '';
            console.warn(`Engine Redis error: ${err.message}${suffix}`);
            lastRedisWarnAt = now;
            suppressedRedisWarns = 0;
        } else {
            suppressedRedisWarns += 1;
        }
    });

    const pool = createPgPool(DATABASE_URL);
    const store = createAlertStore(pool, { maxAlertRows: MAX_ALERT_ROWS });
    const metrics = createMetrics();

    const processor = createProcessor({
        onAlert: async (alert) => {
            // Publish first for lowest alert latency; persist asynchronously in batches.
            await redis.publish(ALERTS_CHANNEL, JSON.stringify(alert));
            metrics.recordAlertLatency(Date.now() - alert.tick_ts);
            store.enqueue(alert);
            console.log(`ALERT [${alert.rule_id}] ${alert.symbol} @ ${alert.price} (vol ${alert.volume})`);
        },
    });

    const reloadRules = async () => {
        try {
            const hash = await redis.hgetall(RULES_HASH_KEY);
            const nextRules = parseRulesHash(hash);
            processor.setRules(nextRules);
        } catch (err) {
            console.warn('Failed to reload rules from Redis:', err.message);
        }
    };

    await ensureConsumerGroup(redis, STREAM_KEY, ENGINE_GROUP);
    await reloadRules();
    console.log(`Engine started (group=${ENGINE_GROUP}, consumer=${ENGINE_CONSUMER}, rules=${processor.getRuleCount()})`);

    metrics.start();
    const reloadTimer = setInterval(reloadRules, RULES_RELOAD_MS);
    let shuttingDown = false;

    const requestShutdown = (sig) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`${sig} received — finishing current batch before exiting...`);
    };

    process.on('SIGINT', () => requestShutdown('SIGINT'));
    process.on('SIGTERM', () => requestShutdown('SIGTERM'));

    await drainPending(redis, ENGINE_GROUP, ENGINE_CONSUMER, processor, metrics);
    await reclaimStale(redis, ENGINE_GROUP, ENGINE_CONSUMER, processor, metrics);

    while (!shuttingDown) {
        try {
            const res = await redis.xreadgroup(
                'GROUP', ENGINE_GROUP, ENGINE_CONSUMER,
                'COUNT', READ_COUNT,
                'BLOCK', BLOCK_MS,
                'STREAMS', STREAM_KEY, '>'
            );
            if (!res || res.length === 0) continue;

            const entries = res[0][1];
            if (entries && entries.length > 0) {
                await processEntries(redis, ENGINE_GROUP, entries, processor, metrics);
            }
        } catch (err) {
            console.warn('Error in XREADGROUP loop:', err.message);
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
    }

    metrics.stop();
    clearInterval(reloadTimer);
    await store.close();
    await Promise.race([
        redis.quit().catch(() => {}),
        new Promise((resolve) => setTimeout(() => { redis.disconnect(); resolve(); }, 1000)),
    ]);
    console.log('Engine shut down cleanly.');
}

if (require.main === module) {
    runEngine().catch((err) => {
        console.error('Fatal engine error:', err);
        process.exit(1);
    });
}

module.exports = {
    parseStreamFields,
    parseRulesHash,
    createProcessor,
    processEntries,
};
