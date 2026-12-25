'use strict';

const OPCODE_TEXT = 0x1;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

// Decodes one RFC 6455 frame from the start of buffer.
// Returns null when the buffer does not yet hold the complete frame.
function decodeFrame(buffer, maxPayloadBytes = Infinity) {
    if (buffer.length < 2) return null;

    const firstByte = buffer[0];
    const secondByte = buffer[1];

    const fin = (firstByte & 0x80) !== 0;
    const opcode = firstByte & 0x0f;
    const masked = (secondByte & 0x80) !== 0;
    let payloadLength = secondByte & 0x7f;

    let offset = 2;

    if (payloadLength === 126) {
        if (buffer.length < offset + 2) return null;
        payloadLength = buffer.readUInt16BE(offset);
        offset += 2;
    } else if (payloadLength === 127) {
        if (buffer.length < offset + 8) return null;
        const bigLength = buffer.readBigUInt64BE(offset);
        // JS numbers lose integer precision past 2^53 - 1, and Buffers cannot hold that much anyway.
        if (bigLength > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new RangeError('WebSocket frame payload exceeds safe integer size');
        }
        payloadLength = Number(bigLength);
        offset += 8;
    }

    if (payloadLength > maxPayloadBytes) {
        throw new RangeError(`WebSocket frame payload ${payloadLength} exceeds limit ${maxPayloadBytes}`);
    }

    let maskKey = null;
    if (masked) {
        if (buffer.length < offset + 4) return null;
        maskKey = buffer.subarray(offset, offset + 4);
        offset += 4;
    }

    const frameEnd = offset + payloadLength;
    if (buffer.length < frameEnd) return null;

    // Copy before XORing so we never mutate the caller's incoming buffer.
    const payload = Buffer.allocUnsafe(payloadLength);
    buffer.copy(payload, 0, offset, frameEnd);

    if (masked) {
        for (let i = 0; i < payload.length; i++) {
            payload[i] ^= maskKey[i % 4];
        }
    }

    return { fin, opcode, masked, payload, bytesConsumed: frameEnd };
}

function encodeFrame(opcode, payload) {
    const length = payload.length;
    let header;

    if (length < 126) {
        header = Buffer.allocUnsafe(2);
        header[1] = length;
    } else if (length < 65536) {
        header = Buffer.allocUnsafe(4);
        header[1] = 126;
        header.writeUInt16BE(length, 2);
    } else {
        header = Buffer.allocUnsafe(10);
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(length), 2);
    }

    // Set FIN=1 (no fragmentation) and leave MASK=0 because servers must not mask frames.
    header[0] = 0x80 | opcode;
    return Buffer.concat([header, payload]);
}

function encodeTextFrame(text) {
    return encodeFrame(OPCODE_TEXT, Buffer.from(text, 'utf8'));
}

function encodePing(payload = Buffer.alloc(0)) {
    return encodeFrame(OPCODE_PING, payload);
}

function encodePong(payload = Buffer.alloc(0)) {
    return encodeFrame(OPCODE_PONG, payload);
}

function encodeClose(code, reason = '') {
    if (code === undefined) {
        return encodeFrame(OPCODE_CLOSE, Buffer.alloc(0));
    }
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    return encodeFrame(OPCODE_CLOSE, payload);
}

module.exports = {
    OPCODE_TEXT,
    OPCODE_CLOSE,
    OPCODE_PING,
    OPCODE_PONG,
    decodeFrame,
    encodeTextFrame,
    encodePing,
    encodePong,
    encodeClose,
};
