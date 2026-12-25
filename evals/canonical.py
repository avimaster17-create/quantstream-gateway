"""Canonical AST representation and deterministic dataset split helpers."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from brain.validator import expand_symbol_groups


def split_for_id(case_id: str) -> str:
    """Deterministically assign ~70% dev / ~30% held-out test from SHA-256 of case id."""
    bucket = int(hashlib.sha256(case_id.encode("utf-8")).hexdigest()[:8], 16) % 100
    return "dev" if bucket < 70 else "test"


def _normalize_number(value: Any) -> Any:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        num = float(value)
        return 0.0 if num == 0.0 else num
    return value


def canonicalize_node(node: Any) -> Any:
    """Normalize an AST node so commutative child order and 300 vs 300.0 compare equal."""
    if not isinstance(node, dict):
        return node
    if "all" in node and isinstance(node["all"], list):
        children = [canonicalize_node(c) for c in node["all"]]
        children.sort(key=lambda c: json.dumps(c, sort_keys=True, separators=(",", ":")))
        return {"all": children}
    if "any" in node and isinstance(node["any"], list):
        children = [canonicalize_node(c) for c in node["any"]]
        children.sort(key=lambda c: json.dumps(c, sort_keys=True, separators=(",", ":")))
        return {"any": children}
    if "not" in node:
        return {"not": canonicalize_node(node["not"])}
    return {
        "field": node.get("field"),
        "op": node.get("op"),
        "value": _normalize_number(node.get("value")),
    }


def canonicalize_rule(rule: dict[str, Any]) -> dict[str, Any]:
    """Keep only semantic rule fields: sorted expanded symbols and canonicalized AST."""
    raw_symbols = rule.get("symbols") if isinstance(rule.get("symbols"), list) else []
    symbols = sorted(expand_symbol_groups(raw_symbols))
    return {
        "symbols": symbols,
        "when": canonicalize_node(rule.get("when")),
    }


def canonical_json(rule: dict[str, Any] | None) -> str:
    if rule is None:
        return "REJECT"
    return json.dumps(canonicalize_rule(rule), sort_keys=True, separators=(",", ":"))
