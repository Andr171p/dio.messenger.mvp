"""
Scheduled message worker: pending rows due at ``send_at`` → ``send_message``.

Запуск: ``python -m src.infra.scheduled.worker``.
Несколько экземпляров безопасны (``FOR UPDATE SKIP LOCKED``).
"""

import asyncio
import logging
from datetime import UTC, datetime, timedelta
from uuid import UUID

from ddf.infra.database.sqlalchemy import PostgresConfig
from ddf.infra.outbox.sqlalchemy import SqlAlchemyOutboxStore

from src.application.auth import Auth, AuthType, AuthUser
from src.application.scheduled.commands import notify_author
from src.domain.scheduled import ScheduledMessageStatus
from src.infra.database.connection import create_database
from src.infra.database.repositories.scheduled import SqlAlchemyScheduledMessageRepository
from src.infra.outbox import OUTBOX_CHANNEL
from src.infra.scheduled.config import ScheduledWorkerConfig
from src.infra.scheduled.delivery import deliver
from src.infra.scheduled.iam import AuthorDirectory
from src.infra.services.iam.config import SrvIamConfig

logger = logging.getLogger(__name__)

_MAX_ATTEMPTS = 6


def _actor_for(sender_id: UUID, *, organization_id: UUID) -> AuthUser:
    return AuthUser(
        id=sender_id,
        type=AuthType.USER,
        user=Auth.User(
            id=sender_id,
            email="scheduled-worker@example.com",
            organization_id=organization_id,
        ),
    )


async def _dispatch_one(*, sessionmaker, directory: AuthorDirectory | None) -> bool:
    async with sessionmaker.begin() as session:
        repo = SqlAlchemyScheduledMessageRepository(session)
        due = await repo.claim_due(limit=1)
        if not due:
            return False
        entity = due[0]
        try:
            async with session.begin_nested():
                if directory is not None and not await directory.is_active(entity.sender_id):
                    entity.status = ScheduledMessageStatus.FAILED
                    entity.error_code = "author_inactive"
                    entity.revision += 1
                    entity.retry_at = None
                    await repo.update(entity)
                    await notify_author(
                        entity, "failed", SqlAlchemyOutboxStore(session, notify_channel=OUTBOX_CHANNEL)
                    )
                    return True
                actor = _actor_for(entity.sender_id, organization_id=entity.organization_id)
                await deliver(session, entity, actor=actor)
        except Exception:
            logger.warning("Scheduled delivery failed for %s", entity.id)
            # Re-read after rollback, keeping the original lock until commit.
            current = await repo.read(entity.id)
            if current is None:
                raise
            current.attempts += 1
            if current.attempts >= _MAX_ATTEMPTS:
                current.status = ScheduledMessageStatus.FAILED
                current.error_code = "delivery_unavailable"
                current.revision += 1
                current.retry_at = None
                await notify_author(
                    current, "failed", SqlAlchemyOutboxStore(session, notify_channel=OUTBOX_CHANNEL)
                )
            else:
                current.retry_at = datetime.now(UTC) + timedelta(seconds=2**current.attempts)
            await repo.update(current)
        return True


async def _process_batch(*, sessionmaker, batch_size: int, directory: AuthorDirectory | None) -> int:
    processed = 0
    for _ in range(batch_size):
        if not await _dispatch_one(sessionmaker=sessionmaker, directory=directory):
            break
        processed += 1
    return processed


async def run_scheduled_worker() -> None:
    pg_config = PostgresConfig()
    engine, sessionmaker = create_database(pg_config)
    worker_config = ScheduledWorkerConfig()
    directory = None
    if worker_config.iam_enabled:
        iam_config = SrvIamConfig()  # type: ignore[call-arg]
        directory = AuthorDirectory(worker_config, iam_config)
    else:
        logger.warning("Scheduled author verification via IAM is disabled")

    logger.info("Scheduled message worker started (poll_interval=%ss)", worker_config.poll_interval)

    try:
        while True:
            try:
                count = await _process_batch(
                    sessionmaker=sessionmaker, batch_size=worker_config.batch_size, directory=directory
                )
            except Exception:
                logger.exception("Scheduled worker transaction failed")
                count = 0
            if count == 0:
                await asyncio.sleep(worker_config.poll_interval)
    finally:
        if directory is not None:
            await directory.close()
        await engine.dispose()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    asyncio.run(run_scheduled_worker())
