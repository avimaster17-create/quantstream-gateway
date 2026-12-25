# QuantStream Gateway

A raw-TCP, real-time market alert gateway, Node.js rule-evaluation engine, and Python FastAPI rule compiler + anomaly detector — kept small, readable, and interview-explainable.

## Architecture

```mermaid
flowchart LR
    USER["English rule request"] -->|"POST /rules"| BRAIN["brain/app.py\nFastAPI (:8000)"]
    BRAIN -->|"compile + validate"| RULES[("Redis Hash\nrules")]
    SIM["simulator.js (--spike)"] -->|"NDJSON over TCP :8081"| GW_IN["server.js (tick ingestion)"]
    GW_IN -->|"XADD market:ticks"| STREAM[("Redis Stream\nmarket:ticks")]
    RULES -.->|"HGETALL every 2s"| ENG["engine/engine.js\n(group: engine)"]
    STREAM -->|"XREADGROUP / XACK"| ENG
    STREAM -->|"XREADGROUP / XACK"| ANOM["brain/anomaly_worker.py\n(group: anomaly)"]
    ENG -->|"1. PUBLISH alerts:triggered"| PUBSUB(("Redis Pub/Sub\nalerts:triggered"))
    ANOM -->|"type: anomaly"| PUBSUB
    ENG -->|"2. Async batch INSERT"| PG[("PostgreSQL\nalerts")]
    PUBSUB -->|"dedicated subscriber"| GW_OUT["server.js\n(frames.js RFC 6455)"]
    GW_OUT -->|"WebSocket :8080"| WS["wscat / dashboard.html"]
```

## Setup & Run Order

### 1. Infrastructure & dependencies

```bash
# Start Redis 7 and PostgreSQL 16 (with scripts/init.sql)
docker compose up -d

# Node dependencies (ioredis, pg)
npm install

# Python 3.12 virtualenv for Brain (do NOT use system Python 3.9)
python3.12 -m venv brain/.venv
brain/.venv/bin/pip install -r brain/requirements.txt
```

### 2. Run services (separate terminals)

```bash
# Optional: seed two example rules directly
node scripts/seed-rules.js

# Gateway (:8080 dashboard + WebSocket /stream, :8081 tick ingestion)
node server.js

# Node rule engine (consumer group: engine)
node engine/engine.js

# Python Brain API (:8000) — uses deterministic FakeProvider with no API key
LLM_PROVIDER=fake brain/.venv/bin/python -m brain.app

# Python anomaly detector (consumer group: anomaly)
brain/.venv/bin/python -m brain.anomaly_worker

# WebSocket client (or open http://localhost:8080)
wscat -c ws://localhost:8080/stream

# Tick simulator with periodic 5x volume-spike + price-dip demo
node simulator.js --spike
```

See [scripts/demo.md](scripts/demo.md) for the complete curl + Redis + WebSocket walkthrough.

### 3. Tests

```bash
# Node unit + shared rule contract tests
node --test

# Python unit + compiler + anomaly + shared rule contract tests
brain/.venv/bin/python -m pytest -v
```

### Environment Variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `REDIS_URL` | `redis://localhost:6379` | Redis URL for Gateway, Engine, Brain, Anomaly Worker |
| `DATABASE_URL` | `postgres://quantstream:quantstream@localhost:5432/quantstream` | PostgreSQL URL for Engine alert persistence |
| `GATEWAY_PORT` | `8080` | HTTP dashboard + WebSocket `/stream` port |
| `TICK_PORT` | `8081` | NDJSON tick ingestion TCP port |
| `ENGINE_GROUP` | `engine` | Redis Stream consumer group for Node Engine |
| `ENGINE_CONSUMER` | `engine-1` | Consumer name inside `engine` group |
| `BRAIN_PORT` | `8000` | FastAPI Brain HTTP port |
| `LLM_PROVIDER` | `fake` | `fake`, `anthropic`, or `gemini` |
| `LLM_API_KEY` | *(empty)* | API key for `anthropic` / `gemini` (never logged) |
| `LLM_MODEL` | *(empty)* | Model ID for `anthropic` / `gemini` (never hardcoded) |
| `ANOMALY_GROUP` | `anomaly` | Redis Stream consumer group for Python Anomaly Worker |
| `ANOMALY_CONSUMER` | `anomaly-1` | Consumer name inside `anomaly` group |
| `ANOMALY_Z_THRESHOLD` | `4.0` | Alert threshold for rolling `|z|` score (`N=100`) |

## Example Rule (`docs/rule-schema.md`)

```json
{
  "id": "tech-vol-spike",
  "name": "Tech volume spike with price drop",
  "symbols": ["AAPL", "NVDA", "MSFT", "TSLA"],
  "cooldown_ms": 5000,
  "when": {
    "all": [
      { "field": "volume_change_pct", "op": ">", "value": 300 },
      { "field": "price_change_pct", "op": "<", "value": 0 }
    ]
  }
}
```

Both `engine/rules.js` and `brain/validator.py` are tested against the shared [fixtures/rules.json](fixtures/rules.json) contract suite.

## Design Decisions

- **Raw TCP (`node:net` + `frames.js`) vs Express / `ws`**: Hand-writing the HTTP upgrade handshake and RFC 6455 binary framing makes TCP chunking, XOR unmasking, and control frames transparent.
- **Redis Streams vs Pub/Sub**: Ticks go into a **Stream** (`market:ticks`) for durability, replay, and backpressure (`MAXLEN ~ 50000`). Alerts go over **Pub/Sub** (`alerts:triggered`) for low-latency WebSocket fan-out.
- **Two consumer groups on one stream**: `engine` and `anomaly` each keep their own cursor and pending entries list (PEL) on `market:ticks`, so **both** receive every tick independently.
- **Why the LLM only compiles rules**: LLMs are slow, non-deterministic, and untrusted. Calling an LLM once at rule-creation time keeps the hot tick path fast, deterministic, and completely free of `eval()`.
- **Validator as the real security boundary**: Delimiters and system prompts help guide the LLM, but strict schema validation (`brain/validator.py` and `engine/rules.js`: allow-lists, exact keys, depth `<= 5`, leaves `<= 20`, server-side symbol universe + group expansion) is what actually enforces safety.
