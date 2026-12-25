"""Hand-written rule validator matching engine/rules.js exactly."""

from __future__ import annotations

import math
from typing import Any

ALLOWED_FIELDS = frozenset({"price", "volume", "price_change_pct", "volume_change_pct"})
ALLOWED_OPS = frozenset({">", ">=", "<", "<=", "==", "!="})
SYMBOL_UNIVERSE = frozenset({"AAPL", "NVDA", "MSFT", "TSLA"})
ALLOWED_RULE_KEYS = frozenset({"id", "name", "symbols", "cooldown_ms", "when"})
MAX_DEPTH = 5
MAX_LEAVES = 20

# Server-side group expansion keeps symbol authorization out of LLM prompts.
SYMBOL_GROUPS: dict[str, list[str]] = {
    "tech": ["AAPL", "NVDA", "MSFT", "TSLA"],
    "ev": ["TSLA"],
    "semis": ["NVDA"],
    "mega": ["AAPL", "MSFT"],
}


def _is_finite_number(value: Any) -> bool:
    # In Python bool subclasses int, so exclude booleans explicitly.
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def expand_symbol_groups(raw_symbols: list[str]) -> list[str]:
    """Expand known lowercase group names (e.g. 'tech') server-side, preserving order."""
    expanded: list[str] = []
    seen: set[str] = set()
    for item in raw_symbols:
        if not isinstance(item, str):
            expanded.append(item)
            continue
        key = item.strip().lower()
        members = SYMBOL_GROUPS.get(key)
        candidates = members if members is not None else [item.strip().upper()]
        for sym in candidates:
            if sym not in seen:
                seen.add(sym)
                expanded.append(sym)
    return expanded


def _validate_node(node: Any, depth: int, counts: dict[str, int], path: str, errors: list[str]) -> None:
    if not isinstance(node, dict):
        errors.append(f"{path}: must be an object")
        return

    if depth > MAX_DEPTH:
        errors.append(f"{path}: exceeds max AST depth of {MAX_DEPTH}")
        return

    keys = list(node.keys())
    has_all = "all" in node
    has_any = "any" in node
    has_not = "not" in node
    combinator_count = int(has_all) + int(has_any) + int(has_not)

    if combinator_count > 1:
        errors.append(f"{path}: cannot mix combinators (all, any, not) in the same node")
        return

    if has_all or has_any:
        key = "all" if has_all else "any"
        if len(keys) != 1:
            errors.append(f'{path}: combinator "{key}" cannot have extra properties')
            return
        children = node[key]
        if not isinstance(children, list) or len(children) == 0:
            errors.append(f"{path}.{key}: must be a non-empty array")
            return
        for i, child in enumerate(children):
            _validate_node(child, depth + 1, counts, f"{path}.{key}[{i}]", errors)
        return

    if has_not:
        if len(keys) != 1:
            errors.append(f'{path}: combinator "not" cannot have extra properties')
            return
        _validate_node(node["not"], depth + 1, counts, f"{path}.not", errors)
        return

    counts["leaves"] += 1
    if counts["leaves"] > MAX_LEAVES:
        errors.append(f"{path}: exceeds max leaf count of {MAX_LEAVES}")
        return

    for key in keys:
        if key not in ("field", "op", "value"):
            errors.append(f'{path}: unexpected property "{key}"')

    field = node.get("field")
    op = node.get("op")
    value = node.get("value")

    if not isinstance(field, str) or field not in ALLOWED_FIELDS:
        errors.append(f'{path}.field: unknown field "{field}"')
    if not isinstance(op, str) or op not in ALLOWED_OPS:
        errors.append(f'{path}.op: unknown operator "{op}"')
    if not _is_finite_number(value):
        errors.append(f"{path}.value: must be a finite number")


def validate_rule(rule: Any) -> dict[str, Any]:
    """Validate an untrusted rule object and return {'ok': bool, 'errors': list[str]}."""
    errors: list[str] = []

    if not isinstance(rule, dict):
        return {"ok": False, "errors": ["rule: must be an object"]}

    for key in rule:
        if key not in ALLOWED_RULE_KEYS:
            errors.append(f"{key}: unexpected top-level property")

    rule_id = rule.get("id")
    if not isinstance(rule_id, str) or not rule_id.strip():
        errors.append("id: must be a non-empty string")

    name = rule.get("name")
    if not isinstance(name, str) or not name.strip():
        errors.append("name: must be a non-empty string")

    symbols = rule.get("symbols")
    if not isinstance(symbols, list) or len(symbols) == 0:
        errors.append("symbols: must be a non-empty array of strings")
    else:
        for i, sym in enumerate(symbols):
            if not isinstance(sym, str) or not sym.strip():
                errors.append(f"symbols[{i}]: must be a non-empty string")
            elif sym not in SYMBOL_UNIVERSE:
                errors.append(f'symbols[{i}]: symbol "{sym}" is not in allowed universe')

    cooldown = rule.get("cooldown_ms")
    if not _is_finite_number(cooldown) or cooldown < 0:
        errors.append("cooldown_ms: must be a non-negative finite number")

    when = rule.get("when")
    if not isinstance(when, dict):
        errors.append("when: must be an object")
    else:
        _validate_node(when, 1, {"leaves": 0}, "when", errors)

    return {"ok": len(errors) == 0, "errors": errors}
