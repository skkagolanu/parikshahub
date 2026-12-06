CREATE TABLE fee_waivers (
  exam_id text NOT NULL,
  candidate_id text NOT NULL,
  granted_by text NOT NULL,
  PRIMARY KEY (exam_id, candidate_id)
);
CREATE TABLE applications (
  exam_id text NOT NULL,
  candidate_id text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  preferences text[] NOT NULL CHECK (cardinality(preferences) = 3),
  accessible boolean NOT NULL,
  scribe boolean NOT NULL,
  dob date NOT NULL,
  photo_key text NOT NULL,
  PRIMARY KEY (exam_id, candidate_id)
);
CREATE TABLE fee_intents (
  id uuid PRIMARY KEY,
  exam_id text NOT NULL,
  candidate_id text NOT NULL,
  amount_paise integer NOT NULL,
  state text NOT NULL,
  charge_id uuid UNIQUE,
  UNIQUE (exam_id, candidate_id),
  FOREIGN KEY (exam_id, candidate_id) REFERENCES applications,
  CHECK (
    (state = 'waived' AND amount_paise = 0 AND charge_id IS NULL)
    OR (state = 'pending' AND amount_paise = 50000 AND charge_id IS NULL)
    OR (state = 'paid' AND amount_paise = 50000 AND charge_id IS NOT NULL)
  )
);
CREATE TABLE payment_evidence (
  intent_id uuid NOT NULL REFERENCES fee_intents,
  evidence_id uuid NOT NULL,
  source text NOT NULL,
  reported_state text NOT NULL,
  charge_id uuid,
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (intent_id, source, evidence_id)
);
CREATE INDEX eligibility_by_application ON runtime_outbox ((payload->>'examId'), (payload->>'candidateId'))
  WHERE type='application.eligible';
