# QuantStream Gateway — Benchmark Report

Every number below was measured directly on this machine with the exact commands recorded here. Nothing is estimated or extrapolated.

## Environment

| Component | Spec / Version |
|-----------|----------------|
| Machine | Apple M5, 10 CPU cores, 16 GB RAM |
| OS | macOS 26.7.3 (Build 25G342) |
| Node.js | `v25.9.0` |
| Python | `3.12.16` (`brain/.venv`) |
| Redis | Homebrew `redis-server` (`--save "" --appendonly no`) |
| PostgreSQL | Homebrew PostgreSQL 18.3 (temp cluster on port `15432`) |
| Load tools | `loadtest/tick-blaster.js`, `loadtest/e2e-latency.js`, `k6 2.4.0` |
| Topology | Native host processes over loopback (`127.0.0.1`) — **not** Docker |

> Docker CLI was not installed on this machine, so `docker stats` and container CPU limits were not captured here. Redis memory and consumer-group state were captured with `redis-cli`.

## Methodology

1. **Warm-up**: Every tick blast ran `1s` linear ramp-up before a `4s` steady-state window; every E2E probe discarded the first `3–5` alerts before recording `20–25` samples.
2. **Repetitions**: Idle baseline and the `50,000 ticks/s` knee were run **3 times** and summarized using the **median**.
3. **End-to-end latency definition**: `receivedAt - tick.ts` measured by `loadtest/e2e-latency.js` from TCP write to `:8081` → `server.js` → Redis Stream `market:ticks` → `engine/engine.js` → Redis `PUBLISH alerts:triggered` → `server.js` RFC 6455 frame → WebSocket client on `:18080`. Probe rule `e2e-probe` matched `price == 999.99` with `cooldown_ms: 0`.
4. **Telemetry captured**: `GET /metrics` on Gateway, `redis-cli INFO memory`, `redis-cli XLEN market:ticks`, and `redis-cli XINFO GROUPS market:ticks`.

## Results

### 1. Idle End-to-End Latency (3 runs)

Command:
```bash
for r in 1 2 3; do WARMUP=5 SAMPLES=25 INTERVAL_MS=80 node loadtest/e2e-latency.js; done
```

| Run | p50 | p95 | p99 | max |
|-----|-----|-----|-----|-----|
| 1 | `1 ms` | `2 ms` | `2 ms` | `2 ms` |
| 2 | `1 ms` | `2 ms` | `2 ms` | `2 ms` |
| 3 | `1 ms` | `2 ms` | `2 ms` | `2 ms` |
| **Median** | **`1 ms`** | **`2 ms`** | **`2 ms`** | **`2 ms`** |

### 2. Tick Ingestion & Latency Under Load (BEFORE vs AFTER `redis.pipeline()`)

Command:
```bash
for rate in 20000 40000 50000 50000 50000 60000; do
  TARGET_RATE=$rate WARMUP_S=1 DURATION_S=4 node loadtest/tick-blaster.js &
  BPID=$!
  sleep 1.2
  WARMUP=3 SAMPLES=20 INTERVAL_MS=100 node loadtest/e2e-latency.js
  wait $BPID
done
```

| Target Rate | Achieved (BEFORE) | p50 / p95 / p99 (BEFORE) | Achieved (AFTER) | p50 / p95 / p99 (AFTER) |
|-------------|-------------------|--------------------------|------------------|-------------------------|
| `20,000/s` | `18,250/s` | `1 / 7 / 8 ms` | `18,200/s` | `1 / 5 / 6 ms` |
| `40,000/s` | `36,900/s` | `4 / 8 / 10 ms` | `36,800/s` | `5 / 8 / 8 ms` |
| **`50,000/s` (median of 3)** | **`48,374/s`** | **`242 / 389 / 408 ms`** | **`48,500/s`** | **`206 / 332 / 346 ms`** |
| `60,000/s` | `58,200/s` | `682 / 858 / 861 ms` | `58,200/s` | `638 / 860 / 862 ms` |

Raw `50,000/s` runs:
- **BEFORE**: `(241 / 375 / 395 ms)`, `(255 / 406 / 426 ms)`, `(242 / 389 / 408 ms)` → median **`242 / 389 / 408 ms`**.
- **AFTER**: `(221 / 338 / 346 ms)`, `(193 / 315 / 322 ms)`, `(206 / 332 / 349 ms)` → median **`206 / 332 / 346 ms`**.

