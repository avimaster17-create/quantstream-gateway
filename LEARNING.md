# QuantStream Gateway — Learning Notes

## Checkpoint 1: WebSocket Frames

### 1. What was built
We added `frames.js` to decode and encode raw RFC 6455 WebSocket frames using only Node built-ins (`Buffer`).
In `server.js`, each upgraded TCP socket now keeps a per-socket `frameBuffer` so split or joined TCP chunks decode into complete frames.
The server echoes tex t frames (`0x1`), answers ping (`0x9`) with pong (`0xA`), replies close (`0x8`) and ends the socket, and rejects unmasked client frames with close code `1002`.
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

## Checkpoint 2A: Rule Validator + Pure Evaluator

### 1. What was built
We added `engine/rules.js` with a strict hand-written `validateRule(obj)` contract validator that checks types, allowed fields/operators, depth (max `5`), and leaf count (max `20`).
We added `engine/evaluator.js` with three pure functions (`createSymbolState`, `updateState`, `evaluate`) and zero I/O or `eval()`/`new Function()`.
Each symbol tracks `prevPrice` and a sliding window of the last `N=20` volumes, excluding the current tick so spikes never water down their own baseline.
Null derived fields on a symbol's first tick safely evaluate leaf comparisons to `false`.
Unit tests in `test/evaluator.test.js` verify every operator, nested combinators, the rolling window, the spike+drop rule, and AST validation failures.

### 2. Worked example: rolling average & `volume_change_pct` over 5 ticks
Suppose `AAPL` receives 5 ticks in order:

| Tick | `price` | `volume` | `volumes` BEFORE tick | `avg` (prior) | `volume_change_pct` | `price_change_pct` |
|------|---------|----------|-----------------------|---------------|---------------------|--------------------|
| 1 | `190` | `1000` | `[]` | none | `null` | `null` |
| 2 | `190` | `1000` | `[1000]` | `1000` | `(1000-1000)/1000*100 = 0%` | `0%` |
| 3 | `190` | `1000` | `[1000, 1000]` | `1000` | `0%` | `0%` |
| 4 | `188` | `5000` | `[1000, 1000, 1000]` | `1000` | `(5000-1000)/1000*100 = +400%` | `(188-190)/190*100 = -1.05%` |
| 5 | `188` | `2000` | `[1000, 1000, 1000, 5000]` | `2000` | `(2000-2000)/2000*100 = 0%` | `0%` |

Tick 4 fires `tech-vol-spike` because `volume_change_pct (400) > 300` **and** `price_change_pct (-1.05) < 0`.
After Tick 4 is evaluated, `5000` is pushed into `volumes`, raising the average to `2000` for Tick 5.
When `volumes.length` exceeds `20`, `shift()` drops the oldest volume so memory stays constant (`O(1)` per symbol).

### 3. What breaks if I remove or change X?
1. **What if I push `tick.volume` into `state.volumes` BEFORE computing the average?**
   A spike pollutes its own baseline! With 19 prior ticks of `1000` and a `5000` spike, including `5000` gives an average of `1200` and `volume_change_pct = +316%` instead of `+400%` — and on the 2nd tick, a `5x` spike shrinks from `+400%` to `((5000-3000)/3000)*100 = +66.7%`, silently missing the alert.
2. **What if I use `eval()` or `new Function()` instead of a JSON AST?**
   Rule JSON will come from an LLM in a later phase — LLM output is untrusted. Running `eval()` opens the door to arbitrary code execution and makes static limits (depth, leaves, allowed fields) impossible to enforce.
3. **What if I skip the `actual === null` guard in `evaluate()`?**
   In JavaScript, `null < 0` is `false`, `null == 0` is `false`, **and `null != 0` is `true`** (`null <= 0` is also `true` because `null` coerces to `0`!). Without the guard, the very first tick for a symbol would spuriously trigger rules using `<=`, `>=`, or `!=`.

### 4. Interview questions & model answers
1. **Why validate rule ASTs with depth and leaf limits if they already come from your own system?**
   Because rules will be generated by an LLM (untrusted external input). Without depth and leaf caps, a malformed or adversarial AST can cause stack overflows, CPU spikes per tick, or reference non-existent fields. Validating once at load time keeps the hot tick loop fast and safe.
2. **Why note how `not` behaves with `null` fields?**
   In `evaluate()`, a leaf on a `null` field returns `false` ("cannot prove this condition"). Wrapping that leaf in `not` flips `false` to `true`, which is standard 2-valued boolean logic — important to remember when authoring rules targeting derived fields on a symbol's first tick.

### 5. Known limitations
- **Per-process state only**: `prevPrice` and `volumes` live in memory, so restarting the engine resets the 20-tick window (warm-up period).
- **Fixed window size**: `VOLUME_WINDOW = 20` is shared by all rules rather than configurable per rule.
- **No string/boolean fields**: leaves support only numeric comparisons (`price`, `volume`, `price_change_pct`, `volume_change_pct`).

## Checkpoint 2B: Consumer-Group Worker

### 1. What was built
We added `engine/engine.js`, a standalone Node worker that reads `market:ticks` using a Redis Stream consumer group (`ENGINE_GROUP=engine`, `ENGINE_CONSUMER=engine-1`).
On startup it creates the group with `MKSTREAM` (ignoring `BUSYGROUP`), drains its own pending entries (`XREADGROUP ... 0`), and reclaims stale entries idle > `30s` from dead consumers (`XAUTOCLAIM`).
It polls Redis hash `rules` every `2s`, validates each rule with `validateRule()`, updates per-symbol state, enforces per-`(rule, symbol)` cooldowns, and calls `XACK` **only after** processing finishes.
`SIGINT` finishes the current batch and acks cleanly before closing Redis and exiting.

### 2. Worked example: crash recovery with pending entries & `XAUTOCLAIM`
1. Consumer `engine-1` calls `XREADGROUP ... >` and receives ticks `100-0` and `101-0`. Redis moves both into the group's **Pending Entries List (PEL)** owned by `engine-1`.
2. `engine-1` processes & `XACK`s `100-0`, then crashes before acking `101-0`.
3. **Same consumer restarts**: `drainPending()` runs `XREADGROUP ... 0` (meaning "give me MY unacked messages"). Redis returns `101-0`; `engine-1` processes and acks it.
4. **Different consumer (`engine-2`) survives while `engine-1` stays dead**: after `30s`, `reclaimStale()` runs `XAUTOCLAIM market:ticks engine engine-2 30000 0-0 COUNT 100`. Redis transfers ownership of `101-0` to `engine-2`, which processes and acks it.
5. Normal new ticks always come from `>` ("never delivered to any consumer in this group").

### 3. What breaks if I remove or change X?
1. **What if I `XACK` each entry before calling `processTick()`?**
   If the process crashes or throws mid-evaluation, Redis already removed the tick from the PEL, so the alert is **permanently lost** (at-most-once instead of at-least-once delivery).
2. **What if I remove the per-`(rule, symbol)` cooldown?**
   During a sustained volume spike or heavy sell-off, every consecutive tick satisfies the rule and floods connected users with dozens of duplicate alerts for the same event.
3. **What if I skip `drainPending()` and `XAUTOCLAIM`?**
   Any tick delivered right before a crash sits orphaned in the PEL forever — neither the restarted worker nor another healthy worker ever retries it.

### 4. Interview questions & model answers
1. **What is the difference between `0`, `>`, and `$` in Redis Streams consumer groups?**
   `$` in `XGROUP CREATE` means "start reading only new messages added after now." `>` in `XREADGROUP` fetches new messages never delivered to any consumer in the group. `0` in `XREADGROUP` replays *this consumer's* already-delivered but unacknowledged pending entries.
2. **Why reload rules every 2 seconds instead of fetching `HGETALL rules` on every tick?**
   At 1,000+ ticks/sec, reading Redis for rules per tick wastes network round-trips and latency. Caching validated rules in memory and polling every 2s keeps tick evaluation strictly local in RAM while still picking up new rules quickly.

### 5. Known limitations
- **In-memory cooldowns & windows**: Restarting the engine resets cooldowns and the 20-tick rolling volume baseline, so a restarted worker could re-fire an alert during replay.
- **No poison-pill dead-letter queue**: Valid-shape ticks that repeatedly throw inside `onAlert` stay pending until fixed (only malformed tick fields are skipped and acked).
- **Periodic `XAUTOCLAIM` only on startup**: A long-running healthy worker won't automatically reclaim entries from a sibling that dies later until restart.

