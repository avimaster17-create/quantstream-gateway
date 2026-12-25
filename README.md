# QuantStream Gateway

A raw-TCP, real-time market alert gateway and rule-evaluation engine built in plain CommonJS Node.js to keep every layer readable and explainable.

## Architecture

```mermaid
flowchart LR
    SIM["simulator.js (--spike)"] -->|"NDJSON over TCP :8081"| GW_IN["server.js (tick ingestion)"]
    GW_IN -->|"XADD market:ticks"| STREAM[("Redis Stream\nmarket:ticks")]
    RULES[("Redis Hash\nrules")] -.->|"HGETALL every 2s"| ENG["engine/engine.js\n(consumer group)"]
    STREAM -->|"XREADGROUP / XACK"| ENG
    ENG -->|"1. PUBLISH alerts:triggered"| PUBSUB(("Redis Pub/Sub\nalerts:triggered"))
    ENG -->|"2. Async batch INSERT (100ms / 100 rows)"| PG[("PostgreSQL\nalerts")]
    PUBSUB -->|"dedicated subscriber"| GW_OUT["server.js\n(frames.js RFC 6455)"]
    GW_OUT -->|"WebSocket text frames :8080"| WS["wscat / dashboard.html"]
```

## Run Everything in Order

1. **Start Redis and PostgreSQL** (via Docker Compose):
   ```bash
   docker compose up -d
   ```
   *(If you run Homebrew services locally instead, make sure Redis is on `:6379` and apply `scripts/init.sql` to your Postgres database.)*

2. **Install dependencies** (`ioredis` and `pg` only):
   ```bash
   npm install
   ```

3. **Seed example alert rules** into Redis hash `rules`:
   ```bash
   node scripts/seed-rules.js
   ```

4. **Start the TCP/WebSocket gateway** (`:8080` WebSocket + dashboard, `:8081` tick ingestion):
   ```bash
   node server.js
   ```

5. **Start the rule engine worker** (in a second terminal):
   ```bash
   node engine/engine.js
   ```

6. **Connect a WebSocket client** (or open `http://localhost:8080` in a browser):
   ```bash
   wscat -c ws://localhost:8080/stream
   ```

7. **Start the tick simulator** with periodic 5x volume-spike + price-dip demos:
   ```bash
   node simulator.js --spike
   ```

8. **Run unit tests**:
   ```bash
   node --test
   ```

### Environment Variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `REDIS_URL` | `redis://localhost:6379` | Redis connection for gateway, engine, and seeder |
| `DATABASE_URL` | `postgres://quantstream:quantstream@localhost:5432/quantstream` | PostgreSQL connection for alert persistence |
| `GATEWAY_PORT` | `8080` | HTTP dashboard + WebSocket `/stream` port |
| `TICK_PORT` | `8081` | NDJSON tick ingestion TCP port |
| `ENGINE_GROUP` | `engine` | Redis Stream consumer group name |
| `ENGINE_CONSUMER` | `engine-1` | Consumer name inside the group |

## Example Rule (`rules` hash JSON AST)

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

Combinators: `all` (AND), `any` (OR), `not`.
Allowed fields: `price`, `volume`, `price_change_pct`, `volume_change_pct` (last `N=20` ticks excluding current).
Allowed operators: `>`, `>=`, `<`, `<=`, `==`, `!=`.
Hard limits enforced by `engine/rules.js`: max depth `5`, max leaves `20`.

## Design Decisions

- **Raw TCP (`node:net` + `frames.js`) vs Express / `ws`**: Writing the HTTP upgrade handshake and RFC 6455 binary frame codec by hand removes magic and makes TCP chunk buffering, XOR unmasking, and control frames (`ping`/`pong`/`close`) transparent.
- **Redis Streams vs Pub/Sub**: Ticks go into a **Stream** (`market:ticks`) so workers get durability, ordered replay, and backpressure (`MAXLEN ~ 50000`). Triggered alerts go over **Pub/Sub** (`alerts:triggered`) for ultra-low-latency fan-out to WebSocket gateways.
- **Consumer groups + `XACK` + `XAUTOCLAIM`**: The engine acknowledges entries only after processing succeeds (at-least-once delivery). On startup, it drains its own unacked pending entries (`0`) and reclaims stale entries from dead consumers (`XAUTOCLAIM` idle > 30s).
- **Publish first, batch-persist to Postgres off the hot loop**: Live alerts never wait on database I/O. Postgres inserts flush asynchronously every `100ms` or `100` rows, and failed batches stay queued for retry during outages.
- **Why a future LLM only compiles rules and never evaluates ticks**: LLM output is untrusted, slow, and non-deterministic. Compiling English once into a validated JSON AST (`validateRule()`) keeps the hot tick path deterministic, fast, safe (zero `eval()`), and easy to test.
