CREATE TABLE IF NOT EXISTS doctor_runs (
  id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
  report jsonb NOT NULL,
  started_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL CHECK (state IN ('pending', 'approved', 'rejected')),
  origin text NOT NULL CHECK (origin IN ('reference', 'community')),
  submitter text,
  CHECK ((origin = 'community') = (submitter IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS doctor_public_runs
  ON doctor_runs (started_at DESC, id) WHERE state = 'approved';
CREATE INDEX IF NOT EXISTS doctor_pending_runs
  ON doctor_runs (received_at) WHERE state = 'pending';
