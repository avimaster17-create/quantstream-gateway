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
test('GET /metrics returns started_at and non-negative integer uptime_seconds', () => {
    const responses = [];
    const fakeSocket = new EventEmitter();
    fakeSocket.destroyed = false;
    fakeSocket.writable = true;
    fakeSocket.setTimeout = () => {};
    fakeSocket.write = (data) => { responses.push(String(data)); return true; };
    fakeSocket.end = (data) => { if (data) responses.push(String(data)); };

    server.emit('connection', fakeSocket);
    fakeSocket.emit('data', Buffer.from('GET /metrics HTTP/1.1\r\nHost: localhost\r\n\r\n'));

    const rawResponse = responses.join('');
    const [headers, body] = rawResponse.split('\r\n\r\n');
    assert.match(headers, /^HTTP\/1\.1 200\b/);
    assert.ok(body, 'expected response body');

    const data = JSON.parse(body);

    assert.equal(typeof data.started_at, 'string');
    assert.equal(typeof data.uptime_seconds, 'number');
    assert.ok(!Number.isNaN(Date.parse(data.started_at)), 'started_at must be a valid date');
    assert.ok(data.started_at.endsWith('Z'), 'started_at should be UTC ISO-8601');
    assert.ok(Number.isInteger(data.uptime_seconds), 'uptime_seconds must be an integer');
    assert.ok(data.uptime_seconds >= 0, 'uptime_seconds must be non-negative');
});

function upgradeFakeWsSocket() {
    const written = [];
    let ended = false;
    const sock = new EventEmitter();
    sock.destroyed = false;
    sock.writable = true;
    sock.setTimeout = () => {};
    sock.destroy = () => { sock.destroyed = true; };
    sock.write = (data) => { written.push(data); return true; };
    sock.end = (data) => {
        if (data) written.push(data);
        ended = true;
        sock.destroyed = true;
    };
    server.emit('connection', sock);
    sock.emit('data', Buffer.from(
        'GET /stream HTTP/1.1\r\n' +
        'Host: localhost\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
        'Sec-WebSocket-Version: 13\r\n\r\n'
    ));
    return { sock, written, isEnded: () => ended };
}

test('rejects fragmented frames and invalid opcodes with close frame', () => {
    // Fragmented text frame (FIN=0, opcode=0x1, MASK=1, len=2, key=0, payload='hi')
    const frag = Buffer.from([0x01, 0x82, 0x00, 0x00, 0x00, 0x00, 0x68, 0x69]);
    const c1 = upgradeFakeWsSocket();
    c1.sock.emit('data', frag);
    assert.equal(c1.isEnded(), true);
    const close1 = decodeFrame(c1.written[c1.written.length - 1]);
    assert.equal(close1.opcode, 0x8);
    assert.equal(close1.payload.readUInt16BE(0), 1003);

    // Invalid/reserved opcode (FIN=1, opcode=0x5, MASK=1, len=0)
    const badOp = Buffer.from([0x85, 0x80, 0x00, 0x00, 0x00, 0x00]);
    const c2 = upgradeFakeWsSocket();
    c2.sock.emit('data', badOp);
    assert.equal(c2.isEnded(), true);
    const close2 = decodeFrame(c2.written[c2.written.length - 1]);
    assert.equal(close2.opcode, 0x8);
    assert.equal(close2.payload.readUInt16BE(0), 1002);
});

test('rejects masked frame with non-zero RSV bit using close code 1002', () => {
    // Masked frame with RSV3 bit set (0x91 = FIN=1, RSV3=1, opcode=0x1), empty payload.
    const rsvFrame = Buffer.from([0x91, 0x80, 0x00, 0x00, 0x00, 0x00]);
    const client = upgradeFakeWsSocket();
    client.sock.emit('data', rsvFrame);
    assert.equal(client.isEnded(), true);
    const closeFrame = decodeFrame(client.written[client.written.length - 1]);
    assert.equal(closeFrame.opcode, 0x8);
    assert.equal(closeFrame.payload.readUInt16BE(0), 1002);
});
