# QuantStream Gateway

[![CI](https://github.com/OWNER/quantstream-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/OWNER/quantstream-gateway/actions/workflows/ci.yml)

A raw-TCP, real-time market alert gateway (`node:net` + hand-written RFC 6455 frames), Node.js rule-evaluation engine, and Python 3.12 FastAPI rule compiler + anomaly detector — built to stay small, readable, measured, and interview-explainable.

## Architecture

```mermaid
flowchart LR
    USER["English rule request"] -->|"POST /rules"| BRAIN["brain/app.py\nFastAPI (:8000, internal)"]
    BRAIN -->|"compile + validate"| RULES[("Redis Hash\nrules")]
    SIM["simulator.js (--spike)"] -->|"NDJSON over TCP :8081 (internal)"| GW_IN["server.js (pipeline XADD)"]
    GW_IN -->|"XADD market:ticks"| STREAM[("Redis Stream\nmarket:ticks")]
    RULES -.->|"HGETALL every 2s"| ENG["engine/engine.js\n(group: engine)"]
    STREAM -->|"XREADGROUP / XACK"| ENG
    STREAM -->|"XREADGROUP / XACK"| ANOM["brain/anomaly_worker.py\n(group: anomaly)"]
    ENG -->|"1. PUBLISH alerts:triggered"| PUBSUB(("Redis Pub/Sub\nalerts:triggered"))
    ANOM -->|"type: anomaly"| PUBSUB
    ENG -->|"2. Async batch INSERT"| PG[("PostgreSQL\nalerts")]
    PUBSUB -->|"dedicated subscriber"| GW_OUT["server.js\n(frames.js RFC 6455)"]
    GW_OUT -->|"WebSocket :8080 (public)"| WS["wscat / dashboard.html"]
```

## One-Command Start (Docker Compose)

```bash
cp .env.example .env          # set a strong POSTGRES_PASSWORD
docker compose up -d --build  # core stack (only port 8080 published)
docker compose --profile demo up -d   # optional: seed rules + simulator --spike
```

For local debugging of Redis/Postgres/Brain/tick port bound to `127.0.0.1`:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
```

## Ports Table

| Port | Service | Default Exposure | Purpose |
|------|---------|------------------|---------|
| `8080` | `gateway` | **Public** | HTTP dashboard, `/health`, `/stats`, `/metrics`, WebSocket `/stream` |
| `8081` | `gateway` | Internal only (`127.0.0.1` in dev overlay) | NDJSON tick ingestion TCP server |
| `8000` | `brain` | Internal only (`127.0.0.1` in dev overlay) | FastAPI English→JSON rule compiler |
| `6379` | `redis` | Internal only (`127.0.0.1` in dev overlay) | `market:ticks` stream, `rules` hash, `alerts:triggered` pub/sub |
| `5432` | `postgres` | Internal only (`127.0.0.1` in dev overlay) | Persisted `alerts` table |

## Benchmark Summary

Measured on Apple M5 (10 cores, 16 GB RAM, macOS 26.7.3, native processes over loopback — full commands and methodology in [docs/BENCHMARKS.md](docs/BENCHMARKS.md)):

- **Idle E2E tick-to-alert latency** (3-run median): `p50=1ms`, `p95=2ms`, `p99=2ms`.
- **Latency knee** (`50,000 ticks/s` target, `48.5k/s` achieved, 3-run median):
  - Before `redis.pipeline()`: `p50=242ms`, `p95=389ms`, `p99=408ms`
  - After `redis.pipeline()`: `p50=206ms`, `p95=332ms`, `p99=346ms` (`~15%` lower)
- **WebSocket fan-out** (`k6`, 100 concurrent clients): `100%` handshake success, `ws_connect_ms p95=1ms`, `0` dropped clients.
- **Brain `POST /rules/compile`** (`k6`, 20 VUs, `LLM_PROVIDER=fake`): `195.4 req/s`, `p95=2.76ms`, `0%` errors.

*(A real chunk-length bug found at `120k/s` dropped valid multi-line TCP chunks; fixing it reduced `tickLinesInvalid` from `3,053` to `0` across `1.16M` ticks.)*

> This baseline was measured natively over loopback (no Docker CPU/memory limits or WAN latency) using synthetic ticks and `LLM_PROVIDER=fake` (FastAPI + validator overhead only). Containerized Compose startup, healthchecks, and port isolation are verified continuously in `.github/workflows/ci.yml`, while `docker stats` under load is not measured locally.

## Tests

```bash
node --test
brain/.venv/bin/python -m pytest -v
```

## Documentation

- [docs/rule-schema.md](docs/rule-schema.md) — shared rule AST contract (`fixtures/rules.json`)
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md) — real load-test methodology, results, and optimization loop
- [docs/DEPLOY.md](docs/DEPLOY.md) — Linux VM + Caddy HTTPS/WSS + Cloudflare Tunnel deploy runbook
- [scripts/demo.md](scripts/demo.md) — step-by-step Phase 3 demo walkthrough
- [LEARNING.md](LEARNING.md) — checkpoint-by-checkpoint interview notes & worked examples

## Design Decisions

- **Raw TCP (`node:net` + `frames.js`) vs Express / `ws`**: Hand-written HTTP upgrade and RFC 6455 binary framing make chunking, XOR unmasking, backpressure, and control frames completely transparent.
- **Redis Streams vs Pub/Sub**: Ticks go into a durable Stream (`market:ticks`, `MAXLEN ~ 50000`) with replay and backpressure; alerts fan out over Pub/Sub (`alerts:triggered`) for low latency.
- **Two consumer groups on one stream**: `engine` and `anomaly` each track their own cursor/PEL on `market:ticks`, so both receive every tick independently.
- **Publish first, batch-persist to Postgres off the hot loop**: Live alerts never wait on database I/O; DB inserts batch every `100ms` or `100` rows with retry on outage.
- **LLM only compiles, validator is the security boundary**: Untrusted LLM output becomes a strictly validated JSON AST (`depth <= 5`, `leaves <= 20`, server-side symbol universe, zero `eval()`).
- **Least-privilege networking**: Only port `8080` is exposed by default; internal services stay on the private compose network.

### Gateway Metrics (`GET /metrics`)
Returns gateway counters (`activeClients`, `activeConnections`, `framesSent`, `bytesSent`, `droppedClients`, `tickLinesReceived`, `tickLinesInvalid`) along with process lifecycle fields:
- `started_at`: ISO-8601 UTC timestamp recorded once when the gateway process starts.
- `uptime_seconds`: Whole number of seconds elapsed since process startup (computed per request).