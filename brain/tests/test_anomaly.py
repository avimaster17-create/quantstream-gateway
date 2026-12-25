"""Unit tests for pure z-score anomaly statistics."""

from __future__ import annotations

from brain.anomaly_worker import compute_zscore, create_symbol_state, parse_stream_tick, score_tick


def test_incomplete_window_returns_none() -> None:
    assert compute_zscore([100.0] * 50, 200.0, min_size=100) is None
    assert compute_zscore([], 100.0, min_size=1) is None


def test_flat_series_avoids_division_by_zero() -> None:
    assert compute_zscore([100.0] * 100, 100.0, min_size=100) is None
    assert compute_zscore([100.0] * 100, 500.0, min_size=100) is None


def test_single_outlier_triggers_high_zscore() -> None:
    # Alternating 90 / 110 gives mean=100, population std=10.
    window = [90.0 if i % 2 == 0 else 110.0 for i in range(100)]
    z = compute_zscore(window, 150.0, min_size=100)
    assert z == 5.0

    state = create_symbol_state(window_size=100)
    # 101 ticks give 100 price returns (first tick has no previous price).
    for i in range(101):
        # Small alternating prices so returns std > 0; alternating volumes so volume std > 0.
        score_tick(
            state,
            {"symbol": "NVDA", "price": 100.0 if i % 2 == 0 else 101.0, "volume": 900.0 if i % 2 == 0 else 1100.0},
            threshold=4.0,
            min_window=100,
        )

    findings = score_tick(
        state,
        {"symbol": "NVDA", "price": 115.0, "volume": 2000.0},
        threshold=4.0,
        min_window=100,
    )
    metrics = {f["metric"] for f in findings}
    assert "volume" in metrics
    assert "price_return" in metrics


def test_score_tick_waits_for_full_window() -> None:
    state = create_symbol_state(window_size=100)
    for i in range(20):
        findings = score_tick(
            state,
            {"symbol": "AAPL", "price": 190.0 + (i % 2), "volume": 1000.0 + (i % 2) * 100.0},
            threshold=4.0,
            min_window=100,
        )
        assert findings == []


def test_parse_stream_tick_handles_invalid_entries() -> None:
    assert parse_stream_tick({"symbol": "AAPL", "price": "189.5", "volume": "1200", "ts": "100"}) == {
        "symbol": "AAPL",
        "price": 189.5,
        "volume": 1200.0,
        "ts": 100,
    }
    assert parse_stream_tick({"symbol": "AAPL", "price": "bad", "volume": "1", "ts": "1"}) is None
    assert parse_stream_tick(None) is None
