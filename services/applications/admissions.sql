CREATE TABLE admission_closures (
  exam_id text PRIMARY KEY,
  state text NOT NULL CHECK (state IN ('closing','closed')),
  eligible_count integer CHECK (eligible_count >= 0),
  CHECK ((state='closed') = (eligible_count IS NOT NULL))
);
ALTER TABLE fee_intents ADD COLUMN payment_started boolean NOT NULL DEFAULT false;
UPDATE fee_intents SET payment_started=true WHERE state='pending';
CREATE INDEX pending_debits_by_exam ON fee_intents(exam_id) WHERE state='pending' AND payment_started;