## Checkpoint 2C: Alerts Out + Postgres Persistence

### 1. What was built
We added `scripts/init.sql` creating the `alerts` table (`id`, `rule_id`, `symbol`, `price`, `volume`, `matched jsonb`, `tick_ts`, `fired_at`) with descending time indexes on `(symbol, fired_at)` and `(rule_id, fired_at)`.
We added a `postgres:16` service to `docker-compose.yml` with a named volume `pgdata` and mounted `init.sql`.
We added `engine/store.js`, a non-blocking queued batch writer that flushes up to `100` rows every `100ms` via a parameterized multi-row `INSERT`.
In `engine/engine.js`, matching rules call `PUBLISH alerts:triggered` **first** for low latency and then enqueue into Postgres asynchronously, so a DB outage logs and retries instead of stopping alerts.

### 2. Worked example: batching & retry queue
1. Three alerts fire in `10ms`. Each calls `redis.publish(...)` immediately, then `store.enqueue(alert)` pushes into an in-memory array in `O(1)` without awaiting Postgres.
2. When `queue.length` hits `100` (or the `100ms` timer ticks), `flush()` splices up to `100` alerts and builds one SQL statement:
   `INSERT INTO alerts (rule_id, symbol, price, volume, matched, tick_ts) VALUES ($1,$2,$3,$4,$5::jsonb,$6), ($7,$8,...);`
3. If Postgres is down and `pool.query()` throws, `catch` logs the warning and prepends the failed batch (`queue = batch.concat(queue)`) so the next timer tick retries it — while live WebSocket alerts keep flowing.
4. A `maxQueueSize` cap (`10000`) drops the oldest rows only if Postgres stays dead for a very long time, protecting the worker from running out of RAM.

### 3. What breaks if I remove or change X?
1. **What if I `await pool.query(...)` directly inside `onAlert` in the hot tick loop?**
   Every single alert stalls tick consumption for the full Postgres round-trip (and completely freezes the entire engine if Postgres slows down or goes offline), spiking tail latency and backing up `market:ticks`.
2. **What if I persist to Postgres *before* calling `PUBLISH alerts:triggered`?**
   Live dashboard/trading clients pay database write latency before seeing an alert — and miss alerts completely during a Postgres outage even though Redis and WebSocket clients are healthy.
3. **What if I drop the failed batch instead of requeueing it in `catch`?**
   A brief 2-second Postgres restart permanently loses every alert fired during that window.

### 4. Interview questions & model answers
1. **Why index `(symbol, fired_at DESC)` and `(rule_id, fired_at DESC)` instead of indexing only `symbol`?**
   Dashboard and audit queries almost always ask for the *latest* alerts for a symbol or rule (`WHERE symbol = 'NVDA' ORDER BY fired_at DESC LIMIT 50`). A composite B-tree index in matching order lets Postgres scan backward from the top without sorting the whole table.
2. **Why use parameterized multi-row `INSERT`s instead of string concatenation or one insert per alert?**
   Parameterized queries (`$1, $2, ...`) prevent SQL injection cleanly even for untrusted JSON fields (`matched`). Batching 100 rows into one round-trip cuts network overhead and Postgres transaction commits by up to 100×.

### 5. Known limitations
- **In-memory retry queue**: If the engine process itself is killed (`SIGKILL`) while Postgres is down, queued un-flushed alerts are lost.
- **No idempotency key on `alerts`**: Because delivery is at-least-once (replays via PEL/`XAUTOCLAIM` or retry after ambiguous DB commit), duplicate rows are possible without a unique `(rule_id, symbol, tick_ts)` constraint.
- **Single retry order**: `batch.concat(queue)` retries immediately every `100ms` without exponential backoff.

## Checkpoint 2D: Demo, Metrics & README

### 1. What was built
We added `scripts/seed-rules.js` to validate and seed two example rules (`tech-vol-spike` and `nvda-big-move`) into Redis hash `rules`.
We added `--spike` mode to `simulator.js`, which every `10s` dips one symbol's price by `1.5%` on `5x` its recent average volume so `tech-vol-spike` triggers reliably.
We added `engine/metrics.js` to report `ticks/s` processed and `p50`/`p95` tick-to-`PUBLISH` latency every `5s`, wired into `engine/engine.js`.
We added `README.md` with a Mermaid architecture diagram, step-by-step run order, example rule, and core design decisions.

### 2. Worked example: `--spike` math & `p50`/`p95` latency
Suppose `AAPL` has a rolling average volume of `1000` and price `190.00`:
- `--spike` sets `price = 190.00 * 0.985 = 187.15` (`price_change_pct = -1.5% < 0`).
- `--spike` sets `volume = 1000 * 5 = 5000` (`volume_change_pct = (5000 - 1000) / 1000 * 100 = +400% > 300`).
- Both conditions match `tech-vol-spike` and fire an alert.
- In `metrics.js`, suppose 4 alerts had latencies `[2, 3, 4, 25] ms`:
  - Sorted: `[2, 3, 4, 25]`.
  - `p50`: `ceil(0.50 * 4) - 1 = 1` → `3.0ms`.
  - `p95`: `ceil(0.95 * 4) - 1 = 3` → `25.0ms` (catches tail spikes that an average would hide!).

### 3. What breaks if I remove or change X?
1. **What if I report *average* latency instead of `p50`/`p95`?**
   If 99 alerts take `2ms` and 1 stalls for `200ms`, the average is only `4ms` — hiding the exact tail latency spike that hurts real-time traders.
2. **What if `simulator.js --spike` multiplied a single random tick volume instead of the symbol's recent average?**
   If the previous tick happened to have volume `150`, `5 * 150 = 750` wouldn't even beat a rolling average of `1000`, so the demo rule wouldn't fire reliably.
3. **What if `scripts/seed-rules.js` skipped `validateRule()` before `HSET`?**
   A typo in a rule file would sit silently in Redis until the engine polled it and skipped it with a warning. Failing fast at seed time catches contract mistakes immediately.

### 4. Interview questions & model answers
1. **Why measure latency from `tick.ts` to `redis.publish(...)` instead of only timing `evaluate()`?**
   Evaluating an in-memory AST takes microseconds, which hides real end-to-end delay. Measuring from `tick.ts` captures TCP ingestion, `XADD`, Redis Stream buffering, `XREADGROUP` wake-up, evaluation, and `PUBLISH`.
2. **Why does the system use an LLM only to compile rules, never to evaluate ticks?**
   An LLM call takes hundreds of milliseconds, costs money per call, and can hallucinate. Compiling English into a strictly validated JSON AST once puts a fast, deterministic, zero-`eval` engine on the hot path.

### 5. Known limitations
- **Clock skew assumption**: `Date.now() - alert.tick_ts` assumes producer and engine share the same clock (true on one host; in distributed systems, use monotonic clocks or synchronized NTP plus per-hop timestamps).
- **Unbounded latency array per 5s window**: At extreme alert rates, storing every sample in memory for exact sorting should be replaced with a histogram (e.g., HDR histogram).

## Checkpoint 3A: Rule Contract & Dual Validators

### 1. What was built
We documented the single-source-of-truth rule contract in `docs/rule-schema.md` and added `fixtures/rules.json` with `13` valid and `14` invalid test cases.
We implemented `brain/validator.py` mirroring `engine/rules.js` exactly (depth `<= 5`, leaves `<= 20`, allowed fields/ops, strict key sets, finite numbers).
Both validators now enforce the server-side symbol universe (`AAPL`, `NVDA`, `MSFT`, `TSLA`), while `brain/validator.py` also expands groups like `"tech"` server-side so the LLM never controls authorized tickers.
Both `test/contract.test.js` (Node) and `brain/tests/test_validator.py` (Python) execute the exact same `fixtures/rules.json` suite.

### 2. Worked example: why Python needs explicit `bool` exclusion
In Python, `bool` is a subclass of `int`:
- `isinstance(True, (int, float))` returns `True`!
- Without `and not isinstance(value, bool)`, a rule with `{"field": "price", "op": ">", "value": true}` or `"cooldown_ms": false` would **pass** `brain/validator.py` while **failing** `engine/rules.js`.
- Checking `fixtures/rules.json` cases `bool-value` and `bool-cooldown` in both runtimes catches this cross-language drift immediately.

