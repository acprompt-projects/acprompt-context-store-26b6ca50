"""Repository layer: CRUD, TTL-based expiration, bulk retrieval, Redis caching."""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field, asdict
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Sequence
from uuid import UUID, uuid4

import asyncpg  # type: ignore[import-untyped]
import redis.asyncio as aioredis  # type: ignore[import-untyped]

logger = logging.getLogger(__name__)

TTL_DEFAULT = timedelta(hours=24)
CACHE_PREFIX = "ctx"


@dataclass
class ContextEntry:
    id: UUID
    project_id: UUID
    agent_id: str
    key: str
    value: Dict[str, Any]
    created_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    updated_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    expires_at: Optional[datetime] = None

    def is_expired(self) -> bool:
        return self.expires_at is not None and self.expires_at <= datetime.now(timezone.utc)

    def cache_key(self) -> str:
        return f"{CACHE_PREFIX}:{self.project_id}:{self.agent_id}:{self.key}"


class ContextRepository:
    """Async repository with Postgres durability and Redis write-through cache."""

    def __init__(self, pg: asyncpg.Pool, rd: aioredis.Redis, default_ttl: timedelta = TTL_DEFAULT):
        self._pg = pg
        self._rd = rd
        self._default_ttl = default_ttl

    # ---- helpers ----

    def _ttl_seconds(self, ttl: Optional[timedelta]) -> int:
        return int((ttl or self._default_ttl).total_seconds())

    def _expires_at(self, ttl: Optional[timedelta]) -> Optional[datetime]:
        return datetime.now(timezone.utc) + (ttl or self._default_ttl)

    @staticmethod
    def _row_to_entry(row: asyncpg.Record) -> ContextEntry:
        return ContextEntry(
            id=row["id"],
            project_id=row["project_id"],
            agent_id=row["agent_id"],
            key=row["key"],
            value=json.loads(row["value"]) if isinstance(row["value"], str) else row["value"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
            expires_at=row["expires_at"],
        )

    async def _cache_put(self, entry: ContextEntry, ttl: Optional[timedelta]) -> None:
        sec = self._ttl_seconds(ttl)
        payload = json.dumps(asdict(entry), default=str)
        await self._rd.set(entry.cache_key(), payload, ex=sec)

    async def _cache_get(self, project_id: UUID, agent_id: str, key: str) -> Optional[ContextEntry]:
        ck = f"{CACHE_PREFIX}:{project_id}:{agent_id}:{key}"
        raw = await self._rd.get(ck)
        if raw is None:
            return None
        d = json.loads(raw)
        entry = ContextEntry(**{k: v for k, v in d.items() if k in ContextEntry.__dataclass_fields__})
        entry.id = UUID(d["id"])
        entry.project_id = UUID(d["project_id"])
        if entry.is_expired():
            await self._rd.delete(ck)
            return None
        return entry

    # ---- CRUD ----

    async def put(
        self,
        project_id: UUID,
        agent_id: str,
        key: str,
        value: Dict[str, Any],
        ttl: Optional[timedelta] = None,
    ) -> ContextEntry:
        expires_at = self._expires_at(ttl)
        row = await self._pg.fetchrow(
            """INSERT INTO contexts (project_id, agent_id, key, value, expires_at)
               VALUES ($1, $2, $3, $4::jsonb, $5)
               ON CONFLICT (project_id, agent_id, key)
               WHERE expires_at IS NULL OR expires_at > NOW()
               DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at
               RETURNING *""",
            project_id, agent_id, key, json.dumps(value), expires_at,
        )
        entry = self._row_to_entry(row)
        await self._cache_put(entry, ttl)
        return entry

    async def get(self, project_id: UUID, agent_id: str, key: str) -> Optional[ContextEntry]:
        cached = await self._cache_get(project_id, agent_id, key)
        if cached is not None:
            return cached
        row = await self._pg.fetchrow(
            """SELECT * FROM contexts
               WHERE project_id=$1 AND agent_id=$2 AND key=$3
                 AND (expires_at IS NULL OR expires_at > NOW())
               ORDER BY updated_at DESC LIMIT 1""",
            project_id, agent_id, key,
        )
        if row is None:
            return None
        entry = self._row_to_entry(row)
        remaining = (entry.expires_at - datetime.now(timezone.utc)) if entry.expires_at else self._default_ttl
        await self._cache_put(entry, remaining)
        return entry

    async def delete(self, project_id: UUID, agent_id: str, key: str) -> bool:
        ck = f"{CACHE_PREFIX}:{project_id}:{agent_id}:{key}"
        await self._rd.delete(ck)
        status = await self._pg.execute(
            """DELETE FROM contexts WHERE project_id=$1 AND agent_id=$2 AND key=$3""",
            project_id, agent_id, key,
        )
        return status.endswith("1")

    # ---- Bulk ----

    async def get_bulk(
        self, project_id: UUID, agent_ids: Sequence[str], keys: Optional[Sequence[str]] = None,
    ) -> List[ContextEntry]:
        agent_list = list(agent_ids)
        key_list = list(keys) if keys else None
        rows = await self._pg.fetch(
            """SELECT * FROM contexts
               WHERE project_id=$1 AND agent_id = ANY($2::varchar[])
                 AND ($3::varchar[] IS NULL OR key = ANY($3))
                 AND (expires_at IS NULL OR expires_at > NOW())
               ORDER BY updated_at DESC""",
            project_id, agent_list, key_list,
        )
        return [self._row_to_entry(r) for r in rows]

    async def get_project(self, project_id: UUID) -> List[ContextEntry]:
        rows = await self._pg.fetch(
            """SELECT * FROM contexts
               WHERE project_id=$1 AND (expires_at IS NULL OR expires_at > NOW())
               ORDER BY agent_id, key""",
            project_id,
        )
        return [self._row_to_entry(r) for r in rows]

    # ---- Expiration ----

    async def sweep_expired(self) -> int:
        count = await self._pg.fetchval("SELECT sweep_expired_contexts()")
        logger.info("Swept %d expired context entries", count)
        return count

    async def extend_ttl(
        self, project_id: UUID, agent_id: str, key: str, extra: timedelta,
    ) -> Optional[ContextEntry]:
        row = await self._pg.fetchrow(
            """UPDATE contexts SET expires_at = expires_at + $4
               WHERE project_id=$1 AND agent_id=$2 AND key=$3
                 AND (expires_at IS NULL OR expires_at > NOW())
               RETURNING *""",
            project_id, agent_id, key, extra,
        )
        if row is None:
            return None
        entry = self._row_to_entry(row)
        remaining = (entry.expires_at - datetime.now(timezone.utc)) if entry.expires_at else self._default_ttl
        await self._cache_put(entry, remaining)
        return entry