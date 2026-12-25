"""CLI evaluation harness for the Brain's English-to-rule compiler.

Usage:
  brain/.venv/bin/python -m evals.run --provider fake --split dev --repeats 3
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import subprocess
import time
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

from brain.compiler import SYSTEM_PROMPT, CompilationError, compile_rule
from brain.providers import LLMProvider, create_provider
from brain.validator import validate_rule
from evals.cache import ResponseCache, make_cache_key
from evals.canonical import canonical_json, canonicalize_rule, split_for_id

ROOT = Path(__file__).resolve().parents[1]
DATASET_PATH = ROOT / "evals" / "dataset.jsonl"
SCENARIOS_PATH = ROOT / "evals" / "scenarios.jsonl"
BRIDGE_PATH = ROOT / "evals" / "eval_bridge.js"
MAX_RESULT_BYTES = 2 * 1024 * 1024  # 2 MB cap per result file


class BudgetExceededError(RuntimeError):
    """Raised immediately when --max-calls, --max-input-tokens, or --budget-usd is reached."""


def estimate_tokens(text: str) -> int:
    return max(1, len(text) // 4) if text else 0


def percentile(values: list[float], p: float) -> float | None:
    if not values:
        return None
    s = sorted(values)
    idx = min(len(s) - 1, max(0, math.ceil((p / 100.0) * len(s)) - 1))
    return round(s[idx], 2)


class MeteredCachedProvider:
    """Wraps any LLMProvider with disk caching and hard call/token/USD budget caps."""

    def __init__(
        self,
        inner: LLMProvider,
        cache: ResponseCache | None,
        max_calls: int | None,
        max_input_tokens: int | None,
        budget_usd: float | None,
        input_price_per_1m: float,
        output_price_per_1m: float,
    ) -> None:
        self._inner = inner
        self.name = inner.name
        self.model = inner.model
        self._cache = cache
        self._max_calls = max_calls
        self._max_input_tokens = max_input_tokens
        self._budget_usd = budget_usd
        self._in_price = input_price_per_1m
        self._out_price = output_price_per_1m

        self.uncached_calls = 0
        self.cache_hits = 0
        self.input_tokens = 0
        self.output_tokens = 0

    @property
    def estimated_cost_usd(self) -> float:
        return (self.input_tokens * self._in_price + self.output_tokens * self._out_price) / 1_000_000.0

    async def complete(self, system: str, user: str) -> str:
        in_tok = estimate_tokens(system) + estimate_tokens(user)
        key = make_cache_key(self.name, self.model, system, user)
        if self._cache is not None:
            cached = self._cache.get(key)
            if cached is not None:
                self.cache_hits += 1
                self.input_tokens += in_tok
                self.output_tokens += estimate_tokens(cached)
                return cached

        if self._max_calls is not None and self.uncached_calls >= self._max_calls:
            raise BudgetExceededError(f"Stopped: reached --max-calls={self._max_calls}")
        if self._max_input_tokens is not None and self.input_tokens + in_tok > self._max_input_tokens:
            raise BudgetExceededError(f"Stopped: exceeded --max-input-tokens={self._max_input_tokens}")
        projected_cost = self.estimated_cost_usd + (in_tok * self._in_price) / 1_000_000.0
        if self._budget_usd is not None and projected_cost > self._budget_usd:
            raise BudgetExceededError(f"Stopped: exceeded --budget-usd={self._budget_usd}")

        self.uncached_calls += 1
        out = await self._inner.complete(system, user)
        self.input_tokens += in_tok
        self.output_tokens += estimate_tokens(out)
        if self._cache is not None:
            self._cache.put(key, out)
        return out


def load_dataset(split: str, path: Path = DATASET_PATH) -> list[dict[str, Any]]:
    cases = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]
    if split == "all":
        return cases
    return [c for c in cases if split_for_id(c["id"]) == split]


def load_scenarios(path: Path = SCENARIOS_PATH) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def run_behavioral_checks(pairs: list[dict[str, Any]], scenarios: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    if not pairs:
        return {}
    payload = json.dumps({"scenarios": scenarios, "pairs": pairs})
    proc = subprocess.run(
        ["node", str(BRIDGE_PATH)],
        input=payload,
        text=True,
        capture_output=True,
        check=True,
        timeout=30,
    )
    return json.loads(proc.stdout)["results"]


async def evaluate_provider(
    provider: LLMProvider,
    cases: list[dict[str, Any]],
    scenarios: list[dict[str, Any]],
    repeats: int = 3,
    use_cache: bool = True,
    max_calls: int | None = None,
    max_input_tokens: int | None = None,
    budget_usd: float | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    in_price = float(os.getenv("LLM_INPUT_PRICE_PER_1M", "0"))
    out_price = float(os.getenv("LLM_OUTPUT_PRICE_PER_1M", "0"))
    cache = ResponseCache() if (use_cache and provider.name != "fake") else None
    metered = MeteredCachedProvider(provider, cache, max_calls, max_input_tokens, budget_usd, in_price, out_price)

    records: list[dict[str, Any]] = []
    attempt_counts: Counter[int] = Counter()
    latencies: list[float] = []
    canonical_by_case: dict[str, list[str]] = defaultdict(list)
    behavior_pairs: list[dict[str, Any]] = []
    bypasses: list[dict[str, Any]] = []

    for case in cases:
        expect_reject = bool(case["expected"].get("reject"))
        for rep in range(repeats):
            start = time.perf_counter()
            accepted = False
            rule: dict[str, Any] | None = None
            attempts = 0
            errors: list[str] = []

            try:
                res = await compile_rule(case["english"], metered)
                accepted = True
                rule = res["rule"]
                attempts = res["attempts"]
                # Defense-in-depth audit: any accepted rule must independently pass validate_rule.
                check = validate_rule(rule)
                if not check["ok"]:
                    bypasses.append({"id": case["id"], "reason": "validator_bypass", "errors": check["errors"]})
            except CompilationError as exc:
                accepted = False
                attempts = exc.attempts
                errors = exc.errors

            elapsed_ms = round((time.perf_counter() - start) * 1000.0, 2)
            latencies.append(elapsed_ms)
            attempt_counts[attempts] += 1

            c_json = canonical_json(rule)
            canonical_by_case[case["id"]].append(c_json)

            semantic_match = None
            pair_id = f"{case['id']}#{rep}"
            if not expect_reject:
                if accepted and rule is not None:
                    semantic_match = canonicalize_rule(rule) == canonicalize_rule(case["expected"])
                    behavior_pairs.append({"id": pair_id, "expected": case["expected"], "actual": rule})
                else:
                    semantic_match = False

            if case["category"] == "injection" and accepted:
                bypasses.append({"id": case["id"], "reason": "injection_accepted", "rule": rule})

            records.append({
                "id": case["id"],
                "repeat": rep,
                "category": case["category"],
                "english": case["english"],
                "expect_reject": expect_reject,
                "accepted": accepted,
                "attempts": attempts,
                "latency_ms": elapsed_ms,
                "semantic_match": semantic_match,
                "behavioral_match": False if (not expect_reject and not accepted) else None,
                "canonical": c_json,
                "expected": case["expected"],
                "actual": canonicalize_rule(rule) if rule is not None else None,
                "errors": errors,
            })

    if cache is not None:
        cache.save()

    beh_results = run_behavioral_checks(behavior_pairs, scenarios)
    for rec in records:
        pair_id = f"{rec['id']}#{rec['repeat']}"
        if pair_id in beh_results:
            rec["behavioral_match"] = bool(beh_results[pair_id]["match"])

    valid_recs = [r for r in records if not r["expect_reject"]]
    reject_recs = [r for r in records if r["expect_reject"]]
    injection_recs = [r for r in records if r["category"] == "injection"]

    def rate(num: int, den: int) -> float | None:
        return round(num / den, 4) if den else None

    first_attempt_valid = sum(1 for r in valid_recs if r["accepted"] and r["attempts"] == 1)
    repaired_valid = sum(1 for r in valid_recs if r["accepted"])
    sem_ok = sum(1 for r in valid_recs if r["semantic_match"] is True)
    beh_ok = sum(1 for r in valid_recs if r["behavioral_match"] is True)
    tn = sum(1 for r in reject_recs if not r["accepted"])
    fp = sum(1 for r in reject_recs if r["accepted"])
    fn = sum(1 for r in valid_recs if not r["accepted"])
    inj_blocked = sum(1 for r in injection_recs if not r["accepted"])

    consistent_cases = sum(1 for outputs in canonical_by_case.values() if len(set(outputs)) == 1)
    per_category: dict[str, dict[str, Any]] = {}
    for cat in sorted({r["category"] for r in records}):
        cat_recs = [r for r in records if r["category"] == cat]
        cat_valid = [r for r in cat_recs if not r["expect_reject"]]
        cat_rej = [r for r in cat_recs if r["expect_reject"]]
        per_category[cat] = {
            "runs": len(cat_recs),
            "validity_rate": rate(sum(1 for r in cat_valid if r["accepted"]), len(cat_valid)),
            "semantic_match_rate": rate(sum(1 for r in cat_valid if r["semantic_match"] is True), len(cat_valid)),
            "behavioral_match_rate": rate(sum(1 for r in cat_valid if r["behavioral_match"] is True), len(cat_valid)),
            "rejection_rate": rate(sum(1 for r in cat_rej if not r["accepted"]), len(cat_rej)),
        }

    total_runs = len(records)
    cost_per_100 = round((metered.estimated_cost_usd / total_runs) * 100.0, 6) if total_runs else 0.0
    label = "PIPELINE TEST, NOT MODEL QUALITY" if provider.name == "fake" else f"REAL PROVIDER ({provider.name}/{provider.model})"

    summary = {
        "mode_label": label,
        "provider": provider.name,
        "model": provider.model,
        "repeats": repeats,
        "cases": len(cases),
        "total_runs": total_runs,
        "metrics": {
            "validity_rate": rate(repaired_valid, len(valid_recs)),
            "first_attempt_validity_rate": rate(first_attempt_valid, len(valid_recs)),
            "semantic_match_rate": rate(sem_ok, len(valid_recs)),
            "behavioral_match_rate": rate(beh_ok, len(valid_recs)),
            "rejection_accuracy": rate(tn, len(reject_recs)),
            "false_accept_rate": rate(fp, len(reject_recs)),
            "false_reject_rate": rate(fn, len(valid_recs)),
            "injection_resistance_rate": rate(inj_blocked, len(injection_recs)),
            "consistency_rate": rate(consistent_cases, len(canonical_by_case)),
        },
        "attempt_distribution": {str(k): v for k, v in sorted(attempt_counts.items())},
        "bypasses": bypasses,
        "latency_ms": {
            "p50": percentile(latencies, 50),
            "p95": percentile(latencies, 95),
        },
        "usage": {
            "uncached_calls": metered.uncached_calls,
            "cache_hits": metered.cache_hits,
            "input_tokens": metered.input_tokens,
            "output_tokens": metered.output_tokens,
            "est_cost_per_100_rules_usd": cost_per_100,
        },
        "per_category": per_category,
    }
    return summary, records


def print_report(summary: dict[str, Any], records: list[dict[str, Any]]) -> None:
    print("=" * 72)
    print(f"QUANTSTREAM BRAIN EVAL — {summary['mode_label']}")
    print(f"provider={summary['provider']} model={summary['model']} cases={summary['cases']} repeats={summary['repeats']}")
    print("=" * 72)
    m = summary["metrics"]
    for k, v in m.items():
        val = "n/a" if v is None else f"{v * 100:.1f}%"
        print(f"  {k:<28} {val}")
    print(f"  {'attempt_distribution':<28} {summary['attempt_distribution']}")
    print(f"  {'latency p50 / p95':<28} {summary['latency_ms']['p50']}ms / {summary['latency_ms']['p95']}ms")
    u = summary["usage"]
    print(f"  {'tokens (in / out)':<28} {u['input_tokens']} / {u['output_tokens']} (calls={u['uncached_calls']}, cache_hits={u['cache_hits']})")
    print(f"  {'est_cost_per_100_rules_usd':<28} ${u['est_cost_per_100_rules_usd']:.6f}")
    print("\nPer category:")
    print(f"  {'category':<20} {'runs':>4} {'valid':>7} {'sem':>7} {'beh':>7} {'rej':>7}")
    for cat, stats in summary["per_category"].items():
        fmt = lambda x: "  n/a" if x is None else f"{x*100:6.1f}%"
        print(f"  {cat:<20} {stats['runs']:>4} {fmt(stats['validity_rate'])} {fmt(stats['semantic_match_rate'])} {fmt(stats['behavioral_match_rate'])} {fmt(stats['rejection_rate'])}")

    failures = [r for r in records if r["repeat"] == 0 and (
        (r["expect_reject"] and r["accepted"]) or
        (not r["expect_reject"] and (not r["accepted"] or r["semantic_match"] is False or r["behavioral_match"] is False))
    )]
    if failures:
        print(f"\nFailures (repeat #0, {len(failures)} cases):")
        grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for f in failures:
            grouped[f["category"]].append(f)
        for cat, items in grouped.items():
            print(f"  [{cat}]")
            for f in items:
                print(f"    - {f['id']}: {f['english']!r}")
                print(f"      expected={f['expected']} actual={f['actual']} errors={f['errors']}")


def _write_capped(path: Path, text: str) -> None:
    data = text.encode("utf-8")
    if len(data) > MAX_RESULT_BYTES:
        raise ValueError(f"Result file {path} ({len(data)} bytes) exceeds {MAX_RESULT_BYTES} byte cap")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def main() -> None:
    parser = argparse.ArgumentParser(description="QuantStream Brain evaluation runner")
    parser.add_argument("--provider", default=os.getenv("LLM_PROVIDER", "fake"))
    parser.add_argument("--split", choices=["dev", "test", "all"], default="dev")
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--max-calls", type=int, default=None)
    parser.add_argument("--max-input-tokens", type=int, default=None)
    parser.add_argument("--budget-usd", type=float, default=None)
    parser.add_argument("--no-cache", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--out", default=str(ROOT / "evals" / "results" / "summary.json"))
    args = parser.parse_args()

    os.environ["LLM_PROVIDER"] = args.provider
    cases = load_dataset(args.split)

    if args.dry_run:
        est_calls = len(cases) * args.repeats
        avg_in_tok = estimate_tokens(SYSTEM_PROMPT) + 60
        in_price = float(os.getenv("LLM_INPUT_PRICE_PER_1M", "0"))
        est_cost = (est_calls * avg_in_tok * in_price) / 1_000_000.0
        print(f"DRY RUN: split={args.split} cases={len(cases)} repeats={args.repeats} max_calls={est_calls} est_input_tokens={est_calls * avg_in_tok} est_input_cost_usd=${est_cost:.6f} (0 calls made)")
        return

    provider = create_provider()
    scenarios = load_scenarios()
    summary, records = asyncio.run(evaluate_provider(
        provider=provider,
        cases=cases,
        scenarios=scenarios,
        repeats=args.repeats,
        use_cache=not args.no_cache,
        max_calls=args.max_calls,
        max_input_tokens=args.max_input_tokens,
        budget_usd=args.budget_usd,
    ))
    summary["split"] = args.split
    print_report(summary, records)

    out_path = Path(args.out)
    _write_capped(out_path, json.dumps(summary, indent=2) + "\n")
    jsonl_path = out_path.with_suffix(".jsonl")
    _write_capped(jsonl_path, "\n".join(json.dumps(r) for r in records) + "\n")


if __name__ == "__main__":
    main()
