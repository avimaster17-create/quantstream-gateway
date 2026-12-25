'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPoolConfig, createAlertStore } = require('../engine/store');

function makeAlert(i) {
    return {
        rule_id: 'tech-vol-spike',
        rule_name: 'Spike',
        symbol: 'AAPL',
        price: 189.5 + i,
        volume: 5000 + i,
        matched: { price: 189.5 + i, volume: 5000 + i, price_change_pct: -1, volume_change_pct: 400 },
        tick_ts: 1735000000000 + i,
    };
}

test('alert store batches inserts and does not block enqueue', async () => {
    const queries = [];
    const fakePool = {
        query: async (text, values) => {
            queries.push({ text, values });
        },
        end: async () => {},
    };

    const store = createAlertStore(fakePool, { batchSize: 3, flushIntervalMs: 60000 });
    store.enqueue(makeAlert(1));
    store.enqueue(makeAlert(2));
    assert.equal(queries.length, 0);
    assert.equal(store.size(), 2);

    // Reaching batchSize triggers a flush automatically without awaiting Postgres in enqueue.
    store.enqueue(makeAlert(3));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(queries.length, 1);
    assert.equal(queries[0].values.length, 18); // 3 rows * 6 columns
    assert.equal(store.size(), 0);
    await store.close();
});

test('alert store keeps failed batch for retry on Postgres outage', async () => {
    let attempts = 0;
    const fakePool = {
        query: async () => {
            attempts += 1;
            if (attempts === 1) throw new Error('connection refused');
        },
        end: async () => {},
    };

    const store = createAlertStore(fakePool, { batchSize: 10, flushIntervalMs: 60000 });
    store.enqueue(makeAlert(1));
    await store.flush();

    assert.equal(attempts, 1);
    assert.equal(store.size(), 1); // retained for retry

    await store.flush();
    assert.equal(attempts, 2);
    assert.equal(store.size(), 0);
    await store.close();
});

test('alert store rate-limits repeated Postgres error logs during outage', async () => {
    const warnings = [];
    const fakePool = {
        query: async () => {
            throw new Error('connection refused');
        },
        end: async () => {},
    };
    const store = createAlertStore(fakePool, {
        batchSize: 10,
        flushIntervalMs: 60000,
        logErrorIntervalMs: 5000,
        warn: (msg) => warnings.push(msg),
    });

    store.enqueue(makeAlert(1));
    await store.flush();
    await store.flush();
    await store.flush();
    await store.flush();

    assert.equal(warnings.length, 1);
    await store.close();
});

test('alert store runs periodic Postgres retention prune when configured', async () => {
    const queries = [];
    const fakePool = {
        query: async (text, values) => {
            queries.push({ text, values });
        },
        end: async () => {},
    };
    const store = createAlertStore(fakePool, {
        batchSize: 10,
        flushIntervalMs: 60000,
        maxAlertRows: 500,
        pruneEveryFlushes: 2,
    });

    store.enqueue(makeAlert(1));
    await store.flush();
    assert.equal(queries.length, 1);

    store.enqueue(makeAlert(2));
    await store.flush();
    assert.equal(queries.length, 3);
    assert.match(queries[2].text, /DELETE FROM alerts/);
    assert.deepEqual(queries[2].values, [500]);
    await store.close();
});

test('buildPoolConfig configures SSL modes and cold-start timeouts cleanly', () => {
    const local = buildPoolConfig('postgres://u:p@localhost:5432/db', {});
    assert.equal(local.ssl, false);
    assert.equal(local.max, 5);
    assert.equal(local.connectionTimeoutMillis, 10000);

    const hosted = buildPoolConfig('postgres://u:p@ep-cool.neon.tech/db?sslmode=require', {});
    assert.deepEqual(hosted.ssl, { rejectUnauthorized: false });

    const strict = buildPoolConfig('postgres://u:p@db.example.com/db', { PGSSLMODE: 'verify-full' });
    assert.deepEqual(strict.ssl, { rejectUnauthorized: true });
});
