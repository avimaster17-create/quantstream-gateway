# QuantStream Gateway — QA & SRE Test Report

All results below come from real command executions on this machine. Checks that require Docker are marked **NOT RUN** because the `docker` CLI is not installed on this host.

> **CI update:** `docker compose up -d --build`, container healthchecks, live `/health` + `/metrics`, and published-port checks are now verified automatically on every PR in GitHub Actions CI (`docker-build`). `docker stats` under load and `docker kill` drills remain unrun locally.

## Environment & Preflight (Step 0)

| Item | Value |
|------|-------|
| OS / Chip / RAM | macOS 26.7.3 (Build 25G342), Apple M5, 10 cores, 16 GB RAM |
| Disk free (`/`) | `371 GiB` available (`460 GiB` total, `4%` used) |
| Node.js | `v25.9.0` |
| Python (venv) | `Python 3.12.16` (`brain/.venv`) |
| `k6` | `v2.4.0` (`darwin/arm64`) |
| Redis / Postgres | Homebrew `redis-server` (run with `--save "" --appendonly no --maxmemory 128mb --maxmemory-policy noeviction`), Homebrew PostgreSQL `18.3` |
| `docker` | **Not installed** (`zsh: command not found: docker`) |
| Repo footprint (preflight) | `54M` total (`node_modules`: `2.9M`, `brain/.venv`: `50M`, `.git`: `1.0M`, source: `~0.5M`) |
| Node LTS decision | Upgraded Dockerfiles & CI from `node:22.14.0-alpine3.21` (Maintenance LTS, EOL Apr 30, 2027) to **`node:26-alpine`** (Active LTS *Lithium*, promoted Oct 28, 2026, EOL Apr 30, 2029) |

---

## Summary Table

