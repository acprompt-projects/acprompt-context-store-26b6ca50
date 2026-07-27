# ADR-001: Storage Backend — Hybrid (PostgreSQL + Redis)

**Status:** Accepted  
**Date:** 2025-01-15

## Context

The context store must persist durable project state (decisions, configs,
artifacts) and also serve high-volume, ephemeral conversation turns with
per-entry TTL. Collaborating agents need low-latency reads of recent context
and a notification mechanism to stay in sync.

## Decision

Adopt a **hybrid** architecture:

| Concern | Backend | Reason |
|---|---|---|
| System of record | **PostgreSQL 15+** | ACID guarantees, `JSONB` for flexible content, durable storage for decisions/configs/artifacts |
| Hot cache / active session reads | **Redis 7+** | Sub-millisecond reads for conversation history, native key TTL, atomic operations |
| Real-time sync | **Redis Pub/Sub** | Agents subscribe to session channels for live invalidation/updates |

### Write path
1. Write to Postgres (source of truth).
2. Write-through to Redis cache with matching TTL.
3. Publish invalidation/update event on Redis Pub/Sub.

### Read path
1. Check Redis; on hit, return.
2. On miss, read Postgres, back-fill Redis, return.

### Expiry
- Redis keys expire natively via TTL.
- A scheduled Postgres sweep (`expires_at < now()`) removes stale rows and
  publishes deletion events.

## Consequences

- **+** Durable storage with fast hot-path reads.
- **+** Native TTL on both layers.
- **−** Two systems to operate and monitor.
- **−** Cache-invalidation edge cases (mitigated by write-through + pub/sub).

Redis volatility is acceptable because Postgres is always the source of truth
and Redis can be rebuilt from it.