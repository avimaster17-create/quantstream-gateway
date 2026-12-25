# Phase 3 End-to-End Demo (with `LLM_PROVIDER=fake`)

This walkthrough shows a plain-English rule compiled by the Python **Brain**, stored in Redis, picked up automatically by the Node **Engine**, and fired live to a **WebSocket** client — all with zero API keys (`LLM_PROVIDER=fake`).

## 1. Start infrastructure

```bash
docker compose up -d
```

*(Local Homebrew alternative: start `redis-server` on `:6379` and apply `scripts/init.sql` to Postgres.)*

## 2. Start the Gateway, Engine, Brain, and Anomaly Worker (separate terminals)

```bash
# Terminal 1 — TCP/WebSocket gateway (:8080, :8081)
node server.js

# Terminal 2 — Node rule engine (consumer group: engine)
node engine/engine.js

# Terminal 3 — Python Brain API (:8000, fake deterministic provider)
LLM_PROVIDER=fake brain/.venv/bin/python -m brain.app

# Terminal 4 — Python anomaly worker (consumer group: anomaly)
brain/.venv/bin/python -m brain.anomaly_worker
```

## 3. Connect a WebSocket client

```bash
wscat -c ws://localhost:8080/stream
```

*(Or open `http://localhost:8080` in your browser.)*

## 4. Compile & store a rule from plain English

```bash
curl -s -X POST http://localhost:8000/rules \
  -H 'Content-Type: application/json' \
  -d '{"text":"Alert me if any tech stock'\''s volume spikes 300% while the price drops"}'
```

Verify the compiled rule JSON is stored in Redis hash `rules`:

```bash
redis-cli HGETALL rules
```

## 5. Run the simulator in `--spike` mode

```bash
node simulator.js --spike
```

Within ~10 seconds:
- `simulator.js` dips one symbol by `1.5%` on `5x` its recent average volume.
- `engine/engine.js` picks up the rule from Redis (polled every `2s`), evaluates the tick, `PUBLISH`es to `alerts:triggered`, and batch-inserts into Postgres `alerts`.
- `wscat` (and `dashboard.html`) receives the alert JSON live over RFC 6455 WebSocket frames.
- Verify both consumer groups exist independently on `market:ticks`:

```bash
redis-cli XINFO GROUPS market:ticks
```