| Area | Check | Status | Evidence |
|------|-------|--------|----------|
| Static | `node --test` | **PASS** | `32/32` passed (final regression re-run below) |
| Static | `brain/.venv/bin/python -m pytest -v` | **PASS** | `15/15` passed |
| Static | Shared rule contract fixtures (`fixtures/rules.json`) | **PASS** | Node and Python agree on all `27` cases |
| Static | Secrets scan (working tree + `git log -p`) | **PASS** | Zero matches for `sk-`, `AIza`, `AKIA`, `ghp_`, `xoxb-` |
| Static | `.env` git-ignored | **PASS** | `.gitignore:3:.env` |
| Static | `npm audit --omit=dev` | **PASS** | `found 0 vulnerabilities` |
| Static | `pip check` | **PASS** | `No broken requirements found.` |
| Clean Clone | `git clone . /tmp/qs_clean_clone` + `npm ci` + `node --test` + `pytest` | **PASS** | `32/32` Node, `15/15` Python passed |
| Clean Clone | `docker compose up --build -d` / `docker port` / container `id` | **NOT RUN** | `docker` CLI not installed on this Mac |
| Gateway | Handshake: missing key / wrong Upgrade | **PASS** | `HTTP/1.1 400 Bad Request` |
| Gateway | Handshake: wrong method (`POST /stream`) | **PASS** | `HTTP/1.1 404 Not Found` |
| Gateway | Handshake: oversized header (`17 KB`) | **PASS** | `HTTP/1.1 431 Request Header Fields Too Large` |
| Gateway | Handshake: garbage bytes | **PASS** | `HTTP/1.1 404 Not Found`, no crash |
| Gateway | CORS preflight allowed / rejected | **PASS** | `204` with `Access-Control-Allow-Origin` for allow-list only; no `*` |
| WebSocket | Echo lengths `0, 1, 125, 126, 127, 65535, 65536` | **PASS** | All 7 exact lengths echoed |
| WebSocket | Ping → Pong | **PASS** | `OPCODE_PONG` with matching `'ping!'` payload |
| WebSocket | Byte-by-byte split frame & two joined frames | **PASS** | Both decoded accurately |
| WebSocket | Close handshake | **PASS** | Replied `OPCODE_CLOSE` and closed socket |
| WebSocket | Unmasked client frame | **PASS** | Rejected with close code `1002` |
| WebSocket | Oversized frame (`65537` bytes) | **PASS** | Rejected with close code `1009` |
| WebSocket | Invalid opcode (`0x5`) | **PASS** | Rejected with close code `1002` *(fixed in DEF-02)* |
| WebSocket | Fragmented frame (`FIN=0`) | **PASS** | Rejected with close code `1003` *(fixed in DEF-02)* |
| Broadcast | 50-client fan-out | **PASS** | `50/50` received alert |
| Broadcast | Stalled client dropped by backpressure | **PASS** | Unit-verified in `test/hardening.test.js` (`droppedClients=1`, healthy peer delivered) |
| Broadcast | `MAX_CONNECTIONS` enforced (`55`) | **PASS** | 56th request returned `HTTP/1.1 503 Service Unavailable` |
| Broadcast | Abrupt disconnect cleanup (`/metrics`) | **PASS** | `activeClients: 0`, no crash |
| Broadcast | Dead peer closed by ping/pong timeout | **PASS** | Closed silently with `PING_INTERVAL_MS=1000` |
| Ticks | Split line, blank line, bad JSON, missing field, wrong type | **PASS** | `delta=1` valid entry inserted out of 5 lines |
| Ticks | Runaway unterminated line (`9000` bytes) | **PASS** | Socket closed safely *(fixed in DEF-01)* |
| Engine | Rule reload, invalid rule rejection, cooldown | **PASS** | Unit-verified in `test/engine.test.js` + live Phase 2/3 runs |
| Engine | Crash recovery (`XPENDING` drained on restart) | **PASS** | `Drained 1 pending entry for engine-1`; `XPENDING` went `1 → 0` |
| Engine | `docker kill` mid-stream | **NOT RUN** | `docker` CLI not installed; tested via unacked PEL restart |
| Engine | `SIGTERM` graceful shutdown | **PASS** | Exit code `0` in **`105 ms`** |
| Brain | `POST /rules/compile` happy path, repair, 422/502/504, injection, CRUD | **PASS** | Unit-verified + live `injection HTTP 422` |
| Brain | Redis outage returns `503` | **PASS** | `GET /rules -> {"detail":{"error":"Redis unavailable"}} HTTP 503` *(fixed in DEF-06)* |
| Anomaly | Outlier fires, flat stays quiet, own consumer group | **PASS** | Live `NVDA` outlier fired `z_score=28.851`; `XINFO GROUPS` shows both `anomaly` & `engine` (`pending: 0, lag: 0`) |
| Failure | Redis OOM (`noeviction`) | **PASS** | Logged `OOM command not allowed` rate-limited (`+1 suppressed`); Gateway stayed `Status: Healthy` |
| Failure | Redis unreachable `SIGTERM` | **PASS** | Gateway exited `0` in **`1013 ms`** *(fixed in DEF-08)* |
| Failure | Postgres outage retries with capped queue | **PASS** | Unit-verified + Phase 3 demo stayed live delivering WS alerts |
| Docker | `docker compose` log rotation / `docker stats` / `docker system df -v` | **NOT RUN** | `docker` CLI not installed (YAML configured with `max-size: "10m"`, `max-file: "2"`) |
| Scripts | `scripts/disk-report.sh` & `scripts/cleanup.sh` | **PASS** | `disk-report.sh` ran cleanly; `cleanup.sh` safely scopes to `docker compose down -v --rmi local` |

---

## Defects Found & Fixed

