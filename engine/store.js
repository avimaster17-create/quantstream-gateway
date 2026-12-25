'use strict';

const { Pool } = require('pg');

const FLUSH_INTERVAL_MS = 100;
const BATCH_SIZE = 100;
const MAX_QUEUE_SIZE = 10000;
const DEFAULT_MAX_ALERT_ROWS = 100000;
const DEFAULT_PRUNE_EVERY_FLUSHES = 100;

function buildInsertQuery(batch) {
    const values = [];
    const placeholders = batch.map((alert, i) => {
        const base = i * 6;
        values.push(
            alert.rule_id,
            alert.symbol,
            alert.price,
            Math.round(alert.volume),
            JSON.stringify(alert.matched),
            new Date(alert.tick_ts)
        );
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::jsonb, $${base + 6})`;
    });

    const text = `
        INSERT INTO alerts (rule_id, symbol, price, volume, matched, tick_ts)
        VALUES ${placeholders.join(', ')}
    `;
    return { text, values };
}

// Buffers alerts in memory and writes batches to Postgres off the hot evaluation loop.
function createAlertStore(pool, options = {}) {
    const flushIntervalMs = options.flushIntervalMs || FLUSH_INTERVAL_MS;
    const batchSize = options.batchSize || BATCH_SIZE;
    const maxQueueSize = options.maxQueueSize || MAX_QUEUE_SIZE;
    const maxAlertRows = options.maxAlertRows ?? DEFAULT_MAX_ALERT_ROWS;
    const pruneEveryFlushes = options.pruneEveryFlushes || DEFAULT_PRUNE_EVERY_FLUSHES;
    const logErrorIntervalMs = options.logErrorIntervalMs || 5000;
    const warn = options.warn || console.warn;

    let queue = [];
    let flushing = false;
    let closed = false;
    let flushCount = 0;
    let lastErrorLogAt = 0;
    let suppressedErrors = 0;

    async function flush() {
        if (flushing || queue.length === 0) return;
        flushing = true;

        const batch = queue.splice(0, batchSize);
        const query = buildInsertQuery(batch);

        try {
            await pool.query(query.text, query.values);
            flushCount += 1;
            // Cap table growth periodically so disk usage stays bounded on long runs.
            // Keep prune failure isolated so an already-committed insert batch is never re-inserted.
            if (maxAlertRows > 0 && flushCount % pruneEveryFlushes === 0) {
                try {
                    await pool.query(
                        'DELETE FROM alerts WHERE id < (SELECT COALESCE(MAX(id), 0) - $1 FROM alerts)',
                        [maxAlertRows]
                    );
                } catch (pruneErr) {
                    warn(`Postgres alert retention prune failed: ${pruneErr.message}`);
                }
            }
        } catch (err) {
            const now = Date.now();
            if (now - lastErrorLogAt >= logErrorIntervalMs) {
                const suffix = suppressedErrors > 0 ? ` (+${suppressedErrors} suppressed)` : '';
                warn(`Postgres alert batch insert failed (${batch.length} rows); will retry: ${err.message}${suffix}`);
                lastErrorLogAt = now;
                suppressedErrors = 0;
            } else {
                suppressedErrors += 1;
            }
            // Put the failed batch back at the front so alerts are retried on the next flush.
            queue = batch.concat(queue);
            if (queue.length > maxQueueSize) {
                const dropped = queue.length - maxQueueSize;
                queue.splice(0, dropped);
                warn(`Alert retry queue exceeded ${maxQueueSize}; dropped ${dropped} oldest rows`);
            }
        } finally {
            flushing = false;
        }
    }

    function enqueue(alert) {
        if (closed) return;
        queue.push(alert);
        if (queue.length >= batchSize) {
            // Fire-and-forget so the hot tick loop never waits on Postgres I/O.
            void flush();
        }
    }

    const timer = setInterval(() => {
        void flush();
    }, flushIntervalMs);
    timer.unref();

    async function close() {
        closed = true;
        clearInterval(timer);
        if (queue.length > 0 && !flushing) {
            await flush();
        }
        if (typeof pool.end === 'function') {
            await pool.end();
        }
    }

    return {
        enqueue,
        flush,
        close,
        size: () => queue.length,
    };
}

function buildPoolConfig(connectionString, env = process.env) {
    const sslMode = (env.PGSSLMODE || '').trim().toLowerCase();
    const urlRequestsSsl = typeof connectionString === 'string' && /sslmode=(require|verify-full|verify-ca)/i.test(connectionString);

    let ssl = false;
    if (sslMode === 'disable') {
        ssl = false;
    } else if (sslMode === 'require') {
        ssl = { rejectUnauthorized: false };
    } else if (sslMode === 'verify-full' || sslMode === 'verify-ca') {
        ssl = { rejectUnauthorized: true };
    } else if (urlRequestsSsl) {
        ssl = { rejectUnauthorized: /sslmode=verify-(full|ca)/i.test(connectionString) };
    }

    return {
        connectionString,
        ssl,
        max: Number(env.PG_POOL_MAX) || 5,
        // Generous connect timeout tolerates scale-to-zero cold starts on hosted Postgres (e.g. Neon).
        connectionTimeoutMillis: Number(env.PG_CONNECT_TIMEOUT_MS) || 10000,
        idleTimeoutMillis: Number(env.PG_IDLE_TIMEOUT_MS) || 30000,
        statement_timeout: Number(env.PG_STATEMENT_TIMEOUT_MS) || 5000,
    };
}

function createPgPool(connectionString, env = process.env) {
    const pool = new Pool(buildPoolConfig(connectionString, env));
    pool.on('error', (err) => {
        console.warn('Postgres pool error:', err.message);
    });
    return pool;
}

module.exports = {
    FLUSH_INTERVAL_MS,
    BATCH_SIZE,
    buildInsertQuery,
    buildPoolConfig,
    createAlertStore,
    createPgPool,
};
