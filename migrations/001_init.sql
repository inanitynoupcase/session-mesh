-- session-mesh PostgreSQL 17 schema & idempotent migration 001_init

CREATE SCHEMA IF NOT EXISTS session_mesh;

CREATE TABLE IF NOT EXISTS session_mesh.schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS session_mesh.control (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  paused BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO session_mesh.control (id, paused)
VALUES (true, false)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS session_mesh.sessions (
  session_id TEXT PRIMARY KEY,
  driver TEXT NOT NULL CHECK (driver IN ('antigravity', 'claude-code', 'custom')),
  external_id TEXT NOT NULL,
  owner TEXT NOT NULL DEFAULT '',
  workspace TEXT NOT NULL DEFAULT '',
  git_branch TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  run_state TEXT NOT NULL DEFAULT '',
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_user_text TEXT NOT NULL DEFAULT '',
  last_assistant_text TEXT NOT NULL DEFAULT '',
  top_tools JSONB NOT NULL DEFAULT '[]'::jsonb,
  error_count INT NOT NULL DEFAULT 0,
  source_path TEXT NOT NULL DEFAULT '',
  transcript_size BIGINT NOT NULL DEFAULT 0,
  transcript_mtime TIMESTAMPTZ,
  transcript_offset BIGINT NOT NULL DEFAULT 0,
  last_step INT NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS sessions_driver_external_uidx
  ON session_mesh.sessions (driver, external_id);

CREATE TABLE IF NOT EXISTS session_mesh.transcript_steps (
  session_id TEXT NOT NULL REFERENCES session_mesh.sessions(session_id) ON DELETE CASCADE,
  step_index INT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'error')),
  tools TEXT[] NOT NULL DEFAULT '{}',
  exit_code INT,
  content TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ,
  search_tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', coalesce(content, ''))) STORED,
  PRIMARY KEY (session_id, step_index, role)
);

CREATE INDEX IF NOT EXISTS transcript_steps_session_step_idx
  ON session_mesh.transcript_steps (session_id, step_index DESC);

CREATE INDEX IF NOT EXISTS transcript_steps_fts_idx
  ON session_mesh.transcript_steps USING GIN (search_tsv);

CREATE TABLE IF NOT EXISTS session_mesh.messages (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  from_session TEXT NOT NULL REFERENCES session_mesh.sessions(session_id),
  to_session TEXT NOT NULL REFERENCES session_mesh.sessions(session_id),
  send_key TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('fyi', 'ask', 'reply', 'task')),
  reply_to BIGINT REFERENCES session_mesh.messages(id),
  hop SMALLINT NOT NULL DEFAULT 0 CHECK (hop >= 0 AND hop <= 3),
  body TEXT NOT NULL CHECK (length(body) <= 4000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  notified_at TIMESTAMPTZ,
  acked_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS messages_send_key_uidx
  ON session_mesh.messages (from_session, to_session, send_key)
  WHERE send_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS messages_inbox_idx
  ON session_mesh.messages (to_session, id)
  WHERE acked_at IS NULL;

CREATE INDEX IF NOT EXISTS messages_watch_idx
  ON session_mesh.messages (to_session, id)
  WHERE acked_at IS NULL AND notified_at IS NULL AND kind <> 'fyi';

CREATE INDEX IF NOT EXISTS messages_rate_idx
  ON session_mesh.messages (from_session, created_at DESC);

CREATE SEQUENCE IF NOT EXISTS session_mesh.lease_fence_seq;

CREATE TABLE IF NOT EXISTS session_mesh.leases (
  resource TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  fence BIGINT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION session_mesh.trg_messages_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  is_paused BOOLEAN;
  recent_count INT;
BEGIN
  SELECT paused INTO is_paused
  FROM session_mesh.control
  WHERE id = true;

  IF COALESCE(is_paused, false) THEN
    RAISE EXCEPTION 'session-mesh is currently paused (session_mesh.control.paused=true)'
      USING ERRCODE = 'P0001';
  END IF;

  SELECT COUNT(*) INTO recent_count
  FROM session_mesh.messages
  WHERE from_session = NEW.from_session
    AND created_at >= now() - INTERVAL '10 minutes';

  IF recent_count >= 15 THEN
    RAISE EXCEPTION 'rate limit exceeded for sender % (max 15 messages per 10 minutes)', NEW.from_session
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_messages_guard ON session_mesh.messages;
CREATE TRIGGER trg_messages_guard
  BEFORE INSERT ON session_mesh.messages
  FOR EACH ROW
  EXECUTE FUNCTION session_mesh.trg_messages_guard();

CREATE OR REPLACE FUNCTION session_mesh.trg_messages_notify()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.kind <> 'fyi' THEN
    PERFORM pg_notify('session_mesh', NEW.to_session || ':' || NEW.id::text);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_messages_notify ON session_mesh.messages;
CREATE TRIGGER trg_messages_notify
  AFTER INSERT ON session_mesh.messages
  FOR EACH ROW
  EXECUTE FUNCTION session_mesh.trg_messages_notify();

INSERT INTO session_mesh.schema_migrations (version)
VALUES ('001_init')
ON CONFLICT (version) DO NOTHING;
