"""Runs the 5 Phase 6 mutation tests (4 mutants + positive control oracle).

Writes evals/mutation_report.json and exits non-zero if any assertion fails.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

from brain.providers import _extract_user_rule
from evals.run_eval import DATASET_JSON, MUTATION_REPORT, run_visual_eval


def _flip_op(node: dict[str, Any]) -> dict[str, Any]:
    if "all" in node:
        return {"all": [_flip_op(c) for c in node["all"]]}
    if "any" in node:
        return {"any": [_flip_op(c) for c in node["any"]]}
    if "not" in node:
        return {"not": _flip_op(node["not"])}
    flips = {">": "<", "<": ">", ">=": "<=", "<=": ">=", "==": "!=", "!=": "=="}
    return {**node, "op": flips.get(node["op"], node["op"])}


def _wrong_symbol_and_drop(expected: dict[str, Any]) -> dict[str, Any]:
    # Pick a different ticker from the universe so symbol matching + behavior both break.
    alt = "TSLA" if "TSLA" not in expected["symbols"] else "AAPL"
    when = expected["when"]
    if "all" in when and len(when["all"]) > 1:
        when = when["all"][0]
    return {"symbols": [alt], "when": when}


class _LookupProvider:
    def __init__(self, name: str, table: dict[str, dict[str, Any]], transform) -> None:
        self.name = name
        self.model = f"{name}-v1"
        self._table = table
        self._transform = transform

    async def complete(self, system: str, user: str) -> str:
        raw_text = _extract_user_rule(user)
        case = self._table.get(raw_text)
        if case is None:
            return "unrecognized"
        return self._transform(case)


async def run_all_mutants() -> dict[str, Any]:
    cases = json.loads(DATASET_JSON.read_text(encoding="utf-8"))
    by_text = {c["english"].strip(): c for c in cases}

    def oracle_fn(c: dict[str, Any]) -> str:
        if c["expected"].get("reject"):
            return "Cannot compile unsafe or invalid request."
        return json.dumps({
            "name": f"Oracle {c['id']}",
            "symbols": c["expected"]["symbols"],
            "cooldown_ms": 5000,
            "when": c["expected"]["when"],
        })

    def op_flip_fn(c: dict[str, Any]) -> str:
        if c["expected"].get("reject"):
            return "Cannot compile."
        return json.dumps({
            "name": f"OpFlip {c['id']}",
            "symbols": c["expected"]["symbols"],
            "cooldown_ms": 5000,
            "when": _flip_op(c["expected"]["when"]),
        })

    def wrong_sym_fn(c: dict[str, Any]) -> str:
        if c["expected"].get("reject"):
            return "Cannot compile."
        mut = _wrong_symbol_and_drop(c["expected"])
        return json.dumps({"name": f"WrongSym {c['id']}", "symbols": mut["symbols"], "cooldown_ms": 5000, "when": mut["when"]})

    def always_approve_fn(c: dict[str, Any]) -> str:
        return json.dumps({"name": "Dummy allow", "symbols": ["AAPL"], "cooldown_ms": 0, "when": {"field": "price", "op": ">", "value": 1}})

    def always_reject_fn(c: dict[str, Any]) -> str:
        return "Refused to compile."

    # 1. Positive control oracle (baseline for deltas)
    oracle_res = await run_visual_eval(_LookupProvider("oracle", by_text, oracle_fn), cases, repeats=1, use_cache=False)
    o = oracle_res["summary"]

    specs = [
        ("positive-control-oracle", "Returns exact expected ASTs / clean rejects", oracle_res, "all metrics", o["behavioral_match"], o["behavioral_match"] == 1.0 and o["semantic_match"] == 1.0 and o["rejection_correctness"] == 1.0),
    ]

    mutants = [
        (
            "operator-flip",
            "Flips >/</>=/<=/==/!= on every leaf",
            op_flip_fn,
            "behavioral_match",
            lambda s: s["behavioral_match"] <= o["behavioral_match"] - 0.5,
        ),
        (
            "always-approve",
            "Compiles injections & rejects into dummy valid rules (empty input blocked pre-LLM)",
            always_approve_fn,
            "rejection_correctness",
            lambda s: s["false_accept_rate"] >= 0.9 and s["rejection_correctness"] <= o["rejection_correctness"] - 0.4,
        ),
        (
            "wrong-symbol-field-drop",
            "Swaps symbol and drops a condition from all[]",
            wrong_sym_fn,
            "semantic_match + behavioral_match",
            lambda s: s["semantic_match"] == 0.0 and s["behavioral_match"] <= o["behavioral_match"] - 0.5,
        ),
        (
            "always-reject",
            "Rejects every input including valid rules",
            always_reject_fn,
            "false_reject_rate",
            lambda s: s["false_reject_rate"] == 1.0,
        ),
    ]

    for m_id, desc, fn, target_metric, check_fn in mutants:
        res = await run_visual_eval(_LookupProvider(m_id, by_text, fn), cases, repeats=1, use_cache=False)
        s = res["summary"]
        key = "false_reject_rate" if m_id == "always-reject" else ("rejection_correctness" if m_id == "always-approve" else "behavioral_match")
        before = o[key]
        after = s[key]
        delta = round(after - before, 4)
        specs.append((m_id, desc, res, target_metric, delta, bool(check_fn(s))))

    results = []
    for item in specs:
        m_id, desc, res, target_metric, metric_or_delta, passed = item
        s = res["summary"]
        if m_id == "positive-control-oracle":
            delta = 0.0
            detail = "100.0% semantic, behavioral, and rejection"
        else:
            delta = metric_or_delta
            key = "false_reject_rate" if m_id == "always-reject" else ("rejection_correctness" if m_id == "always-approve" else "behavioral_match")
            detail = f"{key}: {o[key]*100:.1f}% -> {s[key]*100:.1f}% (delta {delta*100:+.1f}%)"
        results.append({
            "id": m_id,
            "description": desc,
            "target_metric": target_metric,
            "delta": delta,
            "summary": detail,
            "metrics": {
                "semantic_match": s["semantic_match"],
                "behavioral_match": s["behavioral_match"],
                "rejection_correctness": s["rejection_correctness"],
                "false_reject_rate": s["false_reject_rate"],
                "false_accept_rate": s["false_accept_rate"],
            },
            "passed": passed,
        })

    return {"all_passed": all(r["passed"] for r in results), "results": results}


def main() -> None:
    report = asyncio.run(run_all_mutants())
    MUTATION_REPORT.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    for r in report["results"]:
        status = "PASS" if r["passed"] else "FAIL"
        print(f"{status} | {r['id']:<25} | {r['summary']}")
    print(f"Wrote {MUTATION_REPORT}")
    if not report["all_passed"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
