'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    OPCODE_TEXT,
    OPCODE_PING,
    OPCODE_PONG,
    OPCODE_CLOSE,
    decodeFrame,
    encodeTextFrame,
    encodePong,
    encodeClose,
} = require('../frames');
const { makeAcceptKey } = require('../server');

// Builds a masked client frame for tests so we can verify unmasking and framing edge cases.
function makeMaskedClientFrame(opcode, payload, maskKey = Buffer.from([0x37, 0xfa, 0x21, 0x3d])) {
    const length = payload.length;
    let header;

    if (length < 126) {
        header = Buffer.allocUnsafe(2);
        header[1] = 0x80 | length;
    } else if (length < 65536) {
        header = Buffer.allocUnsafe(4);
        header[1] = 0x80 | 126;
        header.writeUInt16BE(length, 2);
    } else {
        header = Buffer.allocUnsafe(10);
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(length), 2);
    }

    header[0] = 0x80 | opcode;

    const maskedPayload = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) {
        maskedPayload[i] = payload[i] ^ maskKey[i % 4];
    }

    return Buffer.concat([header, maskKey, maskedPayload]);
}

test('RFC 6455 Sec-WebSocket-Accept example', () => {
    assert.equal(
        makeAcceptKey('dGhlIHNhbXBsZSBub25jZQ=='),
        's3pPLMBiTxaQ9kYGzzhZRbK+xOo='
    );
});

test('decodes masked "Hello" text frame (RFC 6455 section 5.7)', () => {
    const raw = Buffer.from([
        0x81, 0x85,
        0x37, 0xfa, 0x21, 0x3d,
        0x7f, 0x9f, 0x4d, 0x51, 0x58,
    ]);

    const frame = decodeFrame(raw);

    assert.ok(frame);
    assert.equal(frame.fin, true);
    assert.equal(frame.opcode, OPCODE_TEXT);
    assert.equal(frame.masked, true);
    assert.equal(frame.payload.toString('utf8'), 'Hello');
    assert.equal(frame.bytesConsumed, raw.length);
});

test('decodes and encodes payloads of 126+ bytes', () => {
    const message = 'A'.repeat(300);
    const payload = Buffer.from(message, 'utf8');

    const maskedFrame = makeMaskedClientFrame(OPCODE_TEXT, payload);
    const decoded = decodeFrame(maskedFrame);

    assert.ok(decoded);
    assert.equal(decoded.payload.length, 300);
    assert.equal(decoded.payload.toString('utf8'), message);
    assert.equal(decoded.bytesConsumed, maskedFrame.length);

    const serverFrame = encodeTextFrame(message);
    assert.equal(serverFrame[1], 126);
    assert.equal(serverFrame.readUInt16BE(2), 300);
    const serverDecoded = decodeFrame(serverFrame);
    assert.equal(serverDecoded.masked, false);
    assert.equal(serverDecoded.payload.toString('utf8'), message);
});

test('decodes a frame split across two chunks', () => {
    const raw = makeMaskedClientFrame(OPCODE_TEXT, Buffer.from('Hello', 'utf8'));
    const part1 = raw.subarray(0, 4);
    const part2 = raw.subarray(4);

    assert.equal(decodeFrame(part1), null);

    const combined = Buffer.concat([part1, part2]);
    const frame = decodeFrame(combined);

    assert.ok(frame);
    assert.equal(frame.payload.toString('utf8'), 'Hello');
    assert.equal(frame.bytesConsumed, raw.length);
});

test('decodes two joined frames using bytesConsumed', () => {
    const first = makeMaskedClientFrame(OPCODE_TEXT, Buffer.from('one'));
    const second = makeMaskedClientFrame(OPCODE_PING, Buffer.from('hi'));
    const joined = Buffer.concat([first, second]);

    const f1 = decodeFrame(joined);
    assert.equal(f1.opcode, OPCODE_TEXT);
    assert.equal(f1.payload.toString('utf8'), 'one');

    const f2 = decodeFrame(joined.subarray(f1.bytesConsumed));
    assert.equal(f2.opcode, OPCODE_PING);
    assert.equal(f2.payload.toString('utf8'), 'hi');
    assert.equal(f1.bytesConsumed + f2.bytesConsumed, joined.length);
});

test('encodes pong and close control frames', () => {
    const pong = decodeFrame(encodePong(Buffer.from('ping-data')));
    assert.equal(pong.opcode, OPCODE_PONG);
    assert.equal(pong.masked, false);
    assert.equal(pong.payload.toString('utf8'), 'ping-data');

    const close = decodeFrame(encodeClose(1002, 'Unmasked frame'));
    assert.equal(close.opcode, OPCODE_CLOSE);
    assert.equal(close.payload.readUInt16BE(0), 1002);
    assert.equal(close.payload.subarray(2).toString('utf8'), 'Unmasked frame');
});
