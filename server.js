const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Redis = require('ioredis');
const {
    OPCODE_TEXT,
    OPCODE_CLOSE,
    OPCODE_PING,
    decodeFrame,
    encodeTextFrame,
    encodePong,
    encodeClose,
} = require('./frames');

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const GATEWAY_PORT = Number(process.env.GATEWAY_PORT) || 8080;
const TICK_PORT = Number(process.env.TICK_PORT) || 8081;
const DASHBOARD_PATH = path.join(__dirname, 'dashboard.html');

const clients = new Set();
let commandRedis = null;

function sendHttp(socket, statusLine, contentType, body) {
    if (socket.destroyed || !socket.writable) return;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    const headers = [
        `HTTP/1.1 ${statusLine}`,
        `Content-Type: ${contentType}`,
        `Content-Length: ${buf.length}`,
        'Connection: close',
    ].join('\r\n');
    socket.write(headers + '\r\n\r\n');
    socket.end(buf);
}

function sendJson(socket, statusCode, payload) {
    const statusText = statusCode === 200 ? 'OK' : 'Service Unavailable';
    sendHttp(socket, `${statusCode} ${statusText}`, 'application/json; charset=utf-8', JSON.stringify(payload));
}

async function handleStats(socket, redis) {
    // Skip offline-queued commands when Redis is down so /stats responds immediately.
    if (!redis || redis.status !== 'ready') {
        sendJson(socket, 200, { activeClients: clients.size, streamLength: 0, latestTicks: [], redisError: true });
        return;
    }

    try {
        const [streamLength, rawEntries] = await Promise.all([
            redis.xlen('market:ticks'),
            redis.xrevrange('market:ticks', '+', '-', 'COUNT', 5),
        ]);
        const latestTicks = rawEntries.map(([id, fields]) => {
            const entry = { id };
            for (let i = 0; i < fields.length; i += 2) {
                entry[fields[i]] = fields[i + 1];
            }
            return {
                id: entry.id,
                symbol: entry.symbol,
                price: Number(entry.price),
                volume: Number(entry.volume),
                ts: Number(entry.ts),
            };
        });
        sendJson(socket, 200, { activeClients: clients.size, streamLength, latestTicks });
    } catch (err) {
        sendJson(socket, 200, { activeClients: clients.size, streamLength: 0, latestTicks: [], redisError: true });
    }
}

async function handleTriggerTestAlert(socket, redis) {
    if (!redis || redis.status !== 'ready') {
        sendJson(socket, 503, { published: false, redisError: true });
        return;
    }

    const alert = {
        symbol: 'NVDA',
        price: 142.50,
        type: 'VOLUME_SPIKE',
        message: 'Test alert from dashboard',
        ts: Date.now(),
    };

    try {
        await redis.publish('alerts:triggered', JSON.stringify(alert));
        sendJson(socket, 200, { published: true });
    } catch (err) {
        sendJson(socket, 503, { published: false, redisError: true });
    }
}

function broadcast(message, sockets = clients) {
    // Encode the WebSocket frame once per alert instead of once per connected client.
    const frame = encodeTextFrame(message);
    for (const socket of sockets) {
        if (socket.destroyed || !socket.writable) {
            sockets.delete(socket);
            continue;
        }
        try {
            socket.write(frame);
        } catch (err) {
            console.log('Broadcast write failed:', err.code || err.message);
            sockets.delete(socket);
        }
    }
    console.log(`Broadcast alert to ${sockets.size} client(s)`);
}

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
        const { method, path: rawPath, headers } = parseRequest(requestString);
        const routePath = (rawPath || '').split('?')[0];

        if (routePath !== '/stats') {
            console.log('--- RAW INCOMING REQUEST ---');
            console.log(requestString);
        }

        if (method === 'GET' && routePath === '/') {
            fs.readFile(DASHBOARD_PATH, (err, html) => {
                if (err) {
                    sendHttp(socket, '500 Internal Server Error', 'text/plain', 'Failed to load dashboard.html');
                    return;
                }
                sendHttp(socket, '200 OK', 'text/html; charset=utf-8', html);
            });

        } else if (method === 'GET' && routePath === '/stats') {
            handleStats(socket, commandRedis);

        } else if (method === 'GET' && routePath === '/trigger-test-alert') {
            handleTriggerTestAlert(socket, commandRedis);

        } else if (method === 'GET' && routePath === '/health') {
            socket.write('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nStatus: Healthy');
            socket.end();

        } else if (method === 'GET' && routePath === '/stream') {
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
            clients.add(socket);
            console.log(`WebSocket handshake complete (active clients: ${clients.size})`);
            // NOTE: no socket.end() here, the connection stays open

        } else {
            socket.write('HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\n\r\nRoute doesn\'t exist!');
            socket.end();
        }
    });

    const removeClient = () => {
        if (clients.delete(socket)) {
            console.log(`Removed client (active clients: ${clients.size})`);
        }
    };

    socket.on('error', (err) => {
        removeClient();
        console.log('Socket error:', err.code);   // prevents a crash on connection reset
    });

    socket.on('end', () => {
        removeClient();
        console.log('Client disconnected.');
    });

    socket.on('close', () => {
        removeClient();
    });
});

