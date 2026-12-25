CREATE TABLE IF NOT EXISTS alerts (
    id bigserial PRIMARY KEY,
    rule_id text NOT NULL,
    symbol text NOT NULL,
    price numeric NOT NULL,
    volume bigint NOT NULL,
    matched jsonb NOT NULL,
    tick_ts timestamptz NOT NULL,
    fired_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_alerts_symbol_fired_at
    ON alerts (symbol, fired_at DESC);

CREATE INDEX IF NOT EXISTS idx_alerts_rule_id_fired_at
    ON alerts (rule_id, fired_at DESC);
