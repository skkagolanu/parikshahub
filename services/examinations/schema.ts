export const examinationSchema = `
CREATE TABLE IF NOT EXISTS closed_admissions (
  exam_id text PRIMARY KEY,
  eligible_count integer NOT NULL CHECK (eligible_count >= 0)
);
CREATE TABLE IF NOT EXISTS eligible_applicants (
  exam_id text NOT NULL,
  candidate_id text NOT NULL,
  applicant jsonb NOT NULL,
  PRIMARY KEY (exam_id, candidate_id)
);
CREATE TABLE IF NOT EXISTS seat_inventory (
  exam_id text NOT NULL,
  centre text NOT NULL,
  shift integer NOT NULL CHECK (shift BETWEEN 1 AND 3),
  number integer NOT NULL CHECK (number > 0),
  seat jsonb NOT NULL,
  PRIMARY KEY (exam_id, centre, shift, number)
);
CREATE TABLE IF NOT EXISTS allocations (
  exam_id text PRIMARY KEY,
  expected integer NOT NULL CHECK (expected > 0),
  state text NOT NULL CHECK (state IN ('queued','allocated','shortage')),
  applicants jsonb NOT NULL,
  seats jsonb NOT NULL,
  digest text,
  replays integer NOT NULL DEFAULT 0,
  shortage jsonb NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS assignments (
  exam_id text NOT NULL REFERENCES allocations,
  candidate_id text NOT NULL,
  centre text NOT NULL,
  shift integer NOT NULL,
  number integer NOT NULL,
  token uuid NOT NULL UNIQUE,
  object_key text,
  object_hash text,
  PRIMARY KEY (exam_id,candidate_id),
  UNIQUE (exam_id,centre,shift,number),
  FOREIGN KEY (exam_id,centre,shift,number) REFERENCES seat_inventory
);
CREATE TABLE IF NOT EXISTS card_crash_faults (
  exam_id text PRIMARY KEY,
  armed boolean NOT NULL DEFAULT true,
  after_ready integer NOT NULL DEFAULT 0,
  candidate_id text,
  worker text,
  fired_at timestamptz
);`
