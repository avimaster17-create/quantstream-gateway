"""Contract tests against the shared fixtures/rules.json suite."""

from __future__ import annotations

import json
from pathlib import Path

from brain.validator import expand_symbol_groups, validate_rule

FIXTURES_PATH = Path(__file__).resolve().parents[2] / "fixtures" / "rules.json"


def test_shared_rule_contract_fixtures_match_python_validator() -> None:
    data = json.loads(FIXTURES_PATH.read_text(encoding="utf-8"))
    cases = data["cases"]
    assert len(cases) >= 24

    for case in cases:
        result = validate_rule(case["rule"])
        assert result["ok"] is case["expected"], (
            f'Fixture "{case["name"]}" expected ok={case["expected"]}, '
            f'got ok={result["ok"]} errors={result["errors"]}'
        )


def test_server_side_group_expansion() -> None:
    assert expand_symbol_groups(["tech"]) == ["AAPL", "NVDA", "MSFT", "TSLA"]
    assert expand_symbol_groups(["semis", "AAPL", "ev"]) == ["NVDA", "AAPL", "TSLA"]
    assert expand_symbol_groups(["unknown"]) == ["UNKNOWN"]