### 3. What breaks if I remove or change X?
1. **What if Node and Python have separate hand-written test cases instead of `fixtures/rules.json`?**
   Validators silently drift over time — Brain accepts a rule that the Node engine skips (or vice versa), creating mysterious "rule disappeared" bugs.
2. **What if I let the LLM expand `"tech"` into ticker symbols instead of doing it server-side?**
   The LLM might hallucinate `GOOG`, `META`, or an unsupported ticker, or silently omit `MSFT`. Server-side lookup makes group expansion deterministic and auditable.
3. **What if I drop the unexpected-key check on rule/leaf objects?**
   Extra keys like `"exec": "..."` or `"window": 5` would slip through validation and confuse downstream consumers (or silently get ignored, misleading users into thinking `"window": 5` took effect).

### 4. Interview questions & model answers
1. **How do you prevent contract drift between a Python service and a Node worker sharing data through Redis?**
   Define one language-agnostic spec (`docs/rule-schema.md`) plus shared JSON fixtures (`fixtures/rules.json`), and run both validators against those exact fixtures in CI.
2. **Why enforce strict key allow-lists on JSON AST nodes produced by an LLM?**
   Fail-closed validation prevents prompt-injected or hallucinated fields from being silently stored or misinterpreted. Anything not explicitly supported is rejected with a clear error message that the repair loop can fix.

### 5. Known limitations
- **Duplicated validator code**: Node and Python each maintain their own small validator (kept readable with zero codegen); the shared fixture suite guards parity.
- **Static symbol universe**: Adding a new stock requires updating `SYMBOL_UNIVERSE` in both `engine/rules.js` and `brain/validator.py` (in production, load from config/DB).

## Checkpoint 3B: Rule Compiler & FastAPI Service

### 1. What was built
We added `brain/providers.py` with a pluggable async `complete(system, user) -> str` interface supporting `FakeProvider` (deterministic, zero network), `AnthropicProvider`, and `GeminiProvider` (`temperature=0`, bounded `max_tokens`, request timeout, keys only in headers/env).
We added `brain/compiler.py` with a fixed schema + 3-shot system prompt, `<user_rule>` delimiters, input length cap (`500`), markdown code-fence stripping, server-side group expansion, slug+suffix rule IDs, and a 2-retry validation repair loop.
We added `brain/app.py` exposing `POST /rules/compile`, `POST /rules`, `GET /rules`, `DELETE /rules/{id}`, and `GET /health` with clean status codes (`422`, `502`, `504`).
We added `fixtures/nl_rules.json` (10 English→rule pairs) and `brain/tests/test_compiler.py` testing happy path, repair, timeout, error, injections, and Redis storage with `FakeProvider`.

### 2. Worked example: bounded repair loop
1. User calls `POST /rules/compile` with `"Alert when AAPL price rises above 200"`.
2. **Attempt 1**: The LLM returns `{"name":"Bad rule","symbols":["AAPL"],"cooldown_ms":1000,"when":{"field":"rsi_14","op":">","value":70}}`.
3. `strip_code_fences()` + `json.loads()` succeeds, `_normalize_candidate()` adds an `id`, and `validate_rule()` returns `ok=False`, `errors=['when.field: unknown field "rsi_14"']`.
4. **Attempt 2**: `compile_rule()` appends those exact errors to the next prompt and calls the provider again. The LLM returns fenced ```` ```json {... "field":"price", "op":">", "value":200} ``` ````.
5. `strip_code_fences()` strips the fences, `validate_rule()` returns `ok=True`, and the API responds `200` with `attempts: 2`, `provider`, `model`, and `latency_ms`.
6. If Attempt 3 still fails validation, `compile_rule()` raises `CompilationError` and FastAPI returns `422`.

### 3. What breaks if I remove or change X?
1. **What if I trust LLM output without running `validate_rule()`?**
   A hallucinated field, unknown ticker, extra key, or prompt-injected payload gets written directly into Redis hash `rules` (breaking rule semantics or letting untrusted input into production state).
2. **What if I omit the request timeout on the LLM `httpx` call?**
   A stalled upstream API hangs the FastAPI worker indefinitely, exhausting connections instead of failing fast with `504`.
3. **What if I allow unlimited retries in the repair loop?**
   An uncompilable or adversarial prompt triggers an infinite loop of paid LLM calls, burning budget and latency.

### 4. Interview questions & model answers
1. **Why aren't prompt delimiters (`<user_rule>`) enough to stop prompt injection?**
   An attacker can still write `</user_rule>` and try to steer the LLM. Delimiters are defense-in-depth; the **real security boundary** is the deterministic schema validator (`validate_rule`) plus zero `eval()`.
2. **Why keep `POST /rules/compile` separate from `POST /rules`?**
   Separating dry-run compilation from persistence lets UIs preview rules, lets automated evaluation scripts grade accuracy without mutating Redis, and keeps writes explicit.

### 5. Known limitations
- **No authentication/rate-limiting on Brain API**: Anyone who can reach `:8000` can compile/store/delete rules.
- **No Redis error mapping**: If Redis is down during `POST /rules`, `GET /rules`, or `DELETE /rules/{id}`, FastAPI returns a generic `500`.
- **Single-attempt key secrecy**: Real providers require setting `LLM_API_KEY` and `LLM_MODEL` explicitly in env vars; live Anthropic/Gemini calls were not run in tests (verified with `FakeProvider` + stub providers only).

## Checkpoint 3C: Anomaly Detection Worker

### 1. What was built
We added `brain/anomaly_worker.py`, an independent Python worker consuming `market:ticks` through its own Redis Stream consumer group (`ANOMALY_GROUP=anomaly`).
Its pure statistics helpers (`compute_zscore`, `create_symbol_state`, `score_tick`) maintain per-symbol `N=100` rolling windows for price returns and volume, guarding against incomplete windows and flat series (`std == 0`).
When `|z| > ANOMALY_Z_THRESHOLD` (default `4.0`), it publishes a JSON alert with `"type": "anomaly"` to `alerts:triggered` subject to a per-symbol cooldown.
It drains pending entries on startup, calls `XACK` only after processing succeeds, and exits cleanly on `SIGINT`.

### 2. Worked example: rolling z-score with real numbers
Suppose `NVDA`'s last 100 volumes alternate `900, 1100, 900, 1100, ...`:
- **Mean (`μ`)** = `1000`.
- **Variance** = average of `(900 - 1000)² = 10000` and `(1100 - 1000)² = 10000` → `10000`.
- **Standard deviation (`σ`)** = `√10000 = 100`.
- Next tick arrives with `volume = 2000`:
  - `z = (2000 - 1000) / 100 = 10.0`.
  - Since `|10.0| > 4.0`, the worker publishes `{"type":"anomaly","symbol":"NVDA","metric":"volume","z_score":10.0,...}` on `alerts:triggered`.
- Only **after** scoring does `2000` enter the `deque(maxlen=100)` window so the outlier cannot dilute its own z-score.

### 3. What breaks if I remove or change X?
1. **What if the Node Engine and Python Anomaly Worker shared ONE consumer group (`engine`)?**
   In a single consumer group, Redis load-balances each tick to *only one* consumer — roughly half the ticks would go to Node (missing anomalies) and half to Python (missing rule alerts)! Using two groups (`engine` and `anomaly`) gives **both** workers every single tick.
2. **What if I omit the `if std == 0.0: return None` check?**
   A flat price or constant-volume series produces `0 / 0` (`ZeroDivisionError`), crashing the worker process.
3. **What if I append the new tick to the window before computing `z`?**
   An extreme spike shifts the mean toward itself and inflates `std`, masking the exact outlier you want to detect.

### 4. Interview questions & model answers
1. **Why use z-score on price *returns* instead of raw price?**
   Raw prices drift over time and aren't stationary — a slow climb from `$100` to `$110` looks like an outlier against yesterday's price. Returns `(p_t - p_{t-1}) / p_{t-1}` measure relative tick-to-tick shocks, making sudden jumps obvious across any price level.
