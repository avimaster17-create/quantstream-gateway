# Deployment Runbook (QuantStream Gateway)

## Option A: Single Linux VM (Cloud-Agnostic)

Works on any Ubuntu 22.04/24.04 VPS (Hetzner, DigitalOcean, AWS Lightsail, GCP e2-micro/small, etc.).

### 1. Install Docker & Compose plugin

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"
newgrp docker
```

### 2. Firewall rules (CRITICAL)

Allow **only** SSH (`22`), HTTP (`80`), and HTTPS (`443`). Never open `6379` (Redis), `5432` (Postgres), `8081` (tick ingestion), or `8000` (Brain API) to the public internet.

```bash
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
sudo ufw status
```

### 3. Clone & configure `.env`

```bash
git clone <your-repo-url> quantstream-gateway
cd quantstream-gateway
cp .env.example .env
# Generate a strong Postgres password:
openssl rand -hex 24
```

Edit `.env`:
- Set `POSTGRES_PASSWORD` to the random value.
- Set `DASHBOARD_ORIGIN` to your exact frontend origin (e.g. `https://stream.yourdomain.com`, never `*`).
- Leave `LLM_PROVIDER=fake` or set `LLM_PROVIDER=anthropic|gemini`, `LLM_API_KEY`, and `LLM_MODEL`.

### 4. Reverse proxy with Caddy (automatic HTTPS + WebSockets)

Install Caddy and write `/etc/caddy/Caddyfile`:

```caddyfile
stream.yourdomain.com {
    reverse_proxy 127.0.0.1:8080
}
```

Caddy automatically provisions TLS certificates, upgrades `wss://` WebSockets transparently, and redirects HTTP → HTTPS.

```bash
sudo systemctl reload caddy
```

*(Bind gateway to loopback in production behind Caddy by changing the compose port mapping to `"127.0.0.1:8080:8080"` so port `8080` is not reachable directly around Caddy.)*

### 5. Start, inspect & restart

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f gateway engine brain anomaly

# Run the optional demo profile (rule seed + simulator --spike)
docker compose --profile demo up -d

# Graceful stop (triggers SIGTERM handlers)
docker compose stop
```

### 6. PostgreSQL backup & restore

```bash
# Backup alerts table / database
docker compose exec -T postgres pg_dump -U quantstream quantstream > backup-$(date +%F).sql

# Restore
cat backup-2026-12-25.sql | docker compose exec -T postgres psql -U quantstream quantstream
```

### Security checklist

- [ ] `.env` is NOT committed to git (`git status` clean)
- [ ] Strong random `POSTGRES_PASSWORD` set (no weak defaults)
- [ ] Firewall allows only `22`, `80`, `443`
- [ ] Only Gateway port is published (`docker-compose.yml` never publishes `6379`, `5432`, `8000`, `8081`)
- [ ] `DASHBOARD_ORIGIN` is set to exact HTTPS origin(s), never `*`
- [ ] Containers run as non-root (`node` / `app`)
- [ ] `LLM_API_KEY` never appears in logs, URLs, or client responses
- [ ] Regular `pg_dump` backups scheduled off-box

---

## Option B: Free Live Demo (Laptop + Cloudflare Tunnel + Static Dashboard)

Great for showing the project live with zero cloud cost:

1. Start the stack locally (`docker compose --profile demo up -d` or local services on `:8080`).
2. Expose only port `8080` via a quick Cloudflare Tunnel:
   ```bash
   cloudflared tunnel --url http://localhost:8080
   ```
   Copy the generated `https://<random>.trycloudflare.com` URL.
3. Host `dashboard.html` (renamed or copied as `index.html`) as a static site on **Cloudflare Pages** or **Vercel**.
4. Set `DASHBOARD_ORIGIN=https://<your-pages-site>` on your gateway so CORS allows `/stats` and `/trigger-test-alert`.
5. Open:
   ```text
   https://<your-pages-site>/?gateway=https://<random>.trycloudflare.com
   ```
   `dashboard.html` automatically switches HTTP/HTTPS → `ws://`/`wss://` for `/stream`.

### Honest free-tier limits

- **Cloudflare quick tunnels** have ephemeral URLs (they change on restart), no uptime SLA, and stop whenever your laptop sleeps.
- **Static hosts (Vercel / Cloudflare Pages)** serve only `dashboard.html` — they do not run Redis, Postgres, the Node Engine, or persistent WebSockets.
- Do not expose `/trigger-test-alert` publicly without rate limiting or auth for anything beyond a temporary demo.

---

## Option C: Using a Hosted Postgres (e.g., Neon)

Local `postgres:16-alpine` remains the default for dev, tests, CI, and load tests. To point the Engine at a hosted Postgres instead:

1. Apply `scripts/init.sql` once against your hosted database.
2. Put the connection string in `.env` (never commit it):
   ```bash
   DATABASE_URL=postgres://<user>:<password>@<host>/<db>?sslmode=require
   PGSSLMODE=require
   ```
3. Start Compose with the hosted-DB overlay (skips the local Postgres container):
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.hosted-db.yml up -d --build
   ```

`engine/store.js` configures `PGSSLMODE`/URL SSL automatically, caps the pool (`max=5`), and uses a `10s` connect timeout + bounded retry queue so live WebSocket alerts continue flowing during a cold start.

### Honest hosted free-tier limits

- **Scale-to-zero cold starts**: Serverless Postgres databases pause after idle periods and take `~0.5–3s` to wake up on the first write (our queued async batch writer shields the hot loop from blocking).
- **Storage & compute caps**: Free tiers limit storage (e.g., `~0.5 GB`) and monthly active compute hours.
- **Do NOT run load tests against a free hosted DB**: Use local `postgres:16-alpine` for `loadtest/` so you don't burn monthly quota or trigger rate limits.
