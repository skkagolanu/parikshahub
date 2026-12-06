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
