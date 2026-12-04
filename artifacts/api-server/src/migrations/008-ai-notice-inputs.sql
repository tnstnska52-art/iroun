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

CREATE INDEX IF NOT EXISTS iroun_audit_official_ai_source_idx ON iroun_audit(subject, id DESC)
  WHERE actor LIKE 'official-%' AND jsonb_typeof(data->'proposed') = 'object';
