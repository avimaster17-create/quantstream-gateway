"""Rolling z-score anomaly detection worker with its own Redis Stream consumer group."""

from __future__ import annotations

import asyncio
import json
import math
import os
import signal
import time
from collections import deque
from typing import Any

import redis.asyncio as aioredis
from redis.exceptions import ResponseError

STREAM_KEY = "market:ticks"
ALERTS_CHANNEL = "alerts:triggered"
WINDOW_SIZE = 100
READ_COUNT = 100
BLOCK_MS = 1000

REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379")
ANOMALY_GROUP = os.getenv("ANOMALY_GROUP", "anomaly")
ANOMALY_CONSUMER = os.getenv("ANOMALY_CONSUMER", "anomaly-1")
ANOMALY_Z_THRESHOLD = float(os.getenv("ANOMALY_Z_THRESHOLD", "4.0"))
ANOMALY_COOLDOWN_MS = int(os.getenv("ANOMALY_COOLDOWN_MS", "10000"))


def compute_zscore(window: list[float] | deque[float], value: float, min_size: int = WINDOW_SIZE) -> float | None:
    """Return z-score of value against prior window; None when window is incomplete or flat."""
    n = len(window)
    if n < min_size or n == 0:
        return None

    mean = sum(window) / n
    variance = sum((x - mean) ** 2 for x in window) / n
    std = math.sqrt(variance)
    # Guard against division by zero on constant/flat series.
    if std == 0.0:
        return None

    return (value - mean) / std


def create_symbol_state(window_size: int = WINDOW_SIZE) -> dict[str, Any]:
    return {
        "prev_price": None,
        "returns": deque(maxlen=window_size),
        "volumes": deque(maxlen=window_size),
    }


def score_tick(
    state: dict[str, Any],
    tick: dict[str, Any],
    threshold: float = ANOMALY_Z_THRESHOLD,
    min_window: int = WINDOW_SIZE,
) -> list[dict[str, Any]]:
    """Score a tick against PRIOR rolling windows, then append it so outliers do not mask themselves."""
    price = float(tick["price"])
    volume = float(tick["volume"])
    prev_price = state["prev_price"]

    price_return: float | None = None
    if prev_price is not None and prev_price != 0.0:
        price_return = (price - prev_price) / prev_price

    return_z = compute_zscore(state["returns"], price_return, min_size=min_window) if price_return is not None else None
    volume_z = compute_zscore(state["volumes"], volume, min_size=min_window)

    state["prev_price"] = price
    if price_return is not None:
        state["returns"].append(price_return)
    state["volumes"].append(volume)

    findings: list[dict[str, Any]] = []
    if return_z is not None and abs(return_z) > threshold:
        findings.append({"metric": "price_return", "z_score": round(return_z, 3), "value": round(price_return, 6)})
    if volume_z is not None and abs(volume_z) > threshold:
        findings.append({"metric": "volume", "z_score": round(volume_z, 3), "value": volume})
    return findings


def parse_stream_tick(fields: dict[str, str] | None) -> dict[str, Any] | None:
    if not fields:
        return None
    symbol = str(fields.get("symbol", "")).strip()
    try:
        price = float(fields["price"])
        volume = float(fields["volume"])
        ts = int(float(fields["ts"]))
    except (KeyError, TypeError, ValueError):
        return None
    if not symbol or not math.isfinite(price) or not math.isfinite(volume):
        return None
    return {"symbol": symbol, "price": price, "volume": volume, "ts": ts}


async def ensure_group(redis_conn: aioredis.Redis, stream: str, group: str) -> None:
    try:
        await redis_conn.xgroup_create(stream, group, id="$", mkstream=True)
        print(f'Created consumer group "{group}" on stream "{stream}"', flush=True)
    except ResponseError as exc:
        if "BUSYGROUP" not in str(exc):
            raise