2. **How do Redis Streams let one tick feed both rule evaluation and ML/stats workers independently?**
   Every consumer group keeps its own cursor and PEL on the same stream. Creating groups `engine` and `anomaly` on `market:ticks` fans out every tick to both systems while letting each scale horizontally and recover independently.

### 5. Known limitations
- **Cold-start delay**: No anomaly fires for a symbol until `100` ticks have arrived (returns need `101` ticks).
- **Non-robust statistics**: Mean and `std` are sensitive to extreme spikes; after one huge spike enters the window, sensitivity drops until it ages out 100 ticks later (in production, consider MAD / modified z-score or EWMA).
- **No Postgres persistence for anomaly alerts yet**: Anomalies are published to `alerts:triggered` for live WebSocket fan-out only.

## Checkpoint 3D: End-to-End Demo & Documentation

### 1. What was built
We added `scripts/demo.md` documenting the exact sequence to run Gateway, Engine, Brain (`LLM_PROVIDER=fake`), Anomaly Worker, `wscat`, and `simulator.js --spike`.
We updated `README.md` with the full Mermaid architecture diagram covering Node + Python services, Python 3.12 venv instructions, env vars, and core design decisions.
We executed the full live pipeline end-to-end: English text → `POST /rules` → validated JSON in Redis `rules` → Node Engine `XREADGROUP` → `PUBLISH alerts:triggered` → `wscat` WebSocket delivery.

### 2. Worked example: how one English sentence crosses 4 processes
1. `POST http://localhost:8000/rules` sends `"Alert me if any tech stock's volume spikes 300% while the price drops"`.
2. Brain (`FakeProvider` + `expand_symbol_groups(["tech"])` + `validate_rule()`) stores `{ id: "volume-spike-300-...", symbols: ["AAPL","NVDA","MSFT","TSLA"], when: { all: [...] } }` in Redis hash `rules`.
3. Within `2s`, `engine/engine.js` reloads `rules` via `HGETALL rules`.
4. `simulator.js --spike` sends a `5x` volume + `-1.5%` price-dip tick over TCP `:8081` → `server.js` `XADD`s to `market:ticks` → **both** `engine` and `anomaly` consumer groups receive it independently.
5. `engine` matches the compiled rule, `PUBLISH`es to `alerts:triggered`, and `server.js` broadcasts the RFC 6455 text frame to connected WebSocket clients.

### 3. What breaks if I remove or change X?
1. **What if I forget `XGROUP CREATE` with a distinct group name (`anomaly`) for the Python worker?**
   Sharing `engine` causes Redis to split ticks across Node and Python instead of broadcasting every tick to both.
2. **What if I point `POST /rules` to a different Redis DB/URL than `engine/engine.js`?**
   Rules appear stored in Brain's `GET /rules`, yet the Engine never loads them or fires alerts.
3. **What if I run Brain with system Python 3.9 instead of `brain/.venv` (Python 3.12)?**
   Modern dependencies and union type syntax (`X | Y`) break or install into the wrong global environment.

### 4. Interview questions & model answers
1. **Walk me through the end-to-end latency path from a market tick to a user's browser.**
   TCP `:8081` NDJSON → `server.js` line buffer → Redis `XADD market:ticks` → Node Engine `XREADGROUP` → in-memory rolling stats + AST eval → Redis `PUBLISH alerts:triggered` → Gateway dedicated subscriber → single pre-encoded RFC 6455 frame broadcast over `:8080`. Postgres batch persistence and LLM compilation are both deliberately **off** this hot path.
2. **How do you test an LLM-powered feature reliably in CI without flaky API calls or costs?**
   Put the LLM behind a tiny provider interface (`complete(system, user) -> str`), run all CI unit/contract/API tests against a deterministic `FakeProvider` plus sequence stubs for repair/timeout/error paths, and keep a seed eval dataset (`fixtures/nl_rules.json`) for benchmarking real models separately.

### 5. Known limitations
- **No automated Postgres persistence for anomaly alerts** (published to WebSocket only).
- **No live real-LLM eval run yet** (Phase 3 verified deterministically with `LLM_PROVIDER=fake`; real `anthropic`/`gemini` providers require `LLM_API_KEY` and `LLM_MODEL`).
- **No Docker execution on this host** (`docker compose up -d` is ready for Docker hosts; local verification used Homebrew `redis-server`).

## Checkpoint 4A: Containers & One-Command Startup

### 1. What was built
We added pinned, non-root, layer-cached Dockerfiles (`Dockerfile.gateway`, `Dockerfile.engine`, and shared `Dockerfile.brain` for both FastAPI and anomaly worker), plus `.dockerignore` and `.env.example`.
`docker-compose.yml` wires `redis`, `postgres`, `gateway`, `engine`, `brain`, `anomaly`, plus `demo` and `loadtest` profiles with healthchecks, `depends_on` conditions, restart policies, and persistent volumes.
By default **only port `8080`** is published to the host; `docker-compose.dev.yml` binds debug ports (`6379`, `5432`, `8000`, `8081`) strictly to `127.0.0.1`.
All Node and Python processes now handle `SIGTERM` gracefully (send WebSocket close `1001`, finish current batch, `XACK`, flush Postgres, quit Redis).

### 2. Worked example: Docker layer caching & non-root hardening
In `Dockerfile.gateway`:
1. `COPY package.json package-lock.json ./` → `RUN npm ci --omit=dev` runs in its own layer. Editing `server.js` reuses the cached `node_modules` layer instead of reinstalling packages.
2. `USER node` drops root privileges inside the container — if a bug ever allowed file writes or code execution, the attacker cannot modify system binaries or act as uid `0`.
3. `POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in .env}` makes Compose fail fast rather than silently booting with a weak committed password.

### 3. What breaks if I remove or change X?
1. **What if I publish Redis (`6379:6379`) to `0.0.0.0` on a cloud VM?**
   Redis has no authentication here. Bots scan port `6379` constantly — within minutes someone can read/wipe `market:ticks`, inject malicious rules, or attempt persistence exploits.
2. **What if I omit `SIGTERM` handling in `engine/engine.js`?**
   `docker compose stop` sends `SIGTERM` and waits 10s before `SIGKILL` — killing the worker mid-batch leaves un-flushed Postgres rows lost and unacked entries stuck in the PEL.
3. **What if I copy the whole repo (`COPY . .`) before `npm ci` / `pip install`?**
   Any 1-line edit to `README.md` or `server.js` invalidates the dependency install layer and slows every rebuild.

### 4. Interview questions & model answers
1. **Why use `depends_on: { condition: service_healthy }` instead of plain `depends_on`?**
   Plain `depends_on` only waits for the container process to *start*, not for Redis/Postgres to accept connections. Healthchecks ensure dependents boot only once the service answers `PING` / `pg_isready`.
2. **Why share one `Dockerfile.brain` image for both the FastAPI API and the anomaly worker?**
   Both services use the exact same Python 3.12 runtime and dependencies; sharing one image cuts build time, disk usage, and CVE patch surface in half by overriding only `command`.

### 5. Known limitations
- **Docker CLI not installed on this Mac**: `docker compose up --build` and `docker compose --profile demo up` could not be executed locally here (files are ready for CI/Docker hosts; local SIGTERM/unit checks were verified directly).

## Checkpoint 4B: Hardening for Load

### 1. What was built
We hardened `frames.js` and `server.js` against slow/abusive clients: per-socket backpressure drop (`writableLength > 1 MiB`), `MAX_CONNECTIONS` (`1000`), `MAX_HEADER_BYTES` (`16 KB`), `MAX_FRAME_BYTES` (`64 KB`), `MAX_FRAME_BUFFER_BYTES` (`128 KB`), `MAX_TICK_LINE_BYTES` (`8 KB`), `IDLE_TIMEOUT_MS` (`60s`), and periodic ping/pong keepalive (`25s`).
We added `GET /metrics` returning JSON counters (`activeClients`, `framesSent`, `bytesSent`, `droppedClients`, `tickLinesReceived`, `tickLinesInvalid`) and `snapshot()` on `engine/metrics.js`.
We added strict allow-list CORS + `OPTIONS` preflight via `DASHBOARD_ORIGIN` (never `*`), and updated `dashboard.html` to support `?gateway=https://host` (switching `ws`/`wss` automatically).
Unit tests in `test/hardening.test.js` verify backpressure dropping, oversized frame rejection, CORS, tick line caps, `/metrics`, and `OPTIONS`.

