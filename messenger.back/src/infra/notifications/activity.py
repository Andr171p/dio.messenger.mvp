from time import time
from uuid import UUID

from redis.asyncio import Redis

_TTL = 40


class ActivityStore:
    def __init__(self, redis: Redis) -> None:
        self.redis = redis

    @staticmethod
    def _key(organization_id: UUID, user_id: UUID) -> str:
        return f"notifications:active:{organization_id}:{user_id}"

    async def heartbeat(
        self, organization_id: UUID, user_id: UUID, tab_id: UUID, conversation_id: UUID | None
    ) -> None:
        key = self._key(organization_id, user_id)
        now = int(time())
        async with self.redis.pipeline() as pipe:
            pipe.zremrangebyscore(key, "-inf", now)
            if conversation_id is None:
                pipe.zrem(key, str(tab_id))
            else:
                pipe.zadd(key, {str(tab_id): now + _TTL})
                pipe.zremrangebyrank(key, 0, -65)
                pipe.expire(key, _TTL)
                pipe.set(f"{key}:{tab_id}", str(conversation_id), ex=_TTL)
            await pipe.execute()

    async def active(self, organization_id: UUID, user_id: UUID, conversation_id: UUID) -> bool:
        key = self._key(organization_id, user_id)
        tabs = await self.redis.zrangebyscore(key, int(time()) + 1, "+inf")
        if not tabs:
            return False
        tab_ids = [tab.decode() if isinstance(tab, bytes) else tab for tab in tabs]
        return str(conversation_id) in await self.redis.mget([f"{key}:{tab}" for tab in tab_ids])
