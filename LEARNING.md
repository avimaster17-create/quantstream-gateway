# QuantStream Gateway — Learning Notes

## Checkpoint 1: WebSocket Frames

### 1. What was built
We added `frames.js` to decode and encode raw RFC 6455 WebSocket frames using only Node built-ins (`Buffer`).
In `server.js`, each upgraded TCP socket now keeps a per-socket `frameBuffer` so split or joined TCP chunks decode into complete frames.
The server echoes text frames (`0x1`), answers ping (`0x9`) with pong (`0xA`), replies close (`0x8`) and ends the socket, and rejects unmasked client frames with close code `1002`.
The existing HTTP/1.1 handshake in `server.js` was kept intact, and `GATEWAY_PORT` now defaults to `8080`.
Unit tests in `test/frames.test.js` verify the accept key, masked decoding, 126+ byte payloads, and chunked/joined frames.

### 2. Byte-by-byte walkthrough: masked `"Hello"` frame (RFC 6455 §5.7)
Raw bytes on the wire (11 bytes total):

```text
81 85 37 fa 21 3d 7f 9f 4d 51 58
```

- **Byte 0 (`0x81` = `1000 0001`)**:
  - Top bit (`0x80` mask): `1` → `FIN = true` (complete message, not fragmented).
  - Bottom 4 bits (`0x0f` mask): `0x1` → text frame opcode.
- **Byte 1 (`0x85` = `1000 0101`)**:
  - Top bit (`0x80` mask): `1` → `MASK = true` (client frame is masked).
  - Bottom 7 bits (`0x7f` mask): `5` → payload length is 5 bytes (fits directly in 7 bits because `5 < 126`).
- **Bytes 2–5 (`37 fa 21 3d`)**: the 4-byte masking key.
- **Bytes 6–10 (`7f 9f 4d 51 58`)**: the masked payload. Unmask each byte with `payload[i] ^ maskKey[i % 4]`:
  - `i = 0`: `0x7f ^ 0x37 = 0x48` (`'H'`)
  - `i = 1`: `0x9f ^ 0xfa = 0x65` (`'e'`)
  - `i = 2`: `0x4d ^ 0x21 = 0x6c` (`'l'`)
  - `i = 3`: `0x51 ^ 0x3d = 0x6c` (`'l'`)
  - `i = 4`: `0x58 ^ 0x37 = 0x6f` (`'o'`) — key wraps back to index `0` because `4 % 4 === 0`.
- **Result**: `{ fin: true, opcode: 1, masked: true, payload: <Buffer "Hello">, bytesConsumed: 11 }`.

### 3. What breaks if I remove or change X?
1. **What if I skip `frameBuffer` and decode each `'data'` chunk directly?**
   TCP is a byte stream, not a message protocol. A single WebSocket frame can arrive split across two `'data'` events, or two frames can arrive stuck together in one chunk. Without buffering and slicing off `bytesConsumed`, split frames throw or return garbage, and trailing frames get dropped.
2. **What if I remove the `if (!frame.masked)` check?**
   RFC 6455 §5.1 requires clients to mask every frame to prevent cache-poisoning attacks on broken HTTP proxies. Accepting unmasked client frames violates the spec and lets non-compliant clients speak on the socket.
3. **What if I XOR the incoming buffer in place instead of copying?**
   Mutating the caller's buffer corrupts it if anything else holds a slice/reference to the same slab (or if a frame were ever re-read). Copying into a fresh `Buffer.allocUnsafe(payloadLength)` keeps `decodeFrame` pure and safe.

### 4. Interview questions & model answers
1. **Why isn't WebSocket framing just "split on `\n`"?**
   WebSocket carries arbitrary binary and UTF-8 payloads that may contain newlines. Length-prefixed binary headers (7-bit / 16-bit / 64-bit) tell the receiver the exact byte count without escaping payload bytes, and carry flags (`FIN`, `opcode`, `MASK`) in just 2–14 bytes of overhead.
2. **Why do WebSocket clients mask frames, while servers do not?**
   RFC 6455 requires client-to-server masking with a fresh 4-byte random key so a malicious script inside a browser cannot craft predictable raw HTTP-looking bytes on the wire that poison intermediate proxies. Servers are trusted not to be controlled that way, so server frames keep `MASK = 0` to save CPU and bandwidth.

