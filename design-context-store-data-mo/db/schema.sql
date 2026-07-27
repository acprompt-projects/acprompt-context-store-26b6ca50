-- Context Store Schema — PostgreSQL 15+
-- Hybrid backend: Postgres (durable) + Redis (hot cache, see ADR-001)

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ── Enums ──────────────────────────────────────────────
CREATE TYPE entry_type    AS ENUM ('decision', 'config', 'artifact', 'message', 'summary');
CREATE TYPE message_role  AS ENUM ('user', 'assistant', 'system', 'tool');
CREATE TYPE session_status AS ENUM ('active', 'paused', 'archived');

-- ── Sessions ───────────────────────────────────────────
CREATE TABLE IF NOT EXISTS sessions (
    session_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id   TEXT NOT NULL,
    agent_id     TEXT NOT NULL,
    status       session_status NOT NULL DEFAULT 'active',
    metadata     JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_sessions_status  ON sessions(status) WHERE status = 'active';

-- ── Context Entries ────────────────────────────────────
CREATE TABLE IF NOT EXISTS context_entries (
    entry_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id   UUID NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    entry_type   entry_type NOT NULL,
    role         message_role,                       -- required when entry_type = 'message'
    content      JSONB NOT NULL,
    metadata     JSONB NOT NULL DEFAULT '{}'::jsonb,
    ttl_seconds  INTEGER,                            -- optional; null = no expiry
    expires_at   TIMESTAMPTZ,                        -- auto-set from ttl_seconds
    sequence_num BIGINT NOT NULL GENERATED ALWAYS AS IDENTITY,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT chk_role_for_message CHECK (
        (entry_type <> 'message' AND role IS NULL)
        OR (entry_type = 'message' AND role IS NOT NULL)
    ),
    CONSTRAINT chk_ttl_positive CHECK (ttl_seconds IS NULL OR ttl_seconds > 0)
);

CREATE INDEX IF NOT EXISTS idx_entries_session      ON context_entries(session_id);
CREATE INDEX IF NOT EXISTS idx_entries_session_type ON context_entries(session_id, entry_type);
CREATE INDEX IF NOT EXISTS idx_entries_seq          ON context_entries(session_id, sequence_num);
CREATE INDEX IF NOT EXISTS idx_entries_expires      ON context_entries(expires_at) WHERE expires_at IS NOT NULL;

-- ── Triggers ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END; $$;

CREATE OR REPLACE FUNCTION set_expires_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.ttl_seconds IS NOT NULL THEN
        NEW.expires_at := now() + make_interval(secs => NEW.ttl_seconds);
    ELSE
        NEW.expires_at := NULL;
    END IF;
    RETURN NEW;
END; $$;

DROP TRIGGER IF EXISTS trg_sessions_updated ON sessions;
CREATE TRIGGER trg_sessions_updated BEFORE UPDATE ON sessions
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_entries_updated ON context_entries;
CREATE TRIGGER trg_entries_updated BEFORE UPDATE ON context_entries
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_entries_expires ON context_entries;
CREATE TRIGGER trg_entries_expires BEFORE INSERT OR UPDATE ON context_entries
    FOR EACH ROW EXECUTE FUNCTION set_expires_at();