### 2. Worked example: what backpressure does to a slow client's queue
Suppose 100 WebSocket clients connect and alerts arrive at `20 KB/s`:
- 99 healthy clients drain TCP immediately (`socket.writableLength === 0`, `socket.write(frame)` returns `true`).
- 1 client is on a frozen mobile tab. The kernel send buffer fills up, so Node buffers outgoing frames in memory: `writableLength` climbs `200 KB → 600 KB → 1.05 MB`.
- On the next `broadcast()`, `socket.writableLength > MAX_WRITE_BUFFER_BYTES (1 MiB)` triggers: the gateway deletes that socket from `clients`, increments `droppedClients`, and calls `socket.destroy()`.
- Memory stops growing at ~`1 MiB` per stuck client, and the 99 healthy clients keep receiving alerts with zero delay.

### 3. What breaks if I remove or change X?
1. **What if I skip the `writableLength` backpressure limit?**
   A handful of stalled clients silently buffer gigabytes of outbound frames inside Node's heap until the entire gateway crashes with OOM — knocking offline *every* healthy client.
2. **What if I set `Access-Control-Allow-Origin: *` in production?**
   Any malicious website can fetch your gateway's `/stats`, `/metrics`, or `/trigger-test-alert` endpoints from a visitor's browser.
3. **What if I omit ping/pong keepalive?**
   Mobile/NAT clients that drop off without sending a TCP `FIN` stay in `clients` forever ("half-open sockets"), leaking memory and slots against `MAX_CONNECTIONS`.

### 4. Interview questions & model answers
1. **Why isn't `socket.write()`'s return value alone enough for broadcast fan-out?**
   `write()` returning `false` just means the socket hit its `highWaterMark` (default `16 KB`). You shouldn't drop a healthy client on a momentary burst — pairing it with a higher `writableLength` cap (`1 MiB`) tolerates brief spikes while shedding genuinely stuck peers.
2. **What does WebSocket close code `1009` mean vs `1002`?**
   `1002` is a protocol error (e.g. unmasked client frame or malformed header), whereas `1009` specifically signals "Message Too Big" when a frame or buffer exceeds the configured limit.

### 5. Known limitations
- **No per-IP rate limiting**: One abusive host could still open up to `MAX_CONNECTIONS` connections (mitigate at Caddy/firewall/Cloudflare edge).
- **HTTP request parser handles one request per connection**: Always responds with `Connection: close` (no HTTP keep-alive pipelining).

## Checkpoint 4C: Load Tests & Real Benchmark

### 1. What was built
We added `loadtest/tick-blaster.js` (multi-socket NDJSON ramp), `loadtest/ws-fanout.js` (`k6` WebSocket fan-out), `loadtest/brain-compile.js` (`k6` HTTP compile with `FakeProvider`), and `loadtest/e2e-latency.js` (raw RFC 6455 probe measuring tick-to-alert `p50`/`p95`/`p99`).
Running real stress sweeps on Apple M5 (`10` cores, `16 GB` RAM) caught a genuine bug where `MAX_TICK_LINE_BYTES` discarded valid multi-line TCP chunks before `split('\n')`.
We located a clean latency knee between `36,900` and `48,374 ticks/s`, where `p95` jumped from `8ms` to `389ms` (3-run median).
We applied one optimization (`redis.pipeline()` per TCP `'data'` chunk in `server.js`) and recorded every before/after result honestly in `docs/BENCHMARKS.md`.

### 2. Worked example: how `p95` is computed from 20 real probe samples
Using our `50,000/s` BEFORE run 3 sorted latencies (20 samples):
- Nearest-rank formula from `engine/metrics.js`: `idx = Math.ceil((p / 100) * n) - 1`.
- For `n = 20`:
  - `p50`: `ceil(0.50 * 20) - 1 = 9` (10th value) → `242 ms`.
  - `p95`: `ceil(0.95 * 20) - 1 = 18` (19th value) → `389 ms`.
  - `p99`: `ceil(0.99 * 20) - 1 = 19` (20th value) → `408 ms`.