### 5. Known limitations & production next steps
- **Known limitations**: Fragmented frames (`FIN = 0` and continuation opcode `0x0`), WebSocket extensions (`RSV1–RSV3`, e.g. `permessage-deflate`), binary frames (`0x2`), and maximum payload size enforcement are ignored/not implemented.
- **In production**: Enforce a max frame/message size to prevent memory exhaustion DoS, validate UTF-8 strictly on text frames, implement heartbeat timeouts (ping/pong) to reap half-open connections, validate `Upgrade` / `Connection` header tokens properly (comma-separated lists), and handle fragmentation and backpressure (`socket.write` return value + `'drain'`).

## Checkpoint 2: Redis + Tick Ingestion

### 1. What was built
We added `docker-compose.yml` with a single `redis:7` service exposing port `6379`.
In `server.js`, a second `net.createServer` on `TICK_PORT` (default `8081`) reads newline-delimited JSON ticks and writes each valid tick to the Redis Stream `market:ticks` using one reused `ioredis` connection (`REDIS_URL` defaults to `redis://localhost:6379`).
We used `MAXLEN ~ 50000 *` with flat fields (`symbol`, `price`, `volume`, `ts`) instead of a single JSON blob.
We added `simulator.js` to emit random-walk ticks for `AAPL`, `NVDA`, `MSFT`, and `TSLA` every `100ms` with occasional volume spikes and automatic reconnect.

### 2. Step-by-step walkthrough: NDJSON line buffering
TCP can split a JSON line across two `'data'` events or deliver three lines in one chunk.

1. Chunk 1 arrives: `'{"symbol":"AAPL","pr'`
   - `lineBuffer` becomes `'{"symbol":"AAPL","pr'`.
   - `lineBuffer.split('\n')` returns `['{"symbol":"AAPL","pr']`.
   - `lines.pop()` leaves `lineBuffer = '{"symbol":"AAPL","pr'` and `lines = []`, so nothing is parsed yet.
2. Chunk 2 arrives: `'ice":189.42,"volume":1200,"ts":1}\n\n{"symbol":"NV'`
   - `lineBuffer` becomes `'{"symbol":"AAPL","price":189.42,"volume":1200,"ts":1}\n\n{"symbol":"NV'`.
   - `split('\n')` returns 3 elements: the complete AAPL tick, an empty string `''`, and the partial NVDA tail.
   - `lines.pop()` puts `'{"symbol":"NV'` back into `lineBuffer` for chunk 3.
   - The loop parses the AAPL tick, calls `redis.xadd(...)`, and skips the blank line with `if (!trimmed) continue;`.
3. Invalid JSON lines hit `try/catch`, log a warning, and `continue` so one bad producer line never drops the connection or crashes the server.

### 3. What breaks if I remove or change X?
1. **What if I skip `lineBuffer` and just call `JSON.parse(chunk)` on every `'data'` event?**
   Whenever TCP splits a tick mid-line or joins two ticks together, `JSON.parse` throws a `SyntaxError` and valid ticks are silently lost.
2. **What if I remove `MAXLEN ~ 50000` from `XADD`?**
   Redis keeps every tick in RAM forever until it hits the memory limit and starts failing writes (or gets OOM-killed). The `~` lets Redis trim whole internal radix-tree nodes cheaply instead of doing exact per-tick trimming.
3. **What if I omit `.catch(...)` on `redis.xadd(...)` or `redis.on('error', ...)`?**
   A temporary Redis disconnect turns into an unhandled rejection or unhandled `'error'` event, which crashes the entire Node.js gateway process.

### 4. Interview questions & model answers
1. **Why store ticks in a Redis Stream (`XADD`) with flat fields instead of Pub/Sub or a single JSON blob?**
   Pub/Sub is fire-and-forget: if a consumer is down or slow, ticks are gone. A Redis Stream persists an ordered log with IDs and supports consumer groups and replay. Flat fields let Redis consumers read individual fields without deserializing a JSON blob every time.
