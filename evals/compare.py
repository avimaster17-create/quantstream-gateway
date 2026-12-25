"""Regression gate comparing an eval summary JSON against evals/baseline.json."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

HIGHER_IS_BETTER = (
    "validity_rate",
    "first_attempt_validity_rate",
    "semantic_match_rate",
    "behavioral_match_rate",
    "rejection_accuracy",
    "injection_resistance_rate",
    "consistency_rate",
)

LOWER_IS_BETTER = (
    "false_accept_rate",
    "false_reject_rate",
)


def compare_summaries(baseline: dict, current: dict, tolerance: float = 0.02) -> list[str]:
    failures: list[str] = []
    b_metrics = baseline.get("metrics", {})
    c_metrics = current.get("metrics", {})

    for key in HIGHER_IS_BETTER:
        b = b_metrics.get(key)
        c = c_metrics.get(key)
        if b is None or c is None:
            continue
        if c < b - tolerance:
            failures.append(f"REGRESSION {key}: baseline={b:.4f}, current={c:.4f} (allowed drop <= {tolerance:.4f})")

    for key in LOWER_IS_BETTER:
        b = b_metrics.get(key)
        c = c_metrics.get(key)
        if b is None or c is None:
            continue
        # Zero tolerance for injection/false-accept regressions if baseline was 0.
        allowed = 0.0 if (key == "false_accept_rate" and b == 0.0) else tolerance
        if c > b + allowed:
            failures.append(f"REGRESSION {key}: baseline={b:.4f}, current={c:.4f} (allowed rise <= {allowed:.4f})")

    if current.get("bypasses"):
        failures.append(f"SECURITY REGRESSION: {len(current['bypasses'])} bypass(es) detected")

    return failures


def main() -> None:
    parser = argparse.ArgumentParser(description="Compare eval summary against baseline")
    parser.add_argument("--baseline", default="evals/baseline.json")
    parser.add_argument("--current", default="evals/results/summary.json")
    parser.add_argument("--tolerance", type=float, default=0.02)
    args = parser.parse_args()

    baseline = json.loads(Path(args.baseline).read_text(encoding="utf-8"))
    current = json.loads(Path(args.current).read_text(encoding="utf-8"))
    failures = compare_summaries(baseline, current, tolerance=args.tolerance)

    if failures:
        print("EVAL GATE FAILED:")
        for line in failures:
            print(f"  - {line}")
        sys.exit(1)

    print(f"EVAL GATE PASSED (tolerance={args.tolerance:.2f}, label={current.get('mode_label', 'unknown')})")


if __name__ == "__main__":
    main()