| ID | Severity | Defect & Root Cause | Fix Commit |
|----|----------|---------------------|------------|
| **DEF-01** | High | Runaway unterminated tick line (> `8 KB`) only reset `lineBuffer` without closing the socket, letting an abusive producer keep streaming forever. | `d0ce524` |
| **DEF-02** | Medium | Fragmented frames (`FIN=0`) and unsupported/invalid opcodes (`0x2`, `0x5`, etc.) were silently ignored instead of closing safely (`1003` / `1002`). | `f6a7b8b` |
| **DEF-03** | High | Repeated Redis/OOM, invalid-tick, and Postgres outage errors logged on every chunk/retry (`100ms` loop), risking disk-filling log floods. Also added per-entry error check on `pipe.exec()` results because `ioredis` resolves per-command OOM errors instead of rejecting. | `1c1d138` |
| **DEF-04** | High | Compose lacked Redis `--maxmemory 128mb --maxmemory-policy noeviction`, lacked `json-file` log rotation (`10m` × `2`) on services, used `node:22.14.0-alpine3.21` (EOL Apr 2027) instead of Active LTS `node:26-alpine` multi-stage builds, and lacked `scripts/disk-report.sh` & `scripts/cleanup.sh`. | `dfdcd98` |
| **DEF-05** | Medium | PostgreSQL `alerts` table had no retention cap and could grow indefinitely on long runs. Added periodic prune (`MAX_ALERT_ROWS=100000`) isolated in its own `try/catch` so prune errors never re-insert committed batches. | `f3f80d8` |
| **DEF-06** | Medium | `brain/app.py` left `redis.exceptions.RedisError` unhandled on `/rules` routes, returning `500` instead of `503`. | `734f1e0` |
| **DEF-07** | Low | `.env.example` omitted hardening/retention env vars (`MAX_CONNECTIONS`, `MAX_HEADER_BYTES`, `MAX_FRAME_BYTES`, `MAX_FRAME_BUFFER_BYTES`, `MAX_WRITE_BUFFER_BYTES`, `MAX_TICK_LINE_BYTES`, `IDLE_TIMEOUT_MS`, `PING_INTERVAL_MS`, `MAX_ALERT_ROWS`, `TICK_HOST`). | `7bc057a` |
| **DEF-08** | High | `server.js` (and `engine/engine.js`) called `await redis.quit()` on `SIGTERM`, which hangs indefinitely in `ioredis`'s offline queue when Redis is unreachable (causing `docker compose stop` to hang until `SIGKILL`). Fixed with a `1s` race fallback to `disconnect()`. | `527bd79` |
| **OBS-01** | Low | Gateway logged `Socket error: ERR_STREAM_WRITE_AFTER_END` once during abrupt teardown in the 50-client test. Handled safely by the `'error'` listener (no crash). Left unpatched as non-breaking observation. | — |

---

## Behavior Under Failure

- **Redis OOM (`maxmemory` + `noeviction`)**: Direct `SET` returned `OOM command not allowed when used memory > 'maxmemory'`. Blasting 200 ticks through Gateway `:8081` did **not** crash Gateway; `/health` returned `Status: Healthy`, and logs were rate-limited to 2 lines (`+1 suppressed`).
- **Redis unreachable**:
  - Gateway `/health`: `Status: Healthy`
  - Gateway `/stats`: `{"activeClients":0,"streamLength":0,"latestTicks":[],"redisError":true}` (no hang)
  - Brain `GET /rules`: `{"detail":{"error":"Redis unavailable"}}` (`HTTP 503`)
- **SIGTERM graceful shutdown timings** (real measured):
  - `engine/engine.js`: exit `0` in **`105 ms`**
  - `brain/anomaly_worker.py`: exit `0` in **`230 ms`**
  - `brain/app.py` (uvicorn): exit `143` in **`211 ms`**
  - `server.js` (with Redis **unreachable**): exit `0` in **`1013 ms`**
- **Engine crash recovery & at-least-once semantics**: Delivery is **at-least-once**. An unacked entry left in the PEL (`XPENDING = 1`) was drained on restart (`Drained 1 pending entry for engine-1`; `XPENDING = 0`). **Duplicates can occur** if the worker crashes after `PUBLISH alerts:triggered` (or Postgres `INSERT`) and before `XACK`.

---

## Smoke Load Results (SMOKE — Not an Official Benchmark)

Short single-run sanity checks (`<= 15s` each, native processes on loopback):

| Scenario | Result | Comparison vs `docs/BENCHMARKS.md` |
|----------|--------|------------------------------------|
| `tick-blaster.js` (`10k/s` target, `4s` steady) | `9,126 ticks/s` achieved, `XLEN=41,224`, `used_memory_human: 3.77M`, `tickLinesInvalid` unchanged | Consistent with `docs/BENCHMARKS.md` (`18,200/s` achieved at `20k/s` target) |
| `k6` Brain `POST /rules/compile` (`10` VUs, `FakeProvider`) | `983` reqs (`89.3/s`), `0.00%` failed, `p50=2.01ms`, `p95=3.55ms`, `max=5.7ms` | Consistent (`20` VUs hit `195.4/s`, `p95=2.76ms` in benchmark) |
| `k6` WS fan-out (`50` VUs, `4s` hold) | `157/157` (`100%`) `101` handshakes, `ws_connect_ms p95=2ms`, `max=6ms` | Consistent (`100` VUs hit `p95=1ms` in benchmark) |