**Redis & Gateway state after AFTER sweep:**
- `tickLinesReceived`: `1,160,738`, `tickLinesInvalid`: `0`, `droppedClients`: `0`
- `market:ticks` `XLEN`: trimmed around `~50,055` by `MAXLEN ~ 50000`
- `used_memory_human`: `4.08M`
- Consumer group `engine`: `entries-read: 3,174,882`, `pending: 0`, `lag: 0` (fully caught up right after blast ended)

### 3. WebSocket Fan-Out (`k6`, 100 concurrent clients)

Command:
```bash
(for i in $(seq 1 18); do
  redis-cli PUBLISH alerts:triggered "{\"rule_id\":\"bench\",\"symbol\":\"NVDA\",\"price\":142.5,\"tick_ts\":$(node -e 'console.log(Date.now())')}" >/dev/null
  sleep 0.5
done) &
WS_VUS=100 WS_URL=ws://127.0.0.1:18080/stream k6 run --quiet loadtest/ws-fanout.js
```

| Metric | Result |
|--------|--------|
| WS handshake `101` success | `100.00%` (`200 / 200` sessions) |
| `ws_connect_ms` | `avg=580µs`, `med=1ms`, `p95=1ms`, `max=6ms` |
| `alerts_received` | `1,343` (`67.1/s`) |
| `alert_delivery_ms` | `avg=11.24ms`, `med=11ms`, `p95=12ms`, `max=13ms` |
| Dropped clients | `0` |

*Honest note*: the shell loop spawned `node -e 'console.log(Date.now())'` before each `redis-cli PUBLISH`, adding ~`10ms` of sender-side startup delay inside `alert_delivery_ms`.

### 4. Brain `POST /rules/compile` (`k6`, 20 VUs, `LLM_PROVIDER=fake`)

Command:
```bash
BRAIN_VUS=20 k6 run --quiet loadtest/brain-compile.js
```

| Metric | Result |
|--------|--------|
| Requests | `2,157` (`195.4 req/s`, `0.00%` failed) |
| `http_req_duration` | `avg=1.42ms`, `med=1.28ms`, `p90=2.48ms`, `p95=2.76ms`, `max=7.55ms` |
| Checks (`200` + `valid === true`) | `100.00%` (`4,314 / 4,314`) |

## Bug Found & Optimization Loop

### Real bug caught by initial stress run
At `120,000 ticks/s`, Gateway `/metrics` showed `tickLinesInvalid: 3053`. Checking `server.js` revealed `MAX_TICK_LINE_BYTES` was checked on `lineBuffer` **before** `split('\n')`, so valid multi-line TCP chunks larger than `8 KB` (e.g., 150 normal ticks packed together) were discarded. Fixing the check to run on individual lines and the incomplete tail dropped `tickLinesInvalid` to **`0`** across `1,160,738` ticks.

### One optimization applied & re-measured
- **Hypothesis**: Firing one standalone `redis.xadd()` per tick in `server.js` creates unnecessary per-tick command overhead under bursts.
- **Change**: Batch all valid ticks parsed from a single `'data'` chunk into one `redis.pipeline()` call (`pipe.exec()`).
- **Result at the `50,000/s` knee (3-run median)**:
  - `p50`: `242 ms → 206 ms` (`-14.9%`)
  - `p95`: `389 ms → 332 ms` (`-14.7%`)
  - `p99`: `408 ms → 346 ms` (`-15.2%`)
- **Why `60,000/s` barely moved (`858 ms → 860 ms`)**: The latency knee sits between `37k` and `48k ticks/s`. Pipelining ingestion helped moderately at `50k/s`, which indicates the dominant ceiling above `50k/s` is now downstream in the **single-threaded Engine worker** calling `await redis.xack(STREAM_KEY, group, id)` **one tick at a time** (up to ~`50k` serial Redis round-trips/s). The natural next optimization would be batching `XACK` with a single `redis.xack(STREAM_KEY, group, ...ids)` per `XREADGROUP` batch.

## Honest Limitations

- **Single machine, loopback network**: Real WAN/VPC latency, TLS termination, and noisy-neighbor CPU contention are absent.
- **No Docker resource limits measured**: `docker` was unavailable on this Mac, so runs used native processes rather than CPU-pinned containers (`docker stats` not captured).
- **Simulated uniform ticks**: Real market feeds are burstier (market open/close, earnings drops) with skewed hot symbols.
- **Fake LLM provider**: Brain compile benchmarks measure FastAPI + validation overhead only, not real Anthropic/Gemini API latency (hundreds of ms to seconds).
- **Short steady-state windows (`4–8s`)**: Longer soak tests (hours) are needed to detect slow memory leaks or Postgres autovacuum effects.
