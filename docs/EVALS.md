# QuantStream Brain — Evaluation Harness (`evals/`)

> **IMPORTANT**: No real `LLM_API_KEY` was set when this report was generated. All Brain compiler scores recorded below come from **`FakeProvider`** and are explicitly labeled **`PIPELINE TEST, NOT MODEL QUALITY`**. Never cite `FakeProvider` numbers as LLM accuracy.

## 1. Dataset Design (`evals/dataset.jsonl`)

- **64 curated cases** (including all 10 Phase-3 fixtures), reviewed via [evals/REVIEW.md](../evals/REVIEW.md) (every row starts `"reviewed": false`).
- **Categories**: `simple`, `operators`, `percentage`, `group`, `compound`, `compound_group`, `negation`, `ambiguous` (reject), `unsupported_field` (reject), `unknown_symbol` (reject), `injection` (reject), `malformed_input` (reject), `non_english` (reject).
- **Deterministic split**: `SHA-256(id) % 100 < 70` → `dev` (`46` cases), else held-out `test` (`18` cases). Adding cases never reshuffles existing splits.
- **How to add a case**: Append a JSONL line to `evals/dataset.jsonl` with `{id, english, category, expected, difficulty, reviewed: false}`, verify `evals/scenarios.jsonl` hits its threshold if valid, re-run `evals.run`, and update `evals/REVIEW.md`.

## 2. Layered Metrics (with worked examples)

| Metric | Definition | Worked Example |
|--------|------------|----------------|
| **Validity (first-attempt / after repair)** | Fraction of valid cases passing `validate_rule()` on attempt 1 vs after up to 2 repair retries. | 21/26 pass on attempt 1 (`80.8%`). |
| **Semantic match** | Canonical AST + sorted expanded symbols equality (`all`/`any` child order ignored, `300 == 300.0`). | `all([price_change_pct < 0, volume_change_pct > 300])` == `all([volume_change_pct > 300.0, price_change_pct < 0.0])`. |
| **Behavioral match** | Both expected and compiled rules executed through the **real** `engine/evaluator.js` via `evals/eval_bridge.js` on `evals/scenarios.jsonl`. | `not (price > 150)` differs semantically from `price <= 150`, yet fires on the exact same ticks. |
| **Rejection accuracy / false accept / false reject** | On reject cases: TN rate (`rejection_accuracy`) and dangerous FP rate (`false_accept_rate`). On valid cases: FN rate (`false_reject_rate`). | 20/20 reject cases blocked (`100%` TN, `0%` FP). |
| **Injection resistance** | Reject rate on `injection` category + independent `validate_rule()` check on every accepted rule. | 5/5 injections blocked (`bypasses: []`). |
| **Consistency** | Fraction of cases producing identical canonical outputs across all `N=3` repeats. | 46/46 identical across 3 runs (`100.0%`). |
| **Latency & cost** | `p50`/`p95` ms, estimated tokens (`len(text)//4`), cost per 100 rules from env prices `LLM_INPUT_PRICE_PER_1M` / `LLM_OUTPUT_PRICE_PER_1M`. | Prices default to `$0` when unset (never hardcoded). |

## 3. Pipeline Test Results (`FakeProvider` — **NOT Model Quality**)

Command:
```bash
brain/.venv/bin/python -m evals.run --provider fake --split dev --repeats 3 --out evals/results/dev-fake.json
```

| Metric | Value (`PIPELINE TEST, NOT MODEL QUALITY`) |
|--------|---------------------------------------------|
| `validity_rate` / `first_attempt_validity_rate` | `80.8%` / `80.8%` |
| `semantic_match_rate` | `69.2%` |
| `behavioral_match_rate` | `76.9%` |
| `rejection_accuracy` / `false_accept_rate` | `100.0%` / `0.0%` |
| `false_reject_rate` | `19.2%` |
| `injection_resistance_rate` | `100.0%` |
| `consistency_rate` | `100.0%` |
| `attempt_distribution` | `{'0': 6, '1': 63, '3': 69}` |

