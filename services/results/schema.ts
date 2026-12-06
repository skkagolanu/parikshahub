export const schema = `
CREATE TABLE IF NOT EXISTS attendance (
 exam text NOT NULL, candidate text NOT NULL, shift smallint NOT NULL CHECK (shift BETWEEN 1 AND 3),
 dob date NOT NULL, PRIMARY KEY(exam,candidate)
);
CREATE TABLE IF NOT EXISTS exam_rosters (
 exam text PRIMARY KEY, expected_count int NOT NULL CHECK(expected_count > 0)
);
CREATE TABLE IF NOT EXISTS scan_uploads (
 id uuid PRIMARY KEY, exam text NOT NULL, hub text NOT NULL, hash text NOT NULL, size int NOT NULL,
 received int NOT NULL DEFAULT 0, state text NOT NULL DEFAULT 'open', error text, sheet_count int,
 UNIQUE(exam,hub,hash)
);
CREATE TABLE IF NOT EXISTS scan_chunks (
 upload uuid NOT NULL REFERENCES scan_uploads, position int NOT NULL, size int NOT NULL, hash text NOT NULL,
 PRIMARY KEY(upload,position)
);
CREATE TABLE IF NOT EXISTS scanned_sheets (
 exam text NOT NULL, candidate text NOT NULL, image_hash text NOT NULL, answers text NOT NULL,
 PRIMARY KEY(exam,candidate), FOREIGN KEY(exam,candidate) REFERENCES attendance
);
CREATE TABLE IF NOT EXISTS scan_conflicts (
 exam text NOT NULL, candidate text NOT NULL, image_hash text NOT NULL,
 PRIMARY KEY(exam,candidate,image_hash)
);
CREATE TABLE IF NOT EXISTS exam_keys (
 exam text NOT NULL, version int NOT NULL CHECK(version > 0), paper jsonb NOT NULL, reason text NOT NULL,
 is_final boolean NOT NULL, scored boolean NOT NULL DEFAULT false, PRIMARY KEY(exam,version)
);
CREATE TABLE IF NOT EXISTS scored_marks (
 exam text NOT NULL, version int NOT NULL, candidate text NOT NULL, detail jsonb NOT NULL,
 PRIMARY KEY(exam,version,candidate), FOREIGN KEY(exam,version) REFERENCES exam_keys
);
CREATE TABLE IF NOT EXISTS publications (
 exam text PRIMARY KEY, version int NOT NULL, at timestamptz NOT NULL,
 FOREIGN KEY(exam,version) REFERENCES exam_keys
);
CREATE TABLE IF NOT EXISTS result_clocks (exam text PRIMARY KEY, at timestamptz NOT NULL);
`;

export const normalisationMigration = `
CREATE TABLE normalisation_policies (
 id text PRIMARY KEY, algorithm text NOT NULL CHECK (algorithm='population-zscore'),
 zero_variance text NOT NULL CHECK (zero_variance='overall-mean'),
 decimal_places integer NOT NULL CHECK (decimal_places BETWEEN 0 AND 6)
);
INSERT INTO normalisation_policies VALUES ('population-zscore-v1','population-zscore','overall-mean',2);
ALTER TABLE exam_keys ADD COLUMN policy_id text NOT NULL DEFAULT 'population-zscore-v1'
 REFERENCES normalisation_policies;
ALTER TABLE exam_keys ADD UNIQUE (exam,version,policy_id);

CREATE TABLE normalisation_runs (
 exam text NOT NULL, version integer NOT NULL, policy_id text NOT NULL, cohort_size integer NOT NULL CHECK(cohort_size>0),
 overall_stats jsonb NOT NULL, shift_stats jsonb NOT NULL,
 PRIMARY KEY(exam,version),
 FOREIGN KEY(exam,version,policy_id) REFERENCES exam_keys(exam,version,policy_id)
);
INSERT INTO normalisation_runs
 SELECT m.exam,m.version,k.policy_id,count(*)::int,(array_agg(m.detail->'overallStats'))[1],
 jsonb_object_agg(m.detail->>'shift',m.detail->'shiftStats')
 FROM scored_marks m JOIN exam_keys k USING(exam,version)
 GROUP BY m.exam,m.version,k.policy_id;
ALTER TABLE scored_marks ADD FOREIGN KEY(exam,version) REFERENCES normalisation_runs;

CREATE FUNCTION preserve_normalisation() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'Normalisation records are immutable'; END;
$$;
CREATE TRIGGER immutable_normalisation_policy BEFORE UPDATE OR DELETE ON normalisation_policies
 FOR EACH ROW EXECUTE FUNCTION preserve_normalisation();
CREATE TRIGGER immutable_normalisation_run BEFORE UPDATE OR DELETE ON normalisation_runs
 FOR EACH ROW EXECUTE FUNCTION preserve_normalisation();
`;
