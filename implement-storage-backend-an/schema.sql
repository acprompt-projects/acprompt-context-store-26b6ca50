-- Migration 001: Initial schema for context store
-- Durable storage in PostgreSQL for project-level agent context

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE IF NOT EXISTS contexts (
    id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id    UUID NOT NULL,
    agent_id      VARCHAR(128) NOT NULL,
    key           VARCHAR(512) NOT NULL,
    value         JSONB NOT NULL DEFAULT '{}',
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at    TIMESTAMPTZ
);

-- One active key per (project, agent) scope; older entries stay for audit
CREATE UNIQUE INDEX IF NOT EXISTS idx_contexts_active_key
    ON contexts (project_id, agent_id, key)
    WHERE expires_at IS NULL OR expires_at > NOW();

CREATE INDEX IF NOT EXISTS idx_contexts_project   ON contexts (project_id);
CREATE INDEX IF NOT EXISTS idx_contexts_agent     ON contexts (agent_id);
CREATE INDEX IF NOT EXISTS idx_contexts_expires   ON contexts (expires_at)
    WHERE expires_at IS NOT NULL;

-- Auto-touch updated_at on row change
CREATE OR REPLACE FUNCTION trg_contexts_updated() RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS context_updated ON contexts;
CREATE TRIGGER context_updated
    BEFORE UPDATE ON contexts
    FOR EACH ROW EXECUTE FUNCTION trg_contexts_updated();

-- Sweep expired rows (call periodically or via cron)
CREATE OR REPLACE FUNCTION sweep_expired_contexts()
RETURNS INTEGER AS $$
DECLARE deleted_count INTEGER;
BEGIN
    DELETE FROM contexts WHERE expires_at IS NOT NULL AND expires_at <= NOW();
    GET DIAGNOSTICS deleted_count = ROW_COUNT;
    RETURN deleted_count;
END;
$$ LANGUAGE plpgsql;