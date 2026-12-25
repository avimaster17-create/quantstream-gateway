'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { sendEvalReport, server } = require('../server');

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
