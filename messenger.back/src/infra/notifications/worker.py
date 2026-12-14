"""Запуск: python -m src.infra.notifications.worker."""

from typing import Any

import asyncio
import logging
from datetime import UTC, datetime
from time import monotonic

from aiohttp import web
from ddf.application.events import deserialize_event
from ddf.infra.brokers.rabbit import RabbitConfig
from ddf.infra.database.sqlalchemy import PostgresConfig
from faststream import AckPolicy
from faststream.rabbit import RabbitBroker
from redis.asyncio import Redis
from redis.exceptions import RedisError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from src.domain.notifications.types import DeliveryStatus
from src.infra.database.connection import create_database
from src.infra.database.models.notifications import NotificationDeliveryOrm
from src.infra.database.repositories.notification_jobs import claim, cleanup, enqueue, finish, prepare
from src.infra.notifications.activity import ActivityStore
from src.infra.notifications.config import WorkerConfig
from src.infra.notifications.queue import NOTIFICATION_EVENTS, NOTIFICATIONS_QUEUE
from src.infra.notifications.webpush import WebPushSender, push_session
from src.infra.observability.metrics import Counter, Histogram
from src.infra.redis import RedisConfig

logger = logging.getLogger(__name__)
created = Counter("notifications_jobs_created_total", "Scheduled deliveries")
attempts = Counter("notifications_delivery_attempts_total", "Web Push requests")
invalid = Counter("notifications_invalid_subscriptions_total", "Invalid subscriptions")
lag = Histogram("notifications_dispatch_lag_seconds", "Seconds since event")
latency = Histogram("notifications_push_service_latency_seconds", "Push request duration")
outcomes = {
    status: Counter(f"notifications_delivery_{status.value}_total", "Delivery outcomes")
    for status in DeliveryStatus
}


async def metrics(request: web.Request) -> web.Response:
    items: list[Counter | Histogram] = [created, attempts, invalid, lag, latency, *outcomes.values()]
    return web.Response(text="\n".join(item.render() for item in items) + "\n")


async def dispatch(
    job: NotificationDeliveryOrm,
    sessions: async_sessionmaker[AsyncSession],
    activity: ActivityStore,
    sender: WebPushSender,
    *,
    allow_preview: bool,
) -> None:
    result = None
    try:
        active = await activity.active(job.organization_id, job.recipient_id, job.conversation_id)
    except RedisError:
        active = False
        logger.warning("Notification activity unavailable")
    if not active:
        async with sessions() as session:
            request = await prepare(session, job, allow_preview=allow_preview)
        now = datetime.now(UTC)
        ttl = int((job.expires_at - now).total_seconds())
        if request and ttl > 0:
            attempts.inc()
            lag.observe((now - job.occurred_at).total_seconds())
            started = monotonic()
            result = await sender.send(*request, ttl=ttl)
            latency.observe(monotonic() - started)
            if result.invalid:
                invalid.inc()
    async with sessions.begin() as session:
        status = await finish(session, job, result)
    outcomes[status].inc()


async def run() -> None:
    config = WorkerConfig()
    config.validate_keys()
    engine, sessions = create_database(PostgresConfig())
    broker = RabbitBroker(RabbitConfig(exchange="messenger.events").uri)
    redis = Redis.from_url(RedisConfig().url, decode_responses=True, socket_timeout=2)
    activity = ActivityStore(redis)

    @broker.subscriber(NOTIFICATIONS_QUEUE, ack_policy=AckPolicy.NACK_ON_ERROR)
    async def consume(message: dict[str, Any]) -> None:
        event = deserialize_event(message["eventType"], message["payload"])
        if isinstance(event, NOTIFICATION_EVENTS):
            async with sessions.begin() as session:
                count = await enqueue(session, event)
            created.inc(count)

    app = web.Application()
    app.router.add_get("/metrics", metrics)
    runner = web.AppRunner(app)
    await runner.setup()
    try:
        await web.TCPSite(runner, "0.0.0.0", 9091).start()
        await broker.start()
        async with push_session() as http:
            sender = WebPushSender(config, http)
            next_cleanup = 0.0
            while True:
                async with sessions.begin() as session:
                    if monotonic() >= next_cleanup:
                        await cleanup(session)
                        next_cleanup = monotonic() + 3600
                    jobs = await claim(session, limit=8, now=datetime.now(UTC))
                if not jobs:
                    await asyncio.sleep(0.5)
                    continue
                results = await asyncio.gather(
                    *(
                        dispatch(job, sessions, activity, sender, allow_preview=config.allow_preview)
                        for job in jobs
                    ),
                    return_exceptions=True,
                )
                for error in results:
                    if isinstance(error, Exception):
                        # Lease recovery retries the job. Never log the exception payload.
                        logger.error("Dispatch interrupted (%s)", type(error).__name__)
    finally:
        await runner.cleanup()
        await broker.stop()
        await redis.aclose()
        await engine.dispose()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    asyncio.run(run())