function isValidTick(value) {
    return (
        value !== null &&
        typeof value === 'object' &&
        typeof value.symbol === 'string' &&
        value.symbol.length > 0 &&
        typeof value.price === 'number' &&
        Number.isFinite(value.price) &&
        typeof value.volume === 'number' &&
        Number.isFinite(value.volume) &&
        typeof value.ts === 'number' &&
        Number.isFinite(value.ts)
    );
}

function createTickServer(redis) {
    return net.createServer((socket) => {
        let lineBuffer = '';

        socket.on('data', (chunk) => {
            lineBuffer += chunk.toString('utf8');
            const lines = lineBuffer.split('\n');
            // Keep the incomplete tail for the next 'data' event (empty string if chunk ended with '\n').
            lineBuffer = lines.pop();

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;

                let tick;
                try {
                    tick = JSON.parse(trimmed);
                } catch (err) {
                    console.warn('Skipping invalid tick JSON:', trimmed);
                    continue;
                }

                if (!isValidTick(tick)) {
                    console.warn('Skipping malformed tick object:', trimmed);
                    continue;
                }

                // Store flat fields in the stream so consumers can read fields without JSON-parsing.
                redis.xadd(
                    'market:ticks',
                    'MAXLEN', '~', '50000',
                    '*',
                    'symbol', tick.symbol,
                    'price', String(tick.price),
                    'volume', String(tick.volume),
                    'ts', String(tick.ts)
                ).catch((err) => {
                    console.warn('Failed to write tick to Redis:', err.message);
                });
            }
        });

        socket.on('error', (err) => {
            console.log('Tick socket error:', err.code || err.message);
        });
    });
}

if (require.main === module) {
    const redis = new Redis(REDIS_URL);
    commandRedis = redis;
    // Dedicated connection: once subscribed, Redis forbids running non-pubsub commands like XADD.
    const subscriber = new Redis(REDIS_URL);

    redis.on('error', (err) => {
        console.warn('Redis connection error:', err.message);
    });
    subscriber.on('error', (err) => {
        console.warn('Redis subscriber error:', err.message);
    });

    subscriber.subscribe('alerts:triggered', (err) => {
        if (err) {
            console.error('Failed to subscribe to alerts:triggered:', err.message);
            return;
        }
        console.log('Subscribed to Redis channel: alerts:triggered');
    });

    subscriber.on('message', (channel, message) => {
        if (channel === 'alerts:triggered') {
            broadcast(message, clients);
        }
    });

    const tickServer = createTickServer(redis);

    server.listen(GATEWAY_PORT, () => {
        console.log(`QuantStream TCP Gateway listening on port ${GATEWAY_PORT}...`);
    });

    tickServer.listen(TICK_PORT, () => {
        console.log(`QuantStream tick ingestion listening on port ${TICK_PORT}...`);
    });

    let shuttingDown = false;
    const shutdown = async (sig) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`${sig} received — closing gateway gracefully...`);
        const closeFrame = encodeClose(1001, 'Server shutting down');
        for (const socket of clients) {
            if (!socket.destroyed && socket.writable) {
                try { socket.end(closeFrame); } catch (_) {}
            }
        }
        clients.clear();
        server.close();
        tickServer.close();
        await Promise.allSettled([subscriber.quit(), redis.quit()]);
        process.exit(0);
    };

    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

module.exports = { parseRequest, makeAcceptKey, isValidTick, createTickServer, broadcast, clients };