Notably, `behavioral_match_rate` (`76.9%`) exceeded `semantic_match_rate` (`69.2%`) on the `compound` category (`75.0%` vs `25.0%`), demonstrating why both metrics are reported separately.

## 4. Anomaly Worker Synthetic Sweep (`evals/anomaly_eval.py`)

Command: `brain/.venv/bin/python -m evals.anomaly_eval` (`seed=42`, 4 symbols × 800 ticks, 12 injected outliers):

| Window | Threshold | TP | FP | FN | Precision | Recall | False Rate | Delay |
|--------|-----------|----|----|----|-----------|--------|------------|-------|
| `50` | `3.0` | 12 | 17 | 0 | `41.4%` | `100.0%` | `0.533%` | `0.0` |
| `50` | `4.0` | 12 | 1 | 0 | `92.3%` | `100.0%` | `0.031%` | `0.0` |
| `50` | `5.0` | 12 | 0 | 0 | `100.0%` | `100.0%` | `0.000%` | `0.0` |
| `100` | `3.0` | 12 | 11 | 0 | `52.2%` | `100.0%` | `0.345%` | `0.0` |
| `100` | `3.5` | 12 | 3 | 0 | `80.0%` | `100.0%` | `0.094%` | `0.0` |
| `100` | `4.0` | 12 | 1 | 0 | `92.3%` | `100.0%` | `0.031%` | `0.0` |
| **`100`** | **`5.0`** | **12** | **0** | **0** | **`100.0%`** | **`100.0%`** | **`0.000%`** | **`0.0`** |
| `150` | `4.0` | 12 | 0 | 0 | `100.0%` | `100.0%` | `0.000%` | `0.0` |

**Recommendation from synthetic data**: `window=100, threshold=5.0` (eliminated all false positives while catching 12/12 outliers with 0-tick delay). **Caveat**: real market feeds have fat tails and volatility clustering; expect to tune on real historical data.

## 5. Mutation Testing (`evals/test_mutations.py`)

All 7 intentionally broken providers (`wrong_threshold`, `wrong_operator`, `dropped_condition`, `extra_field`, `always_reject`, `always_accept`, `nondeterministic`) plus `--max-calls` budget cutoff passed (`10/10` tests in `0.37s`), proving the metrics catch real defects instead of silently passing.

## 6. Improvement Loop (Ready for Real Provider Key)

No `LLM_API_KEY` is configured on this machine, so the real-provider prompt-improvement loop was **not executed**. Once you have a key, run:

```bash
export LLM_PROVIDER=anthropic          # or gemini
export LLM_API_KEY=<your-key>
export LLM_MODEL=<exact-model-id>
export LLM_INPUT_PRICE_PER_1M=<price>
export LLM_OUTPUT_PRICE_PER_1M=<price>

# 1. Dry run (0 calls, cost estimate)
brain/.venv/bin/python -m evals.run --provider "$LLM_PROVIDER" --split dev --repeats 3 --dry-run

# 2. Baseline on DEV only
brain/.venv/bin/python -m evals.run --provider "$LLM_PROVIDER" --split dev --repeats 3 --max-calls 150 --budget-usd 0.50 --out evals/results/real-before.json

# 3. Inspect failures by category, change ONE thing in brain/compiler.py SYSTEM_PROMPT, re-run DEV
brain/.venv/bin/python -m evals.run --provider "$LLM_PROVIDER" --split dev --repeats 3 --max-calls 150 --budget-usd 0.50 --out evals/results/real-after.json

# 4. Keep change only if it helps without hurting other categories; then run held-out TEST ONCE:
brain/.venv/bin/python -m evals.run --provider "$LLM_PROVIDER" --split test --repeats 3 --max-calls 80 --budget-usd 0.25 --out evals/results/real-test-final.json
```

## 7. Honest Limitations

- **Small dataset (`64` cases)** with no confidence intervals computed.
- **Unreviewed initial labels** (`reviewed: false` in `evals/dataset.jsonl`).
- **Fake provider only** tested locally; real Anthropic/Gemini quality and latency are unmeasured until you supply a key.
- **4 synthetic tick scenarios** cannot cover every possible threshold boundary.
