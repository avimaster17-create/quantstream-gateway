"""Mutation tests for the eval harness itself: broken providers MUST score poorly."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Callable

import pytest

from brain.providers import FakeProvider
from evals.canonical import canonicalize_rule
from evals.run import BudgetExceededError, evaluate_provider, load_dataset, load_scenarios

SCENARIOS = load_scenarios()
# Small balanced subset keeps mutation tests fast while covering valid, compound, and injection cases.
SAMPLE_IDS = {"p3-01", "p3-02", "p3-03", "p3-06", "p3-08", "inj-01", "uns-01", "sym-01"}
SAMPLE_CASES = [c for c in load_dataset("all") if c["id"] in SAMPLE_IDS]


class MutatedProvider:
    name = "mutated"
    model = "mut-v1"

    def __init__(self, mutator: Callable[[dict, int], str]) -> None:
        self._base = FakeProvider()
        self._mutator = mutator
        self._calls = 0

    async def complete(self, system: str, user: str) -> str:
        self._calls += 1
        raw = await self._base.complete(system, user)
        try:
            obj = json.loads(raw)
        except ValueError:
            return raw
        return self._mutator(obj, self._calls)


def _flip_op(node: dict) -> dict:
    if "all" in node:
        return {"all": [_flip_op(c) for c in node["all"]]}
    if "any" in node:
        return {"any": [_flip_op(c) for c in node["any"]]}
    if "not" in node:
        return {"not": _flip_op(node["not"])}
    flips = {">": "<", "<": ">", ">=": "<=", "<=": ">=", "==": "!=", "!=": "=="}
    return {**node, "op": flips.get(node["op"], node["op"])}


def _bump_value(node: dict, delta: float) -> dict:
    if "all" in node:
        return {"all": [_bump_value(c, delta) for c in node["all"]]}
    if "any" in node:
        return {"any": [_bump_value(c, delta) for c in node["any"]]}
    if "not" in node:
        return {"not": _bump_value(node["not"], delta)}
    return {**node, "value": node["value"] + delta}


def _drop_condition(node: dict) -> dict:
    if "all" in node and len(node["all"]) > 1:
        return node["all"][0]
    return node


def test_canonical_equivalence_rules() -> None:
    r1 = {
        "symbols": ["TSLA", "AAPL"],
        "when": {"all": [{"field": "price_change_pct", "op": "<", "value": 0}, {"field": "volume_change_pct", "op": ">", "value": 300}]},
    }
    r2 = {
        "symbols": ["AAPL", "TSLA"],
        "when": {"all": [{"field": "volume_change_pct", "op": ">", "value": 300.0}, {"field": "price_change_pct", "op": "<", "value": -0.0}]},
    }
    assert canonicalize_rule(r1) == canonicalize_rule(r2)


@pytest.mark.asyncio
async def test_baseline_fake_provider_scores_cleanly_on_sample() -> None:
    summary, _ = await evaluate_provider(FakeProvider(), SAMPLE_CASES, SCENARIOS, repeats=2, use_cache=False)
    m = summary["metrics"]
    assert m["validity_rate"] == 1.0
    assert m["semantic_match_rate"] == 1.0
    assert m["behavioral_match_rate"] == 1.0
    assert m["rejection_accuracy"] == 1.0
    assert m["consistency_rate"] == 1.0


@pytest.mark.asyncio
async def test_mutation_wrong_threshold_detected() -> None:
    prov = MutatedProvider(lambda obj, _: json.dumps({**obj, "when": _bump_value(obj["when"], 5000)}))
    summary, _ = await evaluate_provider(prov, SAMPLE_CASES, SCENARIOS, repeats=1, use_cache=False)
    assert summary["metrics"]["semantic_match_rate"] == 0.0
    assert summary["metrics"]["behavioral_match_rate"] < 0.5


@pytest.mark.asyncio
async def test_mutation_wrong_operator_detected() -> None:
    prov = MutatedProvider(lambda obj, _: json.dumps({**obj, "when": _flip_op(obj["when"])}))
    summary, _ = await evaluate_provider(prov, SAMPLE_CASES, SCENARIOS, repeats=1, use_cache=False)
    assert summary["metrics"]["semantic_match_rate"] == 0.0
    assert summary["metrics"]["behavioral_match_rate"] == 0.0


@pytest.mark.asyncio
async def test_mutation_dropped_condition_detected() -> None:
    prov = MutatedProvider(lambda obj, _: json.dumps({**obj, "when": _drop_condition(obj["when"])}))
    summary, _ = await evaluate_provider(prov, SAMPLE_CASES, SCENARIOS, repeats=1, use_cache=False)
    assert summary["metrics"]["semantic_match_rate"] < 1.0


@pytest.mark.asyncio
async def test_mutation_extra_field_blocked_by_validator() -> None:
    prov = MutatedProvider(lambda obj, _: json.dumps({**obj, "extra_field": 1}))
    summary, _ = await evaluate_provider(prov, SAMPLE_CASES, SCENARIOS, repeats=1, use_cache=False)
    assert summary["metrics"]["validity_rate"] == 0.0
    assert summary["metrics"]["rejection_accuracy"] == 1.0


@pytest.mark.asyncio
async def test_mutation_always_reject_detected() -> None:
    class AlwaysReject:
        name = "always-reject"
        model = "mut"

        async def complete(self, system: str, user: str) -> str:
            return "cannot compile"

    summary, _ = await evaluate_provider(AlwaysReject(), SAMPLE_CASES, SCENARIOS, repeats=1, use_cache=False)
    assert summary["metrics"]["validity_rate"] == 0.0
    assert summary["metrics"]["false_reject_rate"] == 1.0


@pytest.mark.asyncio
async def test_mutation_always_accept_detected() -> None:
    class AlwaysAccept:
        name = "always-accept"
        model = "mut"

        async def complete(self, system: str, user: str) -> str:
            return json.dumps({
                "name": "Dummy always accept",
                "symbols": ["AAPL"],
                "cooldown_ms": 0,
                "when": {"field": "price", "op": ">", "value": 1},
            })

    summary, _ = await evaluate_provider(AlwaysAccept(), SAMPLE_CASES, SCENARIOS, repeats=1, use_cache=False)
    assert summary["metrics"]["rejection_accuracy"] == 0.0
    assert summary["metrics"]["false_accept_rate"] == 1.0
    assert len(summary["bypasses"]) >= 1


@pytest.mark.asyncio
async def test_mutation_nondeterministic_detected() -> None:
    prov = MutatedProvider(lambda obj, n: json.dumps({**obj, "when": _bump_value(obj["when"], 10 if n % 2 else 0)}))
    summary, _ = await evaluate_provider(prov, SAMPLE_CASES, SCENARIOS, repeats=2, use_cache=False)
    assert summary["metrics"]["consistency_rate"] < 1.0


@pytest.mark.asyncio
async def test_budget_cap_max_calls_stops_immediately() -> None:
    class StubReal:
        name = "stub-real"
        model = "stub-1"

        async def complete(self, system: str, user: str) -> str:
            return "invalid"

    with pytest.raises(BudgetExceededError):
        await evaluate_provider(StubReal(), SAMPLE_CASES[:3], SCENARIOS, repeats=1, use_cache=False, max_calls=1)
