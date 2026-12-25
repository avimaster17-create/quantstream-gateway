'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { decodeFrame, encodeTextFrame } = require('../frames');
const { broadcast, createTickServer, getCorsHeaders, server } = require('../server');
const { createMetrics } = require('../engine/metrics');

test('broadcast drops slow client exceeding backpressure limit without stalling healthy peers', () => {
    let destroyed = false;
    const received = [];
    const slowSocket = {
        destroyed: false,
        writable: true,
        writableLength: 2 * 1024 * 1024, // exceeds 1 MiB cap
        write: () => {
            throw new Error('should drop before writing to backed-up client');
        },
        destroy: () => {
            destroyed = true;
        },
    };
    const healthySocket = {
        destroyed: false,
        writable: true,
        writableLength: 0,
        write: (frame) => {
            received.push(frame);
            return true;
        },
    };

    const metrics = { framesSent: 0, bytesSent: 0, droppedClients: 0 };
    const sockets = new Set([slowSocket, healthySocket]);
    broadcast('{"alert":true}', sockets, { maxWriteBufferBytes: 1024 * 1024, metrics });

    assert.equal(destroyed, true);
    assert.equal(sockets.size, 1);
    assert.equal(sockets.has(healthySocket), true);
    assert.equal(metrics.droppedClients, 1);
    assert.equal(metrics.framesSent, 1);
    assert.ok(metrics.bytesSent > 0);
    assert.equal(decodeFrame(received[0]).payload.toString('utf8'), '{"alert":true}');
});

test('decodeFrame rejects payloads exceeding maxPayloadBytes', () => {
    const oversized = encodeTextFrame('x'.repeat(200));
    assert.throws(() => decodeFrame(oversized, 100), RangeError);
    assert.equal(decodeFrame(oversized, 200).payload.length, 200);
});

test('getCorsHeaders allows only explicit allow-listed origins and never "*"', () => {
    const allowList = new Set(['https://dashboard.example.com']);
    const allowed = getCorsHeaders({ origin: 'https://dashboard.example.com' }, allowList);
    assert.ok(allowed.includes('Access-Control-Allow-Origin: https://dashboard.example.com'));
    assert.deepEqual(getCorsHeaders({ origin: 'https://evil.example.com' }, allowList), []);
    assert.deepEqual(getCorsHeaders({ origin: '*' }, allowList), []);
});

test('tick server tracks valid/invalid counts and drops oversized unterminated lines', async () => {
    const metrics = { tickLinesReceived: 0, tickLinesInvalid: 0 };
    const fakeRedis = { xadd: async () => '1-0' };
    const tickServer = createTickServer(fakeRedis, metrics);
    let destroyed = false;
    const fakeSocket = new EventEmitter();
    fakeSocket.destroyed = false;
    fakeSocket.destroy = () => {
        destroyed = true;
        fakeSocket.destroyed = true;
    };
    tickServer.emit('connection', fakeSocket);

    fakeSocket.emit('data', Buffer.from('bad-json\n{"symbol":"AAPL","price":190,"volume":10,"ts":1}\n'));
    fakeSocket.emit('data', Buffer.from('x'.repeat(9000)));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(metrics.tickLinesReceived, 2);
    assert.equal(metrics.tickLinesInvalid, 2); // bad-json + oversized unterminated line
    assert.equal(destroyed, true);
});

test('GET /metrics returns JSON counters and OPTIONS preflight returns 204', () => {
    const responses = [];
    const fakeSocket = new EventEmitter();
    fakeSocket.destroyed = false;
    fakeSocket.writable = true;
    fakeSocket.setTimeout = () => {};
    fakeSocket.write = (data) => { responses.push(String(data)); return true; };
    fakeSocket.end = (data) => { if (data) responses.push(String(data)); };

    server.emit('connection', fakeSocket);
    fakeSocket.emit('data', Buffer.from('GET /metrics HTTP/1.1\r\nHost: localhost\r\n\r\n'));
    const full = responses.join('');
    assert.match(full, /^HTTP\/1\.1 200 OK/);
    const body = JSON.parse(full.split('\r\n\r\n')[1]);
    assert.ok('activeClients' in body);
    assert.ok('droppedClients' in body);
    assert.ok('tickLinesReceived' in body);

    const optResponses = [];
    const optSocket = new EventEmitter();
    optSocket.destroyed = false;
    optSocket.writable = true;
    optSocket.setTimeout = () => {};
    optSocket.write = (data) => { optResponses.push(String(data)); return true; };
    optSocket.end = (data) => { if (data) optResponses.push(String(data)); };
    server.emit('connection', optSocket);
    optSocket.emit('data', Buffer.from('OPTIONS /stats HTTP/1.1\r\nHost: localhost\r\n\r\n'));
    assert.match(optResponses.join(''), /^HTTP\/1\.1 204 No Content/);
});

test('engine metrics snapshot matches structured observability fields', () => {
    const m = createMetrics();
    m.recordTick();
    m.recordAlertLatency(5);
    const snap = m.snapshot();
    assert.equal(snap.totalTicks, 1);
    assert.equal(snap.alerts, 1);
    assert.equal(snap.p50Ms, 5);
    assert.equal(snap.p95Ms, 5);
});
