const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Redis = require('ioredis');
const {
    OPCODE_TEXT,
    OPCODE_CLOSE,
    OPCODE_PING,
    OPCODE_PONG,
    decodeFrame,
    encodeTextFrame,
    encodePing,
    encodePong,
    encodeClose,
} = require('./frames');

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const GATEWAY_PORT = Number(process.env.GATEWAY_PORT) || 8080;
const TICK_PORT = Number(process.env.TICK_PORT) || 8081;
const DASHBOARD_PATH = path.join(__dirname, 'dashboard.html');
const EVAL_REPORT_PATH = path.join(__dirname, 'evals', 'latest_report.json');
const MAX_EVAL_REPORT_BYTES = 200 * 1024;
const BRAIN_URL = (process.env.BRAIN_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '');
const DEMO_MODE = /^(1|true|yes)$/i.test(process.env.DEMO_MODE || 'true');
const MAX_DEMO_BODY_BYTES = 4096;
const MAX_DEMO_TEXT_CHARS = 500;
const DEMO_RATE_LIMIT = Number(process.env.DEMO_RATE_LIMIT) || 10;
const DEMO_RATE_WINDOW_MS = 60 * 1000;
const demoRateBuckets = new Map();
const STARTED_AT = new Date().toISOString();

// Hardening limits (override via env for load testing).
const MAX_CONNECTIONS = Number(process.env.MAX_CONNECTIONS) || 1000;
const MAX_HEADER_BYTES = Number(process.env.MAX_HEADER_BYTES) || 16 * 1024;
const MAX_FRAME_BYTES = Number(process.env.MAX_FRAME_BYTES) || 64 * 1024;
const MAX_FRAME_BUFFER_BYTES = Number(process.env.MAX_FRAME_BUFFER_BYTES) || 128 * 1024;
const MAX_WRITE_BUFFER_BYTES = Number(process.env.MAX_WRITE_BUFFER_BYTES) || 1024 * 1024;
const MAX_TICK_LINE_BYTES = Number(process.env.MAX_TICK_LINE_BYTES) || 8 * 1024;
const IDLE_TIMEOUT_MS = Number(process.env.IDLE_TIMEOUT_MS) || 60000;
const PING_INTERVAL_MS = Number(process.env.PING_INTERVAL_MS) || 25000;

const ALLOWED_ORIGINS = new Set(
    (process.env.DASHBOARD_ORIGIN || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && s !== '*')
);

const clients = new Set();
const gatewayMetrics = {
    activeConnections: 0,
    framesSent: 0,
    bytesSent: 0,
    droppedClients: 0,
    tickLinesReceived: 0,
    tickLinesInvalid: 0,
};
let commandRedis = null;

function getCorsHeaders(reqHeaders, allowList = ALLOWED_ORIGINS) {
    const origin = reqHeaders && reqHeaders['origin'];
    // Never reflect "*" or unknown origins in production.
    if (!origin || !allowList.has(origin)) return [];
    return [
        `Access-Control-Allow-Origin: ${origin}`,
        'Vary: Origin',
        'Access-Control-Allow-Methods: GET, POST, OPTIONS',
        'Access-Control-Allow-Headers: Content-Type',
    ];
}

function sendHttp(socket, statusLine, contentType, body, extraHeaders = []) {
    if (socket.destroyed || !socket.writable) return;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    const headers = [
        `HTTP/1.1 ${statusLine}`,
        `Content-Type: ${contentType}`,
        `Content-Length: ${buf.length}`,
        'Connection: close',
        ...extraHeaders,
    ].join('\r\n');
    socket.write(headers + '\r\n\r\n');
    socket.end(buf);
}

