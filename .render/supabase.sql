-- Run as the database administrator in a Supabase project dedicated to this service.
BEGIN;
CREATE ROLE sillytavern_sync NOLOGIN;
CREATE SCHEMA sillytavern;
REVOKE ALL ON SCHEMA sillytavern FROM PUBLIC;
GRANT USAGE ON SCHEMA sillytavern TO sillytavern_sync;

CREATE TABLE sillytavern.state (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision bigint NOT NULL DEFAULT 0
);
INSERT INTO sillytavern.state DEFAULT VALUES;

CREATE TABLE sillytavern.files (
    file_id text NOT NULL,
    part integer NOT NULL CHECK (part >= -1),
    payload bytea NOT NULL,
    PRIMARY KEY (file_id, part)
);

ALTER TABLE sillytavern.state ENABLE ROW LEVEL SECURITY;
ALTER TABLE sillytavern.files ENABLE ROW LEVEL SECURITY;
GRANT SELECT, UPDATE (revision) ON sillytavern.state TO sillytavern_sync;
GRANT SELECT, INSERT, DELETE ON sillytavern.files TO sillytavern_sync;
CREATE POLICY sync_read ON sillytavern.state FOR SELECT TO sillytavern_sync USING (true);
CREATE POLICY sync_revision ON sillytavern.state FOR UPDATE TO sillytavern_sync USING (true) WITH CHECK (true);
CREATE POLICY sync_files ON sillytavern.files FOR ALL TO sillytavern_sync USING (true) WITH CHECK (true);
COMMIT;
