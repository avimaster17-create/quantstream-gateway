'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { sendEvalReport, checkDemoRateLimit, handleDemoCompile, server } = require('../server');

function makeFakeSocket() {
    const chunks = [];
    const sock = new EventEmitter();
    sock.destroyed = false;
    sock.writable = true;
    sock.setTimeout = () => {};
    sock.write = (data) => { chunks.push(String(data)); return true; };
    sock.end = (data) => {
        if (data) chunks.push(String(data));
        sock.destroyed = true;
        sock.emit('finish');
    };
    return { sock, raw: () => chunks.join('') };
}

test('GET /eval-report rejects path traversal requests with 404', () => {
    const { sock, raw } = makeFakeSocket();
    server.emit('connection', sock);
    sock.emit('data', Buffer.from('GET /eval-report/../package.json HTTP/1.1\r\nHost: localhost\r\n\r\n'));
    assert.match(raw(), /^HTTP\/1\.1 404 Not Found/);
});

test('sendEvalReport returns 404 when missing, 413 when oversized, and 200 when valid', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-eval-'));
    try {
        const missing = makeFakeSocket();
        sendEvalReport(missing.sock, [], path.join(tmpDir, 'nope.json'));
        await new Promise((r) => missing.sock.once('finish', r));
        assert.match(missing.raw(), /^HTTP\/1\.1 404 Not Found/);

        const bigPath = path.join(tmpDir, 'big.json');
        fs.writeFileSync(bigPath, 'x'.repeat(210 * 1024));
        const big = makeFakeSocket();
        sendEvalReport(big.sock, [], bigPath);
        await new Promise((r) => big.sock.once('finish', r));
        assert.match(big.raw(), /^HTTP\/1\.1 413 Payload Too Large/);

        const okPath = path.join(tmpDir, 'ok.json');
        fs.writeFileSync(okPath, JSON.stringify({ mode_label: 'PIPELINE TEST, NOT MODEL QUALITY' }));
        const ok = makeFakeSocket();
        sendEvalReport(ok.sock, [], okPath);
        await new Promise((r) => ok.sock.once('finish', r));
        assert.match(ok.raw(), /^HTTP\/1\.1 200 OK/);
        assert.equal(JSON.parse(ok.raw().split('\r\n\r\n')[1]).mode_label, 'PIPELINE TEST, NOT MODEL QUALITY');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('POST /demo/compile enforces length cap, rate limit, JSON check, and compile-only forwarding', async () => {
    // 1. Always forwards strictly to /rules/compile (never /rules)
    let calledUrl = '';
    const fakeFetch = async (url) => {
        calledUrl = url;
        return {
            status: 200,
            text: async () => JSON.stringify({ rule: { id: 'x' }, valid: true, attempts: 1, latency_ms: 0.5 }),
        };
    };
    const ok = makeFakeSocket();
    await handleDemoCompile(ok.sock, JSON.stringify({ text: 'Alert when AAPL rises above 200' }), '10.0.0.1', [], {
        fetchFn: fakeFetch,
        brainUrl: 'http://brain:8000',
        checkRateLimit: () => true,
    });
    assert.equal(calledUrl, 'http://brain:8000/rules/compile');
    assert.match(ok.raw(), /^HTTP\/1\.1 200 OK/);
    assert.equal(JSON.parse(ok.raw().split('\r\n\r\n')[1]).demoMode, true);

    // 2. Oversized input rejected with 422
    const bigText = makeFakeSocket();
    await handleDemoCompile(bigText.sock, JSON.stringify({ text: 'a'.repeat(501) }), '10.0.0.2', [], {
        fetchFn: fakeFetch,
        checkRateLimit: () => true,
    });
    assert.match(bigText.raw(), /^HTTP\/1\.1 422 Unprocessable Entity/);

    // 3. Invalid JSON rejected with 400
    const badJson = makeFakeSocket();
    await handleDemoCompile(badJson.sock, '{bad', '10.0.0.3', [], {
        fetchFn: fakeFetch,
        checkRateLimit: () => true,
    });
    assert.match(badJson.raw(), /^HTTP\/1\.1 400 Bad Request/);

    // 4. Per-IP rate limit blocks request #3 when limit is 2
    const buckets = new Map();
    assert.equal(checkDemoRateLimit('1.2.3.4', buckets, 2, 60000, 1000), true);
    assert.equal(checkDemoRateLimit('1.2.3.4', buckets, 2, 60000, 1001), true);
    assert.equal(checkDemoRateLimit('1.2.3.4', buckets, 2, 60000, 1002), false);

    const limited = makeFakeSocket();
    await handleDemoCompile(limited.sock, JSON.stringify({ text: 'hi' }), '1.2.3.4', [], {
        fetchFn: fakeFetch,
        checkRateLimit: (ip) => checkDemoRateLimit(ip, buckets, 2, 60000, 1003),
    });
    assert.match(limited.raw(), /^HTTP\/1\.1 429 Too Many Requests/);
});