function sendEvalReport(socket, corsHeaders = [], reportPath = EVAL_REPORT_PATH) {
    // Fixed file path only: never build a filesystem path from the request URL.
    fs.stat(reportPath, (statErr, stats) => {
        if (statErr || !stats.isFile()) {
            sendHttp(socket, '404 Not Found', 'application/json; charset=utf-8', JSON.stringify({ error: 'Eval report not generated yet' }), corsHeaders);
            return;
        }
        if (stats.size > MAX_EVAL_REPORT_BYTES) {
            sendHttp(socket, '413 Payload Too Large', 'application/json; charset=utf-8', JSON.stringify({ error: 'Eval report exceeds 200 KB cap' }), corsHeaders);
            return;
        }
        fs.readFile(reportPath, (readErr, data) => {
            if (readErr) {
                sendHttp(socket, '404 Not Found', 'application/json; charset=utf-8', JSON.stringify({ error: 'Eval report unreadable' }), corsHeaders);
                return;
            }
            sendHttp(socket, '200 OK', 'application/json; charset=utf-8', data, corsHeaders);
        });
    });
}

function checkDemoRateLimit(ip, buckets = demoRateBuckets, limit = DEMO_RATE_LIMIT, windowMs = DEMO_RATE_WINDOW_MS, now = Date.now()) {
    const key = ip || 'unknown';
    const recent = (buckets.get(key) || []).filter((ts) => now - ts < windowMs);
    if (recent.length >= limit) {
        buckets.set(key, recent);
        return false;
    }
    recent.push(now);
    buckets.set(key, recent);
    return true;
}

async function handleDemoCompile(socket, bodyText, remoteIp, corsHeaders = [], options = {}) {
    const fetchFn = options.fetchFn || fetch;
    const targetUrl = `${options.brainUrl || BRAIN_URL}/rules/compile`; // Compile-only: NEVER /rules.
    const rateCheck = options.checkRateLimit || checkDemoRateLimit;

    if (!rateCheck(remoteIp)) {
        sendHttp(socket, '429 Too Many Requests', 'application/json; charset=utf-8', JSON.stringify({ error: 'Rate limit exceeded. Try again in a minute.' }), corsHeaders);
        return;
    }

    let parsed;
    try {
        parsed = JSON.parse(bodyText);
    } catch (_) {
        sendHttp(socket, '400 Bad Request', 'application/json; charset=utf-8', JSON.stringify({ error: 'Invalid JSON body' }), corsHeaders);
        return;
    }

    const text = parsed && typeof parsed.text === 'string' ? parsed.text : '';
    if (text.length > MAX_DEMO_TEXT_CHARS) {
        sendHttp(socket, '422 Unprocessable Entity', 'application/json; charset=utf-8', JSON.stringify({ error: `Input exceeds ${MAX_DEMO_TEXT_CHARS} characters` }), corsHeaders);
        return;
    }

    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const resp = await fetchFn(targetUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text }),
            signal: controller.signal,
        });
        clearTimeout(timer);
        const raw = await resp.text();
        let data;
        try { data = JSON.parse(raw); } catch (_) { data = { error: raw }; }
        const statusText = resp.status === 200 ? 'OK' : resp.status === 422 ? 'Unprocessable Entity' : resp.status === 504 ? 'Gateway Timeout' : 'Bad Gateway';
        const out = (data && typeof data === 'object' && !Array.isArray(data)) ? { ...data, demoMode: DEMO_MODE } : data;
        sendHttp(socket, `${resp.status} ${statusText}`, 'application/json; charset=utf-8', JSON.stringify(out), corsHeaders);
    } catch (err) {
        sendHttp(socket, '502 Bad Gateway', 'application/json; charset=utf-8', JSON.stringify({ error: 'Brain service unavailable', demoMode: DEMO_MODE }), corsHeaders);
    }
}

function sendJson(socket, statusCode, payload, extraHeaders = []) {
    const statusText = statusCode === 200 ? 'OK' : statusCode === 204 ? 'No Content' : 'Service Unavailable';
    sendHttp(socket, `${statusCode} ${statusText}`, 'application/json; charset=utf-8', JSON.stringify(payload), extraHeaders);
}