2. **Why does the simulator use a random walk instead of `Math.random() * 500`?**
   Real prices move relative to their previous price (small percentage steps), not wildly between unrelated numbers. A random walk produces realistic time-series data where downstream alerting logic (like moving averages or percent-change spikes) actually behaves meaningfully.

### 5. Known limitations & production next steps
- **Known limitations**: No backpressure/queue limit when Redis is down (in-flight `xadd` promises pile up), no max line length cap on `lineBuffer` (a client sending endless bytes without `\n` can grow memory), no authentication/TLS on `TICK_PORT`, and `simulator.js` reconnects with a fixed `1s` delay instead of backoff.
- **In production**: Add a max line length check, exponential backoff with jitter on reconnect, authenticate producers, batch writes with Redis pipelines under high tick rates, and export metrics for dropped/invalid ticks and Redis latency.

## Checkpoint 3: Alert Fan-Out

### 1. What was built
We added a `clients` `Set` in `server.js` that tracks every upgraded WebSocket socket.
Sockets are added only after the `101 Switching Protocols` handshake succeeds and removed on `close`, `end`, and `error`.
We opened a second, dedicated `ioredis` connection in subscriber mode for `SUBSCRIBE alerts:triggered`, keeping the first connection free for `XADD`.
Whenever a Redis alert arrives, `broadcast()` encodes the message once as a text frame and sends it to every healthy socket in the `Set`, isolating write failures so one broken client never blocks the rest.

### 2. Step-by-step walkthrough: single alert fan-out
1. An alert engine runs `PUBLISH alerts:triggered '{"test":1}'` in Redis.
2. Redis pushes `'message'` to our dedicated `subscriber` connection (`redis` connection keeps accepting `XADD` commands untouched).
3. `broadcast('{"test":1}', clients)` calls `encodeTextFrame('{"test":1}')` **once**, producing a single unmasked server frame Buffer.
4. For each socket in `clients`:
   - If `socket.destroyed || !socket.writable`, delete it from `clients` and `continue` (no write attempt).
   - Call `socket.write(frame)` inside `try/catch`; if a synchronous error occurs, log it and remove that socket without interrupting the loop.
5. Note on `Set`: `clients.delete(socket)` is `O(1)` and safe to call from `error`, `end`, and `close` (deleting a missing item is a no-op). It also avoids duplicates even if somehow called twice.

### 3. What breaks if I remove or change X?
1. **What if I forget to remove closed sockets from the `Set`?**
   Every disconnected client stays referenced forever (memory leak), and every future broadcast wastes CPU attempting to write to dead sockets (risking errors and unbounded slowdowns over time).
2. **What if I reuse the same `ioredis` connection for both `XADD` and `SUBSCRIBE`?**
   In Redis RESP protocol, once a connection runs `SUBSCRIBE`, it enters Pub/Sub mode and Redis rejects normal commands like `XADD` with an error (`Connection in subscriber mode, only subscriber commands may be used`).
3. **What if I remove `try/catch` around `socket.write(frame)`?**
   A single socket error during fan-out aborts the `for` loop immediately, starving every client listed after it in the `Set` (and potentially crashing the process).

### 4. Interview questions & model answers
1. **Why use a `Set` instead of an `Array` for connected sockets?**
   Adding, checking membership, and removing a socket on disconnect are all `O(1)` with a `Set`, versus `O(n)` scanning/splicing in an `Array`. Under thousands of reconnects per minute, that avoids unnecessary linear work and duplicate entries.
2. **Why encode the WebSocket frame outside the broadcast loop?**
   Every client receives the exact same unmasked server bytes. Encoding once turns `N` buffer allocations and length-header computations into `1`, cutting GC pressure and CPU time during high-fan-out alert bursts.

### 5. Known limitations & production next steps
- **Known limitations**: Pub/Sub is fire-and-forget (clients disconnected during an alert miss it), slow consumers are not detected (their outbound kernel/Node write buffer can grow without bound), there is no per-symbol subscription filtering (every client receives every alert), and fan-out is single-process only.
- **In production**: Check `socket.write()`'s boolean return value and track slow clients (disconnect or drop stale alerts past a queue threshold), add topic/symbol subscriptions, keep a small recent-alerts buffer/stream for reconnect replay, and horizontally scale gateway instances (each instance subscribes to Redis Pub/Sub or a fan-out bus).


