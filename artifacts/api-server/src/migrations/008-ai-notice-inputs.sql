CREATE TABLE IF NOT EXISTS iroun_ai_notice_inputs (
  benefit_id text PRIMARY KEY REFERENCES iroun_benefits(id) ON DELETE CASCADE,
  input_text text NOT NULL,
  input_hash text NOT NULL,
  processed_hash text,
  first_seen_at timestamptz,
  observed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS iroun_ai_notice_daily_usage (
  day date PRIMARY KEY,
  calls integer NOT NULL CHECK (calls > 0)
);
