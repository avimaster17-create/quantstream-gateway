const net = require('net');
const crypto = require('crypto');
const {
    OPCODE_TEXT,
    OPCODE_CLOSE,
    OPCODE_PING,
    decodeFrame,
    encodeTextFrame,
    encodePong,
    encodeClose,
} = require('./frames');

const GATEWAY_PORT = Number(process.env.GATEWAY_PORT) || 8080;

// Fixed value from RFC 6455 section 1.3 (same for every WebSocket server)
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// Turns raw HTTP text into { method, path, headers }
function parseRequest(text) {
    const lines = text.split('\r\n');
    const [method, path] = lines[0].split(' ');   // "GET /stream HTTP/1.1"
    const headers = {};

    for (const line of lines.slice(1)) {
        if (line === '') break;                    // blank line = end of headers
        const i = line.indexOf(': ');              // FIRST ": " only
        if (i === -1) continue;
        const name = line.slice(0, i).toLowerCase();
        const value = line.slice(i + 2);
        headers[name] = value;
    }
    return { method, path, headers };
}

// key + GUID -> SHA-1 -> base64
function makeAcceptKey(clientKey) {
    return crypto
        .createHash('sha1')
        .update(clientKey + WS_GUID)
        .digest('base64');
}

const server = net.createServer((socket) => {
    console.log('Client connected!');
    let upgraded = false;   // false = still speaking HTTP, true = now speaking WebSocket
    let frameBuffer = Buffer.alloc(0);

    socket.on('data', (data) => {
        if (upgraded) {
            frameBuffer = Buffer.concat([frameBuffer, data]);

            while (frameBuffer.length > 0) {
                let frame;
                try {
                    frame = decodeFrame(frameBuffer);
                } catch (err) {
                    socket.write(encodeClose(1002, 'Invalid frame'));
                    socket.end();
                    return;
                }

                // Wait for more TCP chunks when the frame is incomplete.
                if (!frame) break;

                // Drop the reference to the slab once drained so idle sockets do not pin memory.
                frameBuffer = frame.bytesConsumed === frameBuffer.length
                    ? Buffer.alloc(0)
                    : frameBuffer.subarray(frame.bytesConsumed);

                // RFC 6455 section 5.1 forbids unmasked client-to-server frames.
                if (!frame.masked) {
                    socket.write(encodeClose(1002, 'Unmasked frame'));
                    socket.end();
                    return;
                }

                if (frame.opcode === OPCODE_TEXT) {
                    socket.write(encodeTextFrame(frame.payload.toString('utf8')));
                } else if (frame.opcode === OPCODE_PING) {
                    socket.write(encodePong(frame.payload));
                } else if (frame.opcode === OPCODE_CLOSE) {
                    const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : undefined;
                    socket.write(encodeClose(code));
                    socket.end();
                    return;
                }
            }
            return;
        }

        const requestString = data.toString();
        console.log('--- RAW INCOMING REQUEST ---');
        console.log(requestString);

        const { method, path, headers } = parseRequest(requestString);

        if (method === 'GET' && path === '/health') {
            socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nStatus: Healthy');
            socket.end();

        } else if (method === 'GET' && path === '/stream') {
            const key = headers['sec-websocket-key'];
            const wantsUpgrade = (headers['upgrade'] || '').toLowerCase() === 'websocket';

            if (!wantsUpgrade || !key) {
                socket.write('HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\n\r\nExpected a WebSocket upgrade request');
                socket.end();
                return;
            }

            const response = [
                'HTTP/1.1 101 Switching Protocols',
                'Upgrade: websocket',
                'Connection: Upgrade',
                'Sec-WebSocket-Accept: ' + makeAcceptKey(key),
            ].join('\r\n') + '\r\n\r\n';

            socket.write(response);
            upgraded = true;                  // from now on, 'data' means frames
            console.log('WebSocket handshake complete');
            // NOTE: no socket.end() here, the connection stays open

        } else {
            socket.write('HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\n\r\nRoute doesn\'t exist!');
            socket.end();
        }
    });

    socket.on('error', (err) => {
        console.log('Socket error:', err.code);   // prevents a crash on connection reset
    });

    socket.on('end', () => {
        console.log('Client disconnected.');
    });
});

if (require.main === module) {
    server.listen(GATEWAY_PORT, () => {
        console.log(`QuantStream TCP Gateway listening on port ${GATEWAY_PORT}...`);
    });
}

module.exports = { parseRequest, makeAcceptKey };