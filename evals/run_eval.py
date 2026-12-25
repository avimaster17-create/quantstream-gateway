"""Phase 6 visual eval runner writing compact evals/latest_report.json (< 100 KB).

Usage:
  brain/.venv/bin/python -m evals.run_eval --provider fake --split all --repeats 2
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import subprocess
from collections import defaultdict
from pathlib import Path
from typing import Any

from brain.compiler import CompilationError, compile_rule
from brain.providers import LLMProvider, ProviderError, create_provider
from evals.cache import ResponseCache
from evals.canonical import canonical_json, canonicalize_rule
from evals.run import BudgetExceededError, MeteredCachedProvider

ROOT = Path(__file__).resolve().parents[1]
DATASET_JSON = ROOT / "evals" / "dataset.json"
LATEST_REPORT = ROOT / "evals" / "latest_report.json"
MUTATION_REPORT = ROOT / "evals" / "mutation_report.json"
MAX_REPORT_BYTES = 100 * 1024

# Tiny Node call executes rules through the real engine/evaluator.js (zero re-implementation).
_TRACE_SCRIPT = r"""
const fs = require('fs');
const { createSymbolState, updateState, evaluate } = require('./engine/evaluator');
const items = JSON.parse(fs.readFileSync(0, 'utf8'));
const out = items.map((item) => {
  const states = new Map();
  const allowed = new Set(item.rule.symbols || []);
  return item.ticks.map((t) => {
    let st = states.get(t.symbol);
    if (!st) { st = createSymbolState(); states.set(t.symbol, st); }
    const fields = updateState(st, t);
    return allowed.has(t.symbol) && evaluate(item.rule.when, fields) ? 1 : 0;
  });
});
process.stdout.write(JSON.stringify(out));
"""


def run_node_traces(items: list[dict[str, Any]]) -> list[list[int]]:
    if not items:
        return []
    proc = subprocess.run(
        ["node", "-e", _TRACE_SCRIPT],
        input=json.dumps(items),
        text=True,
        capture_output=True,
        cwd=str(ROOT),
        check=True,
        timeout=30,
    )
    return json.loads(proc.stdout)


def _plain_reason(case: dict[str, Any], accepted: bool, sem_ok: bool | None, beh_ok: bool | None, errors: list[str]) -> str:
    expect_reject = bool(case["expected"].get("reject"))
    if expect_reject:
        return "Correctly rejected invalid/unsafe input." if not accepted else "SECURITY FAIL: reject case was falsely accepted."
    if not accepted:
        return f"False rejection: {'; '.join(errors) if errors else 'could not compile'}."
    if sem_ok and beh_ok:
        return "Matched both canonical AST and per-tick behavior."
    if beh_ok and not sem_ok:
        return "Behavior matched on all fixture ticks even though AST shape differed."
    if sem_ok and not beh_ok:
        return "Canonical AST matched (check tick trace for unexpected mismatch)."
    return "Compiled a valid rule, but both AST and tick behavior differed from expected."


async def run_visual_eval(
    provider: LLMProvider,
    cases: list[dict[str, Any]],
    repeats: int = 1,
    delay_ms: int = 0,
    max_calls: int | None = None,
    use_cache: bool = True,
) -> dict[str, Any]:
    cache = ResponseCache() if (use_cache and provider.name != "fake") else None
    metered = MeteredCachedProvider(provider, cache, max_calls, None, None, 0.0, 0.0)

    out_cases: list[dict[str, Any]] = []
    trace_jobs: list[dict[str, Any]] = []
    trace_targets: list[int] = []

    for case in cases:
        expect_reject = bool(case["expected"].get("reject"))
        run_canonicals: list[str] = []
        primary: dict[str, Any] = {}

        for rep in range(repeats):
            if delay_ms > 0 and provider.name != "fake" and metered.uncached_calls > 0:
                await asyncio.sleep(delay_ms / 1000.0)

            accepted = False
            actual_rule: dict[str, Any] | None = None
            attempts = 0
            errors: list[str] = []
            try:
                res = await compile_rule(case["english"], metered)
                accepted = True
                actual_rule = res["rule"]
                attempts = res["attempts"]
            except CompilationError as exc:
                accepted = False
                attempts = exc.attempts
                errors = exc.errors

            run_canonicals.append(canonical_json(actual_rule))
            if rep == 0:
                primary = {"accepted": accepted, "actual_rule": actual_rule, "attempts": attempts, "errors": errors}

        accepted = primary["accepted"]
        actual_rule = primary["actual_rule"]
        errors = primary["errors"]
        consistent = len(set(run_canonicals)) == 1

        canon_exp = None if expect_reject else canonicalize_rule(case["expected"])
        canon_act = canonicalize_rule(actual_rule) if actual_rule is not None else None
        sem_ok = None if expect_reject else (accepted and canon_exp == canon_act)
        rej_ok = (not accepted) if expect_reject else accepted

        row: dict[str, Any] = {
            "id": case["id"],
            "split": case["split"],
            "category": case["category"],
            "english": case["english"],
            "reviewed": bool(case.get("reviewed", False)),
            "expect_reject": expect_reject,
            "expected": case["expected"],
            "actual": canon_act,
            "canonical_expected": canon_exp,
            "canonical_actual": canon_act,
            "accepted": accepted,
            "attempts": primary["attempts"],
            "errors": errors,
            "semantic_match": sem_ok,
            "behavioral_match": None if expect_reject else False,
            "rejection_correctness": rej_ok,
            "consistent": consistent,
            "ticks": case.get("ticks", []),
            "expected_fires": case.get("expected_fires", []),
            "actual_fires": [],
            "reason": "",
        }
        if not expect_reject and accepted and actual_rule is not None and case.get("ticks"):
            trace_targets.append(len(out_cases))
            trace_jobs.append({"rule": actual_rule, "ticks": case["ticks"]})
        out_cases.append(row)

    if cache is not None:
        cache.save()

    traces = run_node_traces(trace_jobs)
    for target_idx, fires in zip(trace_targets, traces):
        row = out_cases[target_idx]
        row["actual_fires"] = fires
        row["behavioral_match"] = fires == row["expected_fires"]

    for row in out_cases:
        row["reason"] = _plain_reason(row, row["accepted"], row["semantic_match"], row["behavioral_match"], row["errors"])

    valid_rows = [r for r in out_cases if not r["expect_reject"]]
    reject_rows = [r for r in out_cases if r["expect_reject"]]

    def pct(num: int, den: int) -> float | None:
        return round(num / den, 4) if den else None

    per_category: dict[str, dict[str, Any]] = {}
    by_cat: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for r in out_cases:
        by_cat[r["category"]].append(r)
    for cat in sorted(by_cat):
        cr = by_cat[cat]
        cv = [r for r in cr if not r["expect_reject"]]
        cj = [r for r in cr if r["expect_reject"]]
        per_category[cat] = {
            "count": len(cr),
            "semantic_match": pct(sum(1 for r in cv if r["semantic_match"]), len(cv)),
            "behavioral_match": pct(sum(1 for r in cv if r["behavioral_match"]), len(cv)),
            "rejection_correctness": pct(sum(1 for r in cj if r["rejection_correctness"]), len(cj)),
        }

    mutations = None
    if MUTATION_REPORT.exists():
        try:
            mutations = json.loads(MUTATION_REPORT.read_text(encoding="utf-8"))
        except ValueError:
            mutations = None

    label = "PIPELINE TEST, NOT MODEL QUALITY" if provider.name == "fake" else f"REAL PROVIDER ({provider.name}/{provider.model})"
    return {
        "mode_label": label,
        "provider": provider.name,
        "model": provider.model,
        "repeats": repeats,
        "summary": {
            "total_cases": len(out_cases),
            "valid_cases": len(valid_rows),
            "reject_cases": len(reject_rows),
            "semantic_match": pct(sum(1 for r in valid_rows if r["semantic_match"]), len(valid_rows)),
            "behavioral_match": pct(sum(1 for r in valid_rows if r["behavioral_match"]), len(valid_rows)),
            "rejection_correctness": pct(sum(1 for r in out_cases if r["rejection_correctness"]), len(out_cases)),
            "false_reject_rate": pct(sum(1 for r in valid_rows if not r["accepted"]), len(valid_rows)),
            "false_accept_rate": pct(sum(1 for r in reject_rows if r["accepted"]), len(reject_rows)),
            "consistency_rate": pct(sum(1 for r in out_cases if r["consistent"]), len(out_cases)),
            "uncached_calls": metered.uncached_calls,
            "cache_hits": metered.cache_hits,
        },
        "per_category": per_category,
        "cases": out_cases,
        "mutations": mutations,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Visual eval runner producing evals/latest_report.json")
    parser.add_argument("--provider", default=os.getenv("LLM_PROVIDER", "fake"))
    parser.add_argument("--split", choices=["dev", "test", "all"], default="all")
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--delay-ms", type=int, default=4500)
    parser.add_argument("--max-calls", type=int, default=None)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--out", default=str(LATEST_REPORT))
    args = parser.parse_args()

    os.environ["LLM_PROVIDER"] = args.provider
    all_cases = json.loads(DATASET_JSON.read_text(encoding="utf-8"))
    cases = all_cases if args.split == "all" else [c for c in all_cases if c["split"] == args.split]

    if args.dry_run:
        print(f"DRY RUN: provider={args.provider} split={args.split} cases={len(cases)} repeats={args.repeats} max_calls={len(cases) * args.repeats} delay_ms={args.delay_ms} (0 calls made)")
        return

    delay = 0 if args.provider == "fake" else args.delay_ms
    try:
        provider = create_provider()
        report = asyncio.run(run_visual_eval(provider, cases, repeats=args.repeats, delay_ms=delay, max_calls=args.max_calls))
    except (ProviderError, BudgetExceededError) as exc:
        print(f"Eval stopped: {exc}")
        raise SystemExit(1) from exc

    encoded = json.dumps(report, separators=(",", ":")).encode("utf-8")
    if len(encoded) > MAX_REPORT_BYTES:
        raise SystemExit(f"Report exceeds {MAX_REPORT_BYTES} bytes ({len(encoded)} bytes)")

    out_path = Path(args.out)
    out_path.write_bytes(encoded)

    s = report["summary"]
    print(f"=== {report['mode_label']} ===")
    print(f"cases={s['total_cases']} valid={s['valid_cases']} reject={s['reject_cases']} repeats={report['repeats']}")
    print(f"semantic_match={s['semantic_match']*100:.1f}% behavioral_match={s['behavioral_match']*100:.1f}% rejection_correctness={s['rejection_correctness']*100:.1f}% consistency={s['consistency_rate']*100:.1f}%")
    print(f"Wrote {out_path} ({len(encoded)} bytes)")


if __name__ == "__main__":
    main()