No contradictions found against `docs/BENCHMARKS.md`; note that `docker stats` CPU/memory was **not** measurable on this Mac because Docker is absent.

---

## Disk Audit vs 2 GB Target

| Item | Size |
|------|------|
| Source repo (excl. `node_modules`, `brain/.venv`, `.git`) | **`~0.5 MB`** |
| `.git` | `1.0M` |
| `node_modules` (reported separately) | `2.9M` |
| `brain/.venv` (reported separately) | `50M` |
| Docker images, volumes, logs, build cache | **NOT RUN** (`docker` not installed) |

`scripts/disk-report.sh` and `scripts/cleanup.sh` are present, executable, and verified not to use `docker system prune -a` or `docker volume prune`.

---

## Known Limitations & Residual Risks

- **At-least-once delivery duplicates**: Replaying pending entries or retrying DB batches can emit duplicate alerts/rows without an idempotency key (`UNIQUE (rule_id, symbol, tick_ts)`).
- **No WebSocket fragmentation or extensions**: `FIN=0` frames and `permessage-deflate` are rejected/ignored safely (`1003`).
- **Single-node architecture**: Loopback topology only; no Redis Sentinel/Cluster, no multi-Gateway HA, no auth/TLS inside containers (TLS handled by Caddy in `docs/DEPLOY.md`).
- **Simulated ticks & `FakeProvider` LLM**: Live Anthropic/Gemini latency, cost, and real-world market bursts were not exercised.
- **Docker checks unexecuted locally**: `docker compose up --build`, container `id`, `docker port`, `docker inspect` log rotation, `docker kill`, and `docker stats` must be run on a Docker host or in GitHub Actions CI.

---

## 10 Interview Questions This Report Prepares You For

1. **Why write a failing test before fixing a defect?** It proves the test actually reproduces the bug (not a false positive) and locks the fix against future regressions.
2. **Why did `pipe.exec()` silently swallow Redis OOM errors before DEF-03?** In `ioredis`, a pipeline resolves with an array of `[err, result]` tuples per command — only network/protocol failures reject the promise itself.
3. **Why did `SIGTERM` hang when Redis was down before DEF-08?** `ioredis` queues `QUIT` in its offline buffer while reconnecting, so `await redis.quit()` waits forever unless bounded by a timeout + `disconnect()`.
4. **Why choose `node:26-alpine` instead of `node:22`?** As of December 2026, Node 26 (*Lithium*) is Active LTS (EOL April 2029) while Node 22 approaches EOL (April 2027).
5. **What does `--maxmemory 128mb --maxmemory-policy noeviction` protect against?** It caps Redis RAM strictly and fails writes loudly with `OOM` instead of silently evicting stream data or crashing the host.
6. **Why separate consumer groups (`engine` and `anomaly`) on one stream?** Each group keeps its own cursor and PEL so both workers see every tick independently rather than load-balancing ticks between them.
7. **Explain at-least-once delivery in Redis Streams and why duplicates happen.** You `XACK` *after* processing; crashing between `PUBLISH`/`INSERT` and `XACK` causes replay on restart, trading possible duplicates for zero silent loss.
8. **Why rate-limit error logs during an outage?** A retry loop firing every `100ms` (or per TCP chunk) floods disk/log storage fast during a Redis or Postgres outage, turning a recoverable blip into a disk-full incident.
9. **Why run `DELETE` retention in its own `try/catch` after `INSERT`?** If the cleanup query fails after the batch already committed, bubbling the error into the insert `catch` would requeue and duplicate the entire batch.
10. **Why is `json-file` with `max-size: "10m"` and `max-file: "2"` critical in Docker?** Without log rotation, Docker stores container stdout/stderr forever until the host SSD fills up.