async def process_entries(
    redis_conn: aioredis.Redis,
    group: str,
    entries: list[tuple[str, dict[str, str]]],
    states: dict[str, dict[str, Any]],
    cooldowns: dict[str, int],
    threshold: float = ANOMALY_Z_THRESHOLD,
    cooldown_ms: int = ANOMALY_COOLDOWN_MS,
) -> int:
    published = 0
    for entry_id, fields in entries:
        tick = parse_stream_tick(fields)
        if tick is None:
            await redis_conn.xack(STREAM_KEY, group, entry_id)
            continue

        symbol = tick["symbol"]
        state = states.setdefault(symbol, create_symbol_state(WINDOW_SIZE))
        findings = score_tick(state, tick, threshold=threshold, min_window=WINDOW_SIZE)

        if findings:
            now_ms = int(time.time() * 1000)
            last_fired = cooldowns.get(symbol)
            if last_fired is None or now_ms - last_fired >= cooldown_ms:
                cooldowns[symbol] = now_ms
                top = max(findings, key=lambda item: abs(item["z_score"]))
                alert = {
                    "type": "anomaly",
                    "symbol": symbol,
                    "price": tick["price"],
                    "volume": tick["volume"],
                    "metric": top["metric"],
                    "z_score": top["z_score"],
                    "threshold": threshold,
                    "details": findings,
                    "tick_ts": tick["ts"],
                }
                await redis_conn.publish(ALERTS_CHANNEL, json.dumps(alert))
                published += 1
                print(
                    f'ANOMALY {symbol} ({top["metric"]} z={top["z_score"]}) @ {tick["price"]} (vol {tick["volume"]})',
                    flush=True,
                )

        # Acknowledge only after scoring and publishing succeed.
        await redis_conn.xack(STREAM_KEY, group, entry_id)

    return published


async def drain_pending(
    redis_conn: aioredis.Redis,
    group: str,
    consumer: str,
    states: dict[str, dict[str, Any]],
    cooldowns: dict[str, int],
) -> None:
    total = 0
    while True:
        res = await redis_conn.xreadgroup(group, consumer, {STREAM_KEY: "0"}, count=READ_COUNT)
        if not res or not res[0][1]:
            break
        entries = res[0][1]
        await process_entries(redis_conn, group, entries, states, cooldowns)
        total += len(entries)
    if total:
        print(f"Drained {total} pending entries for {consumer}", flush=True)


async def run_worker() -> None:
    redis_conn = aioredis.from_url(REDIS_URL, decode_responses=True)
    states: dict[str, dict[str, Any]] = {}
    cooldowns: dict[str, int] = {}
    shutting_down = False

    loop = asyncio.get_running_loop()

    def handle_stop(sig_name: str) -> None:
        nonlocal shutting_down
        if not shutting_down:
            shutting_down = True
            print(f"{sig_name} received — finishing current batch before exiting...", flush=True)

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, handle_stop, sig.name)
        except NotImplementedError:
            pass

    await ensure_group(redis_conn, STREAM_KEY, ANOMALY_GROUP)
    print(
        f"Anomaly worker started (group={ANOMALY_GROUP}, consumer={ANOMALY_CONSUMER}, "
        f"window={WINDOW_SIZE}, threshold={ANOMALY_Z_THRESHOLD})",
        flush=True,
    )

    await drain_pending(redis_conn, ANOMALY_GROUP, ANOMALY_CONSUMER, states, cooldowns)

    while not shutting_down:
        try:
            res = await redis_conn.xreadgroup(
                ANOMALY_GROUP,
                ANOMALY_CONSUMER,
                {STREAM_KEY: ">"},
                count=READ_COUNT,
                block=BLOCK_MS,
            )
            if not res or not res[0][1]:
                continue
            await process_entries(redis_conn, ANOMALY_GROUP, res[0][1], states, cooldowns)
        except Exception as exc:
            print(f"Anomaly loop error: {exc}", flush=True)
            await asyncio.sleep(0.5)

    await redis_conn.aclose()
    print("Anomaly worker shut down cleanly.", flush=True)


if __name__ == "__main__":
    asyncio.run(run_worker())