function getMetricsSnapshot() {
    return {
        activeClients: clients.size,
        activeConnections: gatewayMetrics.activeConnections,
        framesSent: gatewayMetrics.framesSent,
        bytesSent: gatewayMetrics.bytesSent,
        droppedClients: gatewayMetrics.droppedClients,
        tickLinesReceived: gatewayMetrics.tickLinesReceived,
        tickLinesInvalid: gatewayMetrics.tickLinesInvalid,
        started_at: STARTED_AT, //TICKET-001.
        uptime_seconds: Math.floor(process.uptime()), //TICKET-001.
    };
}

async function handleStats(socket, redis, corsHeaders = []) {
    // Skip offline-queued commands when Redis is down so /stats responds immediately.
    if (!redis || redis.status !== 'ready') {
        sendJson(socket, 200, { activeClients: clients.size, streamLength: 0, latestTicks: [], redisError: true }, corsHeaders);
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
        sendJson(socket, 200, { activeClients: clients.size, streamLength, latestTicks }, corsHeaders);
    } catch (err) {
        sendJson(socket, 200, { activeClients: clients.size, streamLength: 0, latestTicks: [], redisError: true }, corsHeaders);
    }
}

async function handleTriggerTestAlert(socket, redis, corsHeaders = []) {
    if (!redis || redis.status !== 'ready') {
        sendJson(socket, 503, { published: false, redisError: true }, corsHeaders);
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
        sendJson(socket, 200, { published: true }, corsHeaders);
    } catch (err) {
        sendJson(socket, 503, { published: false, redisError: true }, corsHeaders);
    }
}