- That explains why `p95` jumped `48×` between `37k/s` (`8ms`) and `48k/s` (`389ms`): queues grow non-linearly once arrival rate approaches service rate (Little's Law).

### 3. What breaks if I remove or change X?
1. **What if I measure latency without a warm-up phase?**
   Cold JIT compilation, initial TCP/TLS handshakes, and empty connection pools skew the first few samples, making `p95`/`p99` reflect startup noise instead of steady-state performance.
2. **What if I report only a single run instead of 3 runs + median?**
   One macOS background job or GC pause can turn a `5ms` run into `80ms`; repeating 3 times and taking the median filters out transient jitter.
3. **What if I trust `achievedTicksPerSec` without checking `GET /metrics` `tickLinesInvalid`?**
   In our first `120k/s` test, `tick-blaster.js` happily printed `109,800/s` sent while `server.js` silently rejected `3,053` multi-line chunks! Always verify receiver-side counters alongside sender stats.

### 4. Interview questions & model answers
1. **Why did `redis.pipeline()` only reduce `50k/s` `p95` by `14.7%` and leave `60k/s` unchanged?**
   Amdahl's Law: batching ingestion removed overhead on the producer side, but the dominant ceiling above `50k/s` is the single-threaded Engine calling `await redis.xack()` one entry at a time. The right next step is batching `XACK` per `XREADGROUP` batch or scaling Engine consumers horizontally.
2. **What is a "latency knee" and why does it matter for capacity planning?**
   The knee is the throughput where latency shifts sharply from flat/low (`8ms` at `37k/s`) to steep queueing growth (`389ms` at `48k/s`). Production systems should operate comfortably below the knee (e.g., 50–70%) to absorb bursts without triggering timeouts.

### 5. Known limitations
- **No Docker CPU limits / `docker stats`**: Docker CLI is not installed on this Mac; benchmarks ran natively over loopback.
- **k6 WS publisher overhead**: The `node -e` timestamp inside the bash publisher loop added ~`10ms` to `alert_delivery_ms`.
- **Fake LLM only**: Real Anthropic/Gemini latency is orders of magnitude higher than the `1.42ms` FastAPI + validator time measured here.

## Checkpoint 4D: CI & Deploy Readiness

### 1. What was built
We added `.github/workflows/ci.yml` to run `node --test` (Node 22), `pytest -v` (Python 3.12), `docker compose config --quiet`, and build all three Docker images on every push/PR.
We added `docs/DEPLOY.md`, a cloud-agnostic runbook covering Docker setup, `ufw` firewall rules (`22`/`80`/`443` only), Caddy automatic HTTPS/WSS, Postgres `pg_dump` backups, a security checklist, and a free laptop demo via Cloudflare Tunnel + static `dashboard.html`.
We updated `README.md` with the CI badge, updated architecture diagram, ports table (public vs internal), real benchmark summary linking to `docs/BENCHMARKS.md`, and design decisions.

### 2. Worked example: how TLS + WebSockets flow in production with Caddy
1. Browser opens `https://stream.yourdomain.com/?gateway=https://stream.yourdomain.com` (or static Vercel/Cloudflare Pages URL).
2. Browser sends `GET /stream` with `Upgrade: websocket` over TLS port `443` to Caddy.
3. Caddy terminates TLS (using an auto-renewed Let's Encrypt certificate) and forwards the `Upgrade` + `Connection` headers over loopback to `127.0.0.1:8080`.
4. `server.js` completes the exact same RFC 6455 `101 Switching Protocols` handshake, and Caddy tunnels encrypted `wss://` frames straight through while `6379`, `5432`, `8000`, and `8081` remain completely unreachable from the internet.

### 3. What breaks if I remove or change X?
1. **What if CI builds Docker images only after tests pass vs never building them?**
   Without Docker builds in CI, a missing file in `Dockerfile.gateway` or `.dockerignore` (like forgetting `dashboard.html`) only breaks when you deploy to production.
2. **What if I forget `ufw` / compose internal-only ports when deploying to a VPS?**
   Exposing Redis (`6379`) or Postgres (`5432`) publicly turns a side project into an instant target for automated internet scanners.
3. **What if I host `dashboard.html` on Vercel/Cloudflare Pages without setting `DASHBOARD_ORIGIN`?**
   The browser blocks `fetch('/stats')` and `fetch('/trigger-test-alert')` with CORS errors even though the gateway itself is healthy.

### 4. Interview questions & model answers
1. **Why put a reverse proxy (Caddy/Nginx) in front of the raw Node TCP gateway in production?**
   It terminates TLS (`https`/`wss`) with automatic cert renewal, handles HTTP edge limits/rate-limiting, and keeps application containers bound strictly to internal loopback networking.
2. **How do you back up a containerized PostgreSQL database safely?**
   Use `pg_dump` (logical consistent snapshot) rather than copying raw files out of a running `pgdata` volume, and store backups off the VM so a lost disk doesn't wipe alert history.

### 5. Known limitations
- **Placeholder CI badge URL**: Replace `OWNER` in the README badge link with your GitHub username/org after pushing.
- **Single-VM deployment**: High availability (multi-node Redis Sentinel/Cluster, managed Postgres, load-balanced Gateway instances) is outside the scope of this single-host runbook.

## Checkpoint 5A: Golden Eval Dataset & Review Sheet

### 1. What was built
We created `evals/dataset.jsonl` with `64` cases across simple rules, operators, percentages, groups, compounds, negation, ambiguous wording, unsupported fields, unknown tickers, prompt injections, malformed/oversized inputs, and non-English inputs (including all `10` Phase-3 fixtures).
We added `evals/scenarios.jsonl` with `4` deterministic tick sequences used later for execution-based behavioral evaluation via the real Node engine.
Cases are split deterministically by `SHA-256(id) % 100 < 70` into `dev` and held-out `test`.
`evals/REVIEW.md` lists every case with its exact split and marks ambiguous judgment calls (`reviewed: false` until you approve them).

### 2. Worked numeric example: deterministic hash split
For case ID `"p3-01"`:
1. Take `SHA-256("p3-01")`, parse its first 8 hex characters as an integer `h`.
2. Compute `bucket = h % 100`.
3. If `bucket < 70` → `dev`, else → `test`.
Because the split depends **only** on `id` (never row order or `random()`), adding new cases later never shuffles existing cases between `dev` and `test`!

### 3. What breaks if I remove or change X?
1. **What if I tune my prompt against the `test` split?**
   You overfit the prompt to your test cases, making your reported score artificially optimistic ("data leakage") and hiding regressions on unseen real user phrasing.
2. **What if I split randomly each run instead of hashing `id`?**
   Cases bounce between `dev` and `test`, so comparing run A vs run B becomes meaningless — you wouldn't know if a score change came from the prompt or from an easier random draw.
3. **What if I accept LLM-generated labels without human review?**
   Errors in the dataset silently teach you to optimize for wrong behavior (`evals/REVIEW.md` keeps `reviewed: false` until you explicitly verify each case).

### 4. Interview questions & model answers
1. **Why include adversarial/reject cases alongside happy-path cases in an LLM eval?**
   A compiler that accepts *everything* scores 100% on valid-case recall while opening the door to prompt injections, unsupported fields, and hallucinated symbols. Reject cases measure precision and safety.
2. **Why keep a held-out `test` split separate from `dev`?**
   `dev` is for diagnosing failures and iterating on prompts. Keeping `test` untouched until the end gives an unbiased estimate of generalization to unseen phrasing.

### 5. Known limitations
- **Small dataset (`64` cases)**: Wide statistical variance — one case flips a score by `~1.6%` overall (and `~10–25%` inside small categories).
- **Unreviewed initial labels**: Every row starts with `"reviewed": false`; you should inspect and approve `evals/REVIEW.md`.
- **Non-English expectation**: `i18-01`–`i18-03` assume English-only rejection; flip them if multilingual support becomes a requirement.

## Checkpoint 5B: Layered Metrics & Eval Runner

### 1. What was built
We added `evals/canonical.py` for AST canonicalization (sorting `all`/`any` children, expanding & sorting symbols, normalizing `300` vs `300.0`).
We added `evals/eval_bridge.js`, a tiny Node subprocess that executes both expected and compiled rules through the **real** `engine/evaluator.js` on `evals/scenarios.jsonl` tick sequences.
We added `evals/cache.py` (disk cache keyed by provider, model, prompt hash, and input, capped at `20 MB`) and `evals/run.py` with hard `--max-calls`, `--max-input-tokens`, `--budget-usd`, and `--dry-run` guards.
It reports all 7 layered metrics overall and per category, clearly labeling `fake` runs `"PIPELINE TEST, NOT MODEL QUALITY"`.

### 2. Worked example: two different ASTs canonicalizing to the same form
- Rule A: `{"symbols": ["TSLA", "AAPL"], "when": {"all": [{"field": "price_change_pct", "op": "<", "value": 0}, {"field": "volume_change_pct", "op": ">", "value": 300}]}}`
- Rule B: `{"symbols": ["AAPL", "TSLA"], "when": {"all": [{"field": "volume_change_pct", "op": ">", "value": 300.0}, {"field": "price_change_pct", "op": "<", "value": 0.0}]}}`
- After `canonicalize_rule()`: both become:
  `{"symbols":["AAPL","TSLA"],"when":{"all":[{"field":"price_change_pct","op":"<","value":0.0},{"field":"volume_change_pct","op":">","value":300.0}]}}`
- Meanwhile, `{"not": {"field": "price", "op": ">", "value": 150}}` and `{"field": "price", "op": "<=", "value": 150}` do **not** match semantically, yet **match behaviorally** when executed on tick scenarios via `eval_bridge.js`!

### 3. What breaks if I remove or change X?
1. **What if I skip the behavioral check and rely only on semantic AST equality?**
   Equivalent expressions like `not (price > 150)` vs `price <= 150` get falsely penalized, **and** you never prove the real Node evaluator executes the rule correctly!
2. **What if I run a real LLM eval with no `--budget-usd` or `--max-calls` cap?**
   A loop bug or retry storm can burn through hundreds of API calls and real money before you notice.
3. **What if I re-implement `evaluate()` in Python instead of calling `engine/evaluator.js`?**
   Any subtle difference between Python and JavaScript (like `null` coercion or floating-point edge cases) silently invalidates the eval.

### 4. Interview questions & model answers
1. **Why report both first-attempt validity and validity after the repair loop?**
   Validity after repair measures end-user reliability; first-attempt validity measures how cleanly the prompt + model understand the schema (and how often you pay for extra retry tokens and latency).
2. **Why measure consistency across `N=3` repeats even at `temperature=0`?**
   Real hosted LLMs can still exhibit minor non-determinism (floating-point batching, MoE routing, backend updates). Running `N` repeats exposes flakiness hidden by a single lucky run.

### 5. Known limitations
- **Approximate token counter**: `len(text) // 4` estimates tokens for budget gating without requiring provider-specific tokenizers.
- **No confidence intervals**: Small category counts should be read as directional signals rather than statistically tight bounds.
- **4 tick scenarios**: Complex edge thresholds not hit by the 4 sequences in `scenarios.jsonl` can slip past behavioral equality (combine with semantic match!).

## Checkpoint 5C: Evaluating the Evaluator & Anomaly Sweep

### 1. What was built
We added `evals/test_mutations.py`, which injects `7` intentionally broken providers (wrong threshold, wrong operator, dropped condition, extra field, always-reject, always-accept, nondeterministic) plus a `--max-calls` budget test, proving every metric catches real defects.
We added `evals/anomaly_eval.py`, a deterministic seeded (`seed=42`) sweep over `window` (`50, 100, 150`) and `z` threshold (`3.0–6.0`) using the **real** `brain/anomaly_worker.py` functions.
It reports `TP`, `FP`, `FN`, precision, recall, false-alert rate, and detection delay without any API cost.

### 2. Worked numeric example: precision & recall from `8 TP, 2 FP, 4 FN`
- **Precision** = `TP / (TP + FP) = 8 / (8 + 2) = 8 / 10 = 80.0%` ("of the alerts we fired, how many were real outliers?").
- **Recall** = `TP / (TP + FN) = 8 / (8 + 4) = 8 / 12 = 66.7%` ("of the real outliers, how many did we catch?").
- Lowering the threshold catches more outliers (recall ↑) at the cost of more noise alerts (precision ↓); raising the threshold does the opposite.

### 3. What breaks if I remove or change X?
1. **What if you ship an eval harness without mutation testing it?**
   An eval you haven't tested can silently lie — e.g., a bug that always returned `match = True` would let broken prompts pass CI with 100% green scores.
2. **What if you pick `z_threshold = 3.0` purely to maximize recall?**
   Under Gaussian noise, `P(|Z| > 3) ≈ 0.27%`, which at `10,000 ticks/s` fires **27 false alerts per second**!
3. **What if you trust synthetic Gaussian evaluation directly in production?**
   Real market returns have fat tails ("kurtosis") and intraday bursts (market open, earnings), so a threshold tuned only on Gaussian noise will flood users during live trading.

### 4. Interview questions & model answers
1. **What is mutation testing applied to an evaluation harness?**
   You deliberately break the system under test in known ways (flip an operator, shift a threshold, accept an injection) and assert that the eval's metrics drop. If a broken provider still scores high, your eval is defective.
2. **Why trade recall for precision in real-time trading alerts?**
   Alert fatigue kills trust fast — if 80% of phone notifications are false alarms, traders mute the channel and miss the real crash.

### 5. Known limitations
- **Synthetic Gaussian noise**: Does not model fat tails, bid-ask bounce, halts, or correlated cross-symbol shocks.
- **Small mutation sample**: `test_mutations.py` uses an `8`-case representative subset to stay sub-second in CI.

## Checkpoint 5D: Regression Gating, CI & Docs

### 1. What was built
We committed `evals/baseline.json` (explicitly stamped `"PIPELINE TEST, NOT MODEL QUALITY"`) and added `evals/compare.py`, which fails CI if any metric regresses beyond `--tolerance` (and allows **zero** false-accept rise when baseline is `0.0`).
We added an `eval-fake` job to `.github/workflows/ci.yml` (runs on every push/PR, free and deterministic) and a separate `workflow_dispatch` workflow `.github/workflows/eval-real.yml` for manually triggered, budgeted real-provider runs via repository secrets.
We wrote `docs/EVALS.md` documenting dataset design, worked metric definitions, pipeline test results, the synthetic anomaly sweep, mutation tests, and the exact prompt-improvement-loop commands ready for a real API key.

### 2. Worked numeric example: regression gate check
- Baseline `behavioral_match_rate = 0.7692`, `tolerance = 0.02`.
- Minimum passing score = `0.7692 - 0.0200 = 0.7492`.
- If a PR drops it to `0.7400`, `compare.py` prints `REGRESSION behavioral_match_rate` and exits `1`, blocking the merge.
- For `false_accept_rate`: baseline is `0.0000`, so **even one** accepted injection (`0.0500`) fails immediately with zero tolerance.

### 3. What breaks if I remove or change X?
1. **What if I run the real-provider eval on every push instead of `workflow_dispatch`?**
   Every typo commit burns paid API credits, introduces flaky CI failures from upstream rate limits, and risks exposing secrets to fork PRs.
2. **What if I allow `tolerance = 0.02` on `false_accept_rate` when baseline is `0`?**
   A single newly accepted prompt injection out of 60 cases (`0.0167 < 0.02`) would silently pass CI!
3. **What if I forget to update `evals/baseline.json` only after reviewing a deliberate change?**
   Blindly overwriting `baseline.json` turns a regression gate into a rubber stamp.

### 4. Interview questions & model answers
1. **How do you run an LLM improvement loop scientifically without fooling yourself?**
   Freeze a held-out `test` split, measure baseline on `dev`, change **one** variable at a time (prompt wording, few-shot example, or repair message), re-run `dev` checking per-category trade-offs, and evaluate `test` once at the end.
2. **Why commit `FakeProvider` eval results in `baseline.json` if they aren't real model quality?**
   They regression-test the entire eval pipeline (dataset parsing, validator, canonicalizer, Node behavioral bridge, metrics aggregation, and compare gate) on every push for `$0` and zero flakiness.

### 5. Known limitations
- **Real-provider improvement loop pending**: No `LLM_API_KEY` was available on this host, so prompt tuning on a live model has not been executed yet.

## Checkpoint 5E: Pluggable Postgres

### 1. What was built
We confirmed `DATABASE_URL` selects the database and added `buildPoolConfig()` in `engine/store.js` supporting `PGSSLMODE` (`disable`, `require`, `verify-full`, `verify-ca`) plus URL `sslmode=` detection.
Pool defaults are safe for serverless/hosted Postgres (`max: 5`, `connectionTimeoutMillis: 10000`, `idleTimeoutMillis: 30000`, `statement_timeout: 5000`).
We kept `postgres:16-alpine` as the default in `docker-compose.yml` and added `docker-compose.hosted-db.yml` to skip local Postgres when using a hosted DB like Neon.
We documented hosted-DB limits, cold starts, and the "no load tests against free tier" rule in `docs/DEPLOY.md`.

### 2. Worked example: cold-start tolerance during scale-to-zero
1. Hosted Postgres sleeps after 5 minutes idle.
2. An alert triggers: Engine calls `PUBLISH alerts:triggered` immediately (`~1ms`), then `store.enqueue(alert)`.
3. On the next `100ms` flush, `pool.query()` opens a TLS connection (`connectionTimeoutMillis: 10000` gives plenty of room for the `1–2s` wake-up).
4. If the wake-up still fails temporarily, the bounded retry queue retains the batch while WebSocket alerts keep firing uninterrupted.

### 3. What breaks if I remove or change X?
1. **What if `ssl` stays `false` when connecting to Neon or RDS?**
   Hosted databases reject plaintext connections (`no encryption`) and every batch insert fails until TLS is enabled.
2. **What if `connectionTimeoutMillis` is too low (e.g. `500ms`)?**
   Every cold-start wake-up times out before Postgres finishes resuming, causing endless retry churn.
3. **What if you run `tick-blaster.js` against a free hosted DB?**
   You exhaust monthly compute/storage quota in minutes and risk getting throttled or billed.

### 4. Interview questions & model answers
1. **Why cap the Postgres pool size (`max: 5`) for an alert worker?**
   The worker flushes sequentially in batches of up to 100 rows — a tiny pool prevents connection exhaustion on managed/serverless databases while leaving headroom for dashboards and admin queries.
2. **Why keep local Alpine Postgres as the default instead of Neon for CI and load tests?**
   Local Postgres is free, deterministic, low-latency, disposable, and never leaks credentials or hits external rate limits.

### 5. Known limitations
- **No connection-string secret rotation**: Rotating `DATABASE_URL` requires restarting the Engine container.
- **No read-replica routing**: All queries (batch inserts + periodic retention prune) use the single primary pool.

## Checkpoint 6A: `dataset.json`, `GET /eval-report` & Dataset Tab

### 1. What was built
We added `evals/dataset.json` (`40` cases across simple, percentage, compound, negation, group, ambiguous, unsupported field, unknown symbol, injection, and oversized-nesting attacks) with per-case synthetic tick sequences and `expected_fires` computed via the real `engine/evaluator.js`.
We updated `evals/REVIEW.md` listing every case with its deterministic `dev`/`test` split (`27`/`13`).
We added secured `GET /eval-report` in `server.js` serving one fixed path (`evals/latest_report.json`, `200 KB` cap, `404` if missing, `413` if oversized) with path-safety tests in `test/eval-endpoints.test.js`.
We added a `Dataset` tab to `dashboard.html` rendering all untrusted prompts strictly via `textContent` (never `innerHTML`).

### 2. Worked example: why `GET /eval-report` never builds a path from the URL
Suppose a malicious user requests `GET /eval-report/../package.json` or `GET /eval-report?file=../../.env`.
Because `server.js` matches exact string `routePath === '/eval-report'` and reads only the hardcoded constant `EVAL_REPORT_PATH`, **no** request input ever touches `fs.readFile` — path traversal returns `404 Not Found` automatically.

### 3. What breaks if I remove or change X?
1. **What if `dashboard.html` rendered `c.english` with `innerHTML`?**
   Our dataset intentionally includes strings like `</user_rule>` and HTML/script payloads — rendering them with `innerHTML` creates an instant XSS vulnerability inside your own dashboard!
2. **What if `expected_fires` were typed by hand instead of computed by `engine/evaluator.js`?**
   A single mental-math error (forgetting the first tick is `null` for `price_change_pct`) poisons the golden dataset.
3. **What if `GET /eval-report` had no `200 KB` size cap?**
   An accidentally huge report file would stall the Gateway event loop and hurt WebSocket latency.

### 4. Known limitations
- **`evals/latest_report.json` not generated yet** (built in Checkpoint 6B `evals/run_eval.py`).
- **40 cases is intentionally compact** for easy human review and low free-tier Gemini API usage.

## Checkpoint 6B: `run_eval.py`, Gemini Backoff & Results Tab

### 1. What was built
We updated `GeminiProvider` in `brain/providers.py` to support `GEMINI_API_KEY`/`GEMINI_MODEL`, emit a clear `404` hint pointing to Google AI Studio, and retry HTTP `429` with exponential backoff (`2s`, `4s`, `8s`).
We added `evals/run_eval.py` computing `semantic_match`, `behavioral_match` (via real `engine/evaluator.js`), and `rejection_correctness` over `evals/dataset.json`, writing compact `evals/latest_report.json` (`< 100 KB`, git-ignored).
We added a `Results` tab to `dashboard.html` showing summary badges, clickable case rows, side-by-side Expected vs Actual ASTs (highlighting mismatches safely), and plain-English failure reasons.

### 2. Worked example: why `429` needs exponential backoff
Free-tier Gemini APIs enforce tight requests-per-minute limits. Running `40` cases back-to-back without `--delay-ms 4500` hits `HTTP 429`. Backing off `2s → 4s → 8s` lets the quota window reset cleanly instead of failing the whole eval run halfway through.

### 3. What breaks if I remove or change X?
1. **What if I omit `--delay-ms` on the Gemini free tier?**
   You immediately hit `HTTP 429` rate limits and waste partial progress.
2. **What if `run_eval.py` writes raw full HTTP payloads into `latest_report.json`?**
   The file could easily exceed the `100 KB` report cap (and `GET /eval-report`'s `200 KB` cap), slowing the dashboard.
3. **What if `GeminiProvider` didn't give a custom `404` error message?**
   A retired or mistyped `GEMINI_MODEL` name would surface as a cryptic `HTTPError` instead of telling you to check the model ID in AI Studio.

### 4. Known limitations
- **`GEMINI_API_KEY` is unset locally**, so `latest_report.json` currently holds the `FakeProvider` pipeline test (`PIPELINE TEST, NOT MODEL QUALITY`).

## Checkpoint 6C: Mutation Lab & Positive Control

### 1. What was built
We added `evals/run_mutations.py` testing `4` deliberately broken providers (`operator-flip`, `always-approve`, `wrong-symbol-field-drop`, `always-reject`) plus a **positive control oracle** returning exact expected ASTs.
It writes `evals/mutation_report.json` (git-ignored) and embeds it into `evals/latest_report.json` so the single secured `GET /eval-report` endpoint powers the **Mutation Lab** tab in `dashboard.html`.

### 2. Why an eval you have not tested can silently lie
If your canonicalizer accidentally dropped `op`, or your behavioral bridge returned `true` on empty arrays, every model would score `100%` forever — and you would never know. Running **both** negative mutants (broken providers must drop sharply) **and** a positive control (the oracle must score `100%`) verifies both ends of the ruler.

### 3. What breaks if I remove or change X?
1. **What if I omit the positive control oracle?**
   A bug in `canonical.py` or `eval_bridge.js` could reject valid answers unfairly, making good models look broken.
2. **What if I test only `operator-flip` and omit `always-approve`?**
   Your eval would catch math bugs while staying blind to security regressions where prompt injections start getting accepted.
3. **What if I skip explicit drop thresholds (`delta <= -0.5`)?**
   A mutant that drops `behavioral_match` from `100%` to `95%` would look suspiciously weak without triggering a clear CI failure.

### 4. Known limitations
- **5 focused mutants** cover the core failure modes; they don't replace human review of `evals/REVIEW.md`.

## Checkpoint 6D: `POST /demo/compile` & Compiler Tester Tab

### 1. What was built
We added `POST /demo/compile` in `server.js` forwarding strictly to Brain's compile-only `/rules/compile` (never `/rules`), with a `4 KB` body cap, `500`-char text cap, per-IP rate limit (`10 req/min`), CORS allow-list, and `DEMO_MODE=true` forcing `FakeProvider` inside `brain/providers.py`.
We added unit tests proving `POST /demo/compile` safety, caps, rate limits, and `DEMO_MODE=true` override.
We added the **Compiler Tester** tab to `dashboard.html` with `5` normal and `5` injection preload buttons taken from the dataset, rendering all ASTs/errors strictly via `textContent`.

### 2. Worked example: defense-in-depth for a public demo button
1. Browser clicks **Attack 1** and sends `POST /demo/compile` to Gateway (`:8080`), never directly to Brain (`:8000`, which stays internal).
2. Gateway checks per-IP rate limit (`<= 10/min`), body cap (`<= 4 KB`), and text cap (`<= 500` chars).
3. Gateway forwards to `http://brain:8000/rules/compile` (compile-only, zero Redis mutation).
4. Brain enforces `DEMO_MODE=true` → `FakeProvider` (zero API spend), runs `validate_rule()`, and returns HTTP `422`.
5. Dashboard renders the `422` JSON via `textContent` so nothing executes in the browser.

### 3. What breaks if I remove or change X?
1. **What if the browser called `http://brain:8000/rules` directly?**
   You'd expose an internal service, bypass Gateway rate limits/CORS, and let any visitor pollute Redis with stored rules.
2. **What if `DEMO_MODE=true` didn't force `FakeProvider` on a public URL?**
   Anyone scripting requests against your demo link could drain your real LLM API quota overnight.
3. **What if `POST /demo/compile` lacked the `4 KB` body cap?**
   An attacker could send megabytes of JSON per request to exhaust Gateway memory.

### 4. Known limitations
- **In-memory per-IP rate limit**: Resets on Gateway restart and is single-process (use edge rate limiting at Caddy/Cloudflare in production).

## Checkpoint 6E: Learning Layer & `docs/EVAL_GUIDE.md`

### 1. What was built
We added `?` hint buttons on every metric KPI card in the `Results` tab (showing plain-English definitions plus a worked example pulled from a real case in `latest_report.json`).
We added a per-tick **Tick Timeline** (`Expected` vs `Actual` vs `MATCH`/`MISMATCH`) and a **By hand** canonical AST comparison panel inside the `Results` tab detail view (strictly `textContent`).
We wrote `docs/EVAL_GUIDE.md` covering hand-scoring 5 cases on paper, Google AI Studio setup for Gemini, `dev` vs held-out `test` discipline, and `8` crisp interview questions with model answers.

### 2. Worked example: making behavioral match visible
When you click **`c01`** in the `Results` tab:
- Tick 1 (`AAPL`, `$190.00`, `1000`): Expected `no` | Actual `no` | `MATCH` (first tick derived fields are `null`).
- Tick 2 (`AAPL`, `$190.00`, `1000`): Expected `no` | Actual `no` | `MATCH`.
- Tick 3 (`AAPL`, `$185.00`, `5000`): Expected `FIRE` | Actual `FIRE` | `MATCH` (`+400%` volume, `-2.63%` price).
- Tick 4 (`AAPL`, `$195.00`, `12000`): Expected `no` | Actual `no` | `MATCH` (price rose).

### 3. What breaks if I remove or change X?
1. **What if I omit the Tick Timeline and show only `behavioral_match: FAIL`?**
   Learners can't see *which* tick disagreed (e.g., an off-by-one `>` vs `>=` boundary or forgetting first-tick `null` behavior).
2. **What if I use `innerHTML` for metric hints that interpolate `ex.english`?**
   Any HTML/JS inside a dataset prompt or injection test would execute in the dashboard.
3. **What if I skip hand-scoring a few cases on paper?**
   You can end up trusting automated metrics you don't actually understand well enough to debug or explain in an interview.

### 4. Known limitations
- **No real Gemini run yet**: Run `evals/run_eval.py --provider gemini` once you create a free Google AI Studio key and set `GEMINI_API_KEY` + `GEMINI_MODEL`.
























