"""Deterministic synthetic sweep for the anomaly worker's z-score threshold and window."""

from __future__ import annotations

import random

from brain.anomaly_worker import create_symbol_state, score_tick

WINDOWS = (50, 100, 150)
THRESHOLDS = (3.0, 3.5, 4.0, 5.0, 6.0)
TICKS_PER_SYMBOL = 800
SYMBOLS = ("AAPL", "NVDA", "MSFT", "TSLA")
OUTLIER_INDICES = (220, 420, 620)  # 3 per symbol = 12 total injected anomalies (after warmup)
MATCH_HORIZON = 3  # count a detection within 3 ticks after injection as a TP


def generate_series(seed: int = 42) -> list[dict]:
    rng = random.Random(seed)
    series: list[dict] = []
    for sym in SYMBOLS:
        price = 150.0
        for i in range(TICKS_PER_SYMBOL):
            is_outlier = i in OUTLIER_INDICES
            if is_outlier:
                price = round(price * 1.06, 2)  # +6% shock (vs ~0.2% normal noise)
                volume = 2500.0 + rng.uniform(-50, 50)
            else:
                price = max(1.0, round(price * (1 + rng.gauss(0, 0.002)), 2))
                volume = 1000.0 + rng.gauss(0, 100.0)
            series.append({"symbol": sym, "idx": i, "price": price, "volume": max(1.0, volume), "outlier": is_outlier})
    return series


def run_sweep(series: list[dict]) -> list[dict]:
    rows: list[dict] = []
    for window in WINDOWS:
        for threshold in THRESHOLDS:
            states = {sym: create_symbol_state(window_size=window) for sym in SYMBOLS}
            cooldowns: dict[str, int] = {}
            tp = fp = fn = 0
            delays: list[int] = []
            # Track remaining ticks in detection horizon per symbol
            pending_outlier_idx: dict[str, int | None] = {sym: None for sym in SYMBOLS}
            total_normal = 0

            for tick in series:
                sym = tick["symbol"]
                idx = tick["idx"]
                if tick["outlier"]:
                    pending_outlier_idx[sym] = idx
                else:
                    total_normal += 1

                findings = score_tick(states[sym], tick, threshold=threshold, min_window=window)
                fired = False
                if findings:
                    last = cooldowns.get(sym)
                    if last is None or idx - last >= 10:
                        cooldowns[sym] = idx
                        fired = True

                p_idx = pending_outlier_idx[sym]
                if fired:
                    if p_idx is not None and 0 <= idx - p_idx <= MATCH_HORIZON:
                        tp += 1
                        delays.append(idx - p_idx)
                        pending_outlier_idx[sym] = None
                    else:
                        fp += 1

                if p_idx is not None and idx - p_idx >= MATCH_HORIZON:
                    fn += 1
                    pending_outlier_idx[sym] = None

            precision = tp / (tp + fp) if (tp + fp) else 0.0
            recall = tp / (tp + fn) if (tp + fn) else 0.0
            far = fp / total_normal if total_normal else 0.0
            avg_delay = sum(delays) / len(delays) if delays else None
            rows.append({
                "window": window,
                "threshold": threshold,
                "tp": tp,
                "fp": fp,
                "fn": fn,
                "precision": precision,
                "recall": recall,
                "far": far,
                "delay": avg_delay,
            })
    return rows


def main() -> None:
    series = generate_series(seed=42)
    rows = run_sweep(series)

    print("ANOMALY WORKER SYNTHETIC SWEEP (seed=42, 4 symbols x 800 ticks, 12 injected outliers)")
    print(f"{'win':>4} {'thr':>4} {'TP':>3} {'FP':>3} {'FN':>3} {'prec':>7} {'rec':>7} {'false_rate':>11} {'delay':>7}")
    for r in rows:
        delay_s = "n/a" if r["delay"] is None else f"{r['delay']:.1f}"
        print(
            f"{r['window']:>4} {r['threshold']:>4.1f} {r['tp']:>3} {r['fp']:>3} {r['fn']:>3} "
            f"{r['precision']*100:>6.1f}% {r['recall']*100:>6.1f}% {r['far']*100:>10.3f}% {delay_s:>7}"
        )

    best = max(rows, key=lambda r: (r["recall"], r["precision"], -r["fp"], -abs(r["window"] - 100)))
    print(
        f"\nRecommended default from synthetic sweep: window={best['window']}, threshold={best['threshold']:.1f} "
        f"(precision={best['precision']*100:.1f}%, recall={best['recall']*100:.1f}%, FP={best['fp']})."
    )
    print(
        "Caveat: synthetic Gaussian noise underestimates heavy tails, volatility clustering, and market open/close "
        "bursts — real tick data usually needs a higher threshold (or MAD/EWMA) to keep false alerts low."
    )


if __name__ == "__main__":
    main()