function broadcast(message, sockets = clients, options = {}) {
    const maxWriteBufferBytes = options.maxWriteBufferBytes ?? MAX_WRITE_BUFFER_BYTES;
    const metrics = options.metrics || gatewayMetrics;
    // Encode the WebSocket frame once per alert instead of once per connected client.
    const frame = encodeTextFrame(message);

    for (const socket of sockets) {
        if (socket.destroyed || !socket.writable) {
            sockets.delete(socket);
            continue;
        }
        // Drop slow clients whose kernel/Node queue is already backed up so one peer cannot stall fan-out.
        if ((socket.writableLength || 0) > maxWriteBufferBytes) {
            sockets.delete(socket);
            metrics.droppedClients += 1;
            if (typeof socket.destroy === 'function') socket.destroy();
            continue;
        }
        try {
            const flushed = socket.write(frame);
            metrics.framesSent += 1;
            metrics.bytesSent += frame.length;
            if (flushed === false && (socket.writableLength || 0) > maxWriteBufferBytes) {
                sockets.delete(socket);
                metrics.droppedClients += 1;
                if (typeof socket.destroy === 'function') socket.destroy();
            }
        } catch (err) {
            console.log('Broadcast write failed:', err.code || err.message);
            sockets.delete(socket);
            metrics.droppedClients += 1;
        }
    }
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
    if (gatewayMetrics.activeConnections >= MAX_CONNECTIONS) {
        sendHttp(socket, '503 Service Unavailable', 'text/plain', 'Too many connections');
        return;
    }

    gatewayMetrics.activeConnections += 1;
    let upgraded = false;   // false = still speaking HTTP, true = now speaking WebSocket
    let headerBuffer = Buffer.alloc(0);
    let pendingPost = null;
    let frameBuffer = Buffer.alloc(0);
    let connectionClosed = false;
    socket.isAlive = true;

    if (typeof socket.setTimeout === 'function') {
        socket.setTimeout(IDLE_TIMEOUT_MS, () => {
            if (!socket.destroyed) socket.destroy();
        });
    }

    socket.on('data', (data) => {
        socket.isAlive = true;

        if (upgraded) {
            if (frameBuffer.length + data.length > MAX_FRAME_BUFFER_BYTES) {
                socket.end(encodeClose(1009, 'Frame buffer exceeded'));
                return;
            }
            frameBuffer = Buffer.concat([frameBuffer, data]);

            while (frameBuffer.length > 0) {
                let frame;
                try {
                    frame = decodeFrame(frameBuffer, MAX_FRAME_BYTES);
                } catch (err) {
                    const code = err instanceof RangeError ? 1009 : 1002;
                    clients.delete(socket);
                    socket.end(encodeClose(code, 'Invalid or oversized frame'));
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
                    clients.delete(socket);
                    socket.end(encodeClose(1002, 'Unmasked frame'));
                    return;
                }

                // Fragmentation is intentionally unsupported; fail closed rather than corrupting streams.
                if (!frame.fin) {
                    clients.delete(socket);
                    socket.end(encodeClose(1003, 'Fragmentation not supported'));
                    return;
                }

                if (frame.opcode === OPCODE_TEXT) {
                    const reply = encodeTextFrame(frame.payload.toString('utf8'));
                    socket.write(reply);
                    gatewayMetrics.framesSent += 1;
                    gatewayMetrics.bytesSent += reply.length;
                } else if (frame.opcode === OPCODE_PING) {
                    socket.write(encodePong(frame.payload));
                } else if (frame.opcode === OPCODE_PONG) {
                    socket.isAlive = true;
                } else if (frame.opcode === OPCODE_CLOSE) {
                    const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : undefined;
                    clients.delete(socket);
                    socket.end(encodeClose(code));
                    return;
                } else if (frame.opcode === 0x2) {
                    clients.delete(socket);
                    socket.end(encodeClose(1003, 'Binary frames not supported'));
                    return;
                } else {
                    clients.delete(socket);
                    socket.end(encodeClose(1002, 'Unsupported opcode'));
                    return;
                }
            }
            return;
        }

        if (pendingPost) {
            pendingPost.buf = Buffer.concat([pendingPost.buf, data]);
            if (pendingPost.buf.length > MAX_DEMO_BODY_BYTES) {
                const cors = pendingPost.corsHeaders;
                pendingPost = null;
                sendHttp(socket, '413 Payload Too Large', 'application/json; charset=utf-8', JSON.stringify({ error: 'Request body too large' }), cors);
                return;
            }
            if (pendingPost.buf.length >= pendingPost.contentLength) {
                const req = pendingPost;
                pendingPost = null;
                void handleDemoCompile(socket, req.buf.subarray(0, req.contentLength).toString('utf8'), socket.remoteAddress, req.corsHeaders);
            }
            return;
        }

        if (headerBuffer.length + data.length > MAX_HEADER_BYTES) {
            sendHttp(socket, '431 Request Header Fields Too Large', 'text/plain', 'HTTP headers too large');
            return;
        }
        headerBuffer = Buffer.concat([headerBuffer, data]);
        const headerEnd = headerBuffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;

        const requestString = headerBuffer.subarray(0, headerEnd + 4).toString('utf8');
        const bodyTail = headerBuffer.subarray(headerEnd + 4);
        headerBuffer = Buffer.alloc(0);

        const { method, path: rawPath, headers } = parseRequest(requestString);
        const routePath = (rawPath || '').split('?')[0];
        const corsHeaders = getCorsHeaders(headers);

        if (method === 'OPTIONS') {
            sendHttp(socket, '204 No Content', 'text/plain', '', corsHeaders);
            return;
        }

        if (method === 'POST' && routePath === '/demo/compile') {
            const contentLength = Number(headers['content-length'] || 0);
            if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > MAX_DEMO_BODY_BYTES || bodyTail.length > MAX_DEMO_BODY_BYTES) {
                sendHttp(socket, '413 Payload Too Large', 'application/json; charset=utf-8', JSON.stringify({ error: 'Request body too large' }), corsHeaders);
                return;
            }
            if (bodyTail.length >= contentLength) {
                void handleDemoCompile(socket, bodyTail.subarray(0, contentLength).toString('utf8'), socket.remoteAddress, corsHeaders);
            } else {
                pendingPost = { buf: bodyTail, contentLength, corsHeaders };
            }
            return;
        }

        if (method === 'GET' && routePath === '/') {
            fs.readFile(DASHBOARD_PATH, (err, html) => {
                if (err) {
                    sendHttp(socket, '500 Internal Server Error', 'text/plain', 'Failed to load dashboard.html', corsHeaders);
                    return;
                }
                sendHttp(socket, '200 OK', 'text/html; charset=utf-8', html, corsHeaders);
            });

        } else if (method === 'GET' && routePath === '/stats') {
            handleStats(socket, commandRedis, corsHeaders);

        } else if (method === 'GET' && routePath === '/metrics') {
            sendJson(socket, 200, getMetricsSnapshot(), corsHeaders);

        } else if (method === 'GET' && routePath === '/eval-report') {
            sendEvalReport(socket, corsHeaders);

        } else if (method === 'GET' && routePath === '/trigger-test-alert') {
            handleTriggerTestAlert(socket, commandRedis, corsHeaders);

        } else if (method === 'GET' && routePath === '/health') {
            sendHttp(socket, '200 OK', 'text/plain', 'Status: Healthy', corsHeaders);

        } else if (method === 'GET' && routePath === '/stream') {
            const key = headers['sec-websocket-key'];
            const wantsUpgrade = (headers['upgrade'] || '').toLowerCase() === 'websocket';

            if (!wantsUpgrade || !key) {
                sendHttp(socket, '400 Bad Request', 'text/plain', 'Expected a WebSocket upgrade request', corsHeaders);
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
            // NOTE: no socket.end() here, the connection stays open

        } else {
            sendHttp(socket, '404 Not Found', 'text/plain', "Route doesn't exist!", corsHeaders);
        }
    });

    const cleanup = () => {
        clients.delete(socket);
        if (!connectionClosed) {
            connectionClosed = true;
            gatewayMetrics.activeConnections = Math.max(0, gatewayMetrics.activeConnections - 1);
        }
    };

    socket.on('error', (err) => {
        cleanup();
        console.log('Socket error:', err.code);   // prevents a crash on connection reset
    });

    socket.on('end', cleanup);
    socket.on('close', cleanup);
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

function createRateLimitedWarn(intervalMs = 5000) {
    const state = new Map();
    return (key, message) => {
        const now = Date.now();
        const entry = state.get(key) || { lastAt: 0, suppressed: 0 };
        if (now - entry.lastAt >= intervalMs) {
            const suffix = entry.suppressed > 0 ? ` (+${entry.suppressed} suppressed)` : '';
            console.warn(`${message}${suffix}`);
            entry.lastAt = now;
            entry.suppressed = 0;
        } else {
            entry.suppressed += 1;
        }
        state.set(key, entry);
    };
}

function createTickServer(redis, metrics = gatewayMetrics) {
    const warnLimited = createRateLimitedWarn(5000);
    return net.createServer((socket) => {
        let lineBuffer = '';

        socket.on('data', (chunk) => {
            lineBuffer += chunk.toString('utf8');
            const lines = lineBuffer.split('\n');
            // Keep the incomplete tail for the next 'data' event (empty string if chunk ended with '\n').
            lineBuffer = lines.pop();

            // Check the incomplete tail AFTER splitting so a valid multi-line TCP chunk is never dropped.
            if (lineBuffer.length > MAX_TICK_LINE_BYTES) {
                metrics.tickLinesInvalid += 1;
                lineBuffer = '';
                warnLimited('oversized-tail', `Closing tick socket: unterminated line exceeded ${MAX_TICK_LINE_BYTES} bytes`);
                if (typeof socket.destroy === 'function') socket.destroy();
                return;
            }

            const usePipeline = typeof redis.pipeline === 'function';
            const pipe = usePipeline ? redis.pipeline() : null;
            let queued = 0;

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                metrics.tickLinesReceived += 1;

                if (trimmed.length > MAX_TICK_LINE_BYTES) {
                    metrics.tickLinesInvalid += 1;
                    warnLimited('oversized-line', `Dropped oversized tick line (>${MAX_TICK_LINE_BYTES} bytes)`);
                    continue;
                }

                let tick;
                try {
                    tick = JSON.parse(trimmed);
                } catch (err) {
                    metrics.tickLinesInvalid += 1;
                    warnLimited('bad-json', `Skipping invalid tick JSON: ${trimmed.slice(0, 120)}`);
                    continue;
                }

                if (!isValidTick(tick)) {
                    metrics.tickLinesInvalid += 1;
                    warnLimited('bad-tick', `Skipping malformed tick object: ${trimmed.slice(0, 120)}`);
                    continue;
                }

                // Store flat fields in the stream so consumers can read fields without JSON-parsing.
                if (pipe) {
                    pipe.xadd(
                        'market:ticks',
                        'MAXLEN', '~', '50000',
                        '*',
                        'symbol', tick.symbol,
                        'price', String(tick.price),
                        'volume', String(tick.volume),
                        'ts', String(tick.ts)
                    );
                    queued += 1;
                } else {
                    redis.xadd(
                        'market:ticks',
                        'MAXLEN', '~', '50000',
                        '*',
                        'symbol', tick.symbol,
                        'price', String(tick.price),
                        'volume', String(tick.volume),
                        'ts', String(tick.ts)
                    ).catch((err) => {
                        warnLimited('redis-xadd', `Failed to write tick to Redis: ${err.message}`);
                    });
                }
            }

            if (pipe && queued > 0) {
                // Flush the chunk's ticks in one Redis pipeline to cut per-tick round-trip overhead.
                pipe.exec().then((results) => {
                    if (!Array.isArray(results)) return;
                    for (const [err] of results) {
                        if (err) {
                            warnLimited('redis-oom', `Failed to write tick to Redis: ${err.message}`);
                            break;
                        }
                    }
                }).catch((err) => {
                    warnLimited('redis-batch', `Failed to write tick batch to Redis: ${err.message}`);
                });
            }
        });

        socket.on('error', (err) => {
            warnLimited('tick-sock', `Tick socket error: ${err.code || err.message}`);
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

    // Ping/pong keepalive reaps half-open peers that stopped responding without a TCP FIN.
    const pingFrame = encodePing();
    const pingTimer = setInterval(() => {
        for (const socket of clients) {
            if (socket.destroyed || !socket.writable) {
                clients.delete(socket);
                continue;
            }
            if (socket.isAlive === false) {
                clients.delete(socket);
                gatewayMetrics.droppedClients += 1;
                socket.destroy();
                continue;
            }
            socket.isAlive = false;
            try { socket.write(pingFrame); } catch (_) {
                clients.delete(socket);
                socket.destroy();
            }
        }
    }, PING_INTERVAL_MS);
    pingTimer.unref();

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
        clearInterval(pingTimer);
        const closeFrame = encodeClose(1001, 'Server shutting down');
        for (const socket of clients) {
            if (!socket.destroyed && socket.writable) {
                try { socket.end(closeFrame); } catch (_) {}
            }
        }
        clients.clear();
        server.close();
        tickServer.close();
        // When Redis is unreachable, quit() waits forever in the offline queue; force disconnect after 1s.
        const closeRedis = (client) => Promise.race([
            client.quit().catch(() => {}),
            new Promise((resolve) => setTimeout(() => { client.disconnect(); resolve(); }, 1000)),
        ]);
        await Promise.allSettled([closeRedis(subscriber), closeRedis(redis)]);
        process.exit(0);
    };

    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

module.exports = {
    parseRequest,
    makeAcceptKey,
    isValidTick,
    createTickServer,
    broadcast,
    getCorsHeaders,
    getMetricsSnapshot,
    sendEvalReport,
    checkDemoRateLimit,
    handleDemoCompile,
    clients,
    gatewayMetrics,
    server,
};