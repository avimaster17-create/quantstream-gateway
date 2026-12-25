# QuantStream Rule Schema (Contract)

This document is the single source of truth shared by the **Node Engine** (`engine/rules.js`) and the **Python Brain** (`brain/validator.py`). Both validators are tested against the same fixtures in `fixtures/rules.json` and must agree on every case.

## Rule Object

```json
{
  "id": "tech-vol-spike",
  "name": "Tech volume spike with price drop",
  "symbols": ["AAPL", "NVDA", "MSFT", "TSLA"],
  "cooldown_ms": 5000,
  "when": {
    "all": [
      { "field": "volume_change_pct", "op": ">", "value": 300 },
      { "field": "price_change_pct", "op": "<", "value": 0 }
    ]
  }
}
```

### Top-level properties (exact set — no extra keys allowed)

| Property | Type | Constraint |
|----------|------|------------|
| `id` | `string` | Non-empty after trimming |
| `name` | `string` | Non-empty after trimming |
| `symbols` | `string[]` | Non-empty array; every symbol must be in the server-side universe |
| `cooldown_ms` | `number` | Finite number, `>= 0` (booleans rejected) |
| `when` | `object` | Root AST node |

### Server-side Symbol Universe & Groups

- Allowed symbols: `AAPL`, `NVDA`, `MSFT`, `TSLA`.
- Group expansion (done **server-side** in `brain/validator.py`, never trusted to the LLM):
  - `"tech"` → `["AAPL", "NVDA", "MSFT", "TSLA"]`
  - `"ev"` → `["TSLA"]`
  - `"semis"` → `["NVDA"]`
  - `"mega"` → `["AAPL", "MSFT"]`

Stored rules in Redis hash `rules` (field = rule `id`, value = JSON string) must always contain **expanded** ticker symbols only.

## AST (`when`) Grammar

No `eval()`, no `new Function()`, no code strings. Every node is one of:

1. **Logical AND**: `{ "all": [ <node>, ... ] }` — non-empty array, no extra keys.
2. **Logical OR**: `{ "any": [ <node>, ... ] }` — non-empty array, no extra keys.
3. **Logical NOT**: `{ "not": <node> }` — single child object, no extra keys.
4. **Leaf comparison**: `{ "field": <field>, "op": <op>, "value": <number> }` — exact keys only.

Combinators (`all`, `any`, `not`) cannot be mixed in the same object.

### Allowed fields

| Field | Meaning |
|-------|---------|
| `price` | Current tick price |
| `volume` | Current tick volume |
| `price_change_pct` | Percent change vs previous tick of the same symbol (`null` on first tick) |
| `volume_change_pct` | Percent change vs rolling average of last `N=20` volumes of the same symbol, excluding current (`null` on first tick) |

### Allowed operators

`>`, `>=`, `<`, `<=`, `==`, `!=`

### Structural limits

- **Maximum AST depth**: `5` (root `when` node is depth `1`).
- **Maximum leaf nodes**: `20` across the entire `when` tree.
- **`value`**: finite JSON number (booleans, strings, `NaN`, and `Infinity` are rejected).
