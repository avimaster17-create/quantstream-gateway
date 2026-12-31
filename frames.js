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

    // RFC 6455 §5.2: RSV1-RSV3 must be 0 when no extensions are negotiated.
    if ((firstByte & 0x70) !== 0) {
        throw new Error('Reserved WebSocket bits must be 0');
    }

    const fin = (firstByte & 0x80) !== 0;
    const opcode = firstByte & 0x0f;
    const masked = (secondByte & 0x80) !== 0;
    let payloadLength = secondByte & 0x7f;

    // RFC 6455 §5.2: reject reserved non-control (0x3-0x7) and control (0xB-0xF) opcodes.
    if ((opcode >= 0x3 && opcode <= 0x7) || opcode >= 0xb) {
        throw new Error(`Reserved WebSocket opcode: 0x${opcode.toString(16)}`);
    }

    // RFC 6455 §5.5: control frames must not be fragmented and must have payload <= 125 bytes.
    // Checked before extended-length branches so even a truncated 2-byte header fails immediately.
    if ((opcode & 0x8) !== 0) {
        if (!fin) {
            throw new Error('Control frame must not be fragmented');
        }
        if (payloadLength >= 126) {
            throw new Error('Control frame payload length must not exceed 125 bytes');
        }
    }

    const lengthCode = payloadLength;
    let offset = 2;

    if (lengthCode === 126) {
        if (buffer.length < offset + 2) return null;
        payloadLength = buffer.readUInt16BE(offset);
        // RFC 6455 §5.2: lengths < 126 must use the 7-bit encoding.
        if (payloadLength < 126) {
            throw new Error('Non-minimal 16-bit WebSocket payload length encoding');
        }
        offset += 2;
    } else if (lengthCode === 127) {
        if (buffer.length < offset + 8) return null;
        const bigLength = buffer.readBigUInt64BE(offset);
        // JS numbers lose integer precision past 2^53 - 1, and Buffers cannot hold that much anyway.
        if (bigLength > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new RangeError('WebSocket frame payload exceeds safe integer size');
        }
        payloadLength = Number(bigLength);
        // RFC 6455 §5.2: lengths < 65536 must use the 7-bit or 16-bit encoding.
        if (payloadLength < 65536) {
            throw new Error('Non-minimal 64-bit WebSocket payload length encoding');
        }
        offset += 8;
    }

    // RFC 6455 §5.5.1: a CLOSE payload carries either 0 bytes or a 2-byte status code (+ optional reason).
    if (opcode === OPCODE_CLOSE && payloadLength === 1) {
        throw new Error('CLOSE frame payload must not be 1 byte');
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
