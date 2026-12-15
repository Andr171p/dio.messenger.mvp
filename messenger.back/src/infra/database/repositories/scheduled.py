from datetime import UTC, datetime
from uuid import UUID

from ddf.application.exceptions import UniqueConstraintViolationError
from ddf.infra.database.sqlalchemy.utils import get_constraint_name, is_unique_violation
from sqlalchemy import delete, or_, select, update
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from src.application.scheduled.exceptions import ScheduledMessageConflictError
from src.domain.scheduled import ScheduledMessage, ScheduledMessageStatus
from src.infra.database.models.conversations import ConversationMemberOrm
from src.infra.database.models.scheduled import ScheduledMediaOrm, ScheduledMessageOrm


class SqlAlchemyScheduledMessageRepository:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session

    async def create(self, entity: ScheduledMessage, *, media_ids: list[UUID]) -> ScheduledMessage:
        try:
            self._session.add(
                ScheduledMessageOrm(
                    id=entity.id,
                    created_at=entity.created_at,
                    updated_at=entity.updated_at,
                    deleted_at=entity.deleted_at,
                    conversation_id=entity.conversation_id,
                    organization_id=entity.organization_id,
                    sender_id=entity.sender_id,
                    payload=entity.payload,
                    send_at=entity.send_at,
                    status=entity.status.value,
                    client_message_id=entity.client_message_id,
                )
            )
            await self._session.flush()
            self._reserve(entity.id, media_ids)
            await self._session.flush()
        except IntegrityError as exc:
            if is_unique_violation(exc):
                raise UniqueConstraintViolationError(
                    f"Unique constraint violation: {get_constraint_name(exc)}.",
                ) from exc
            raise
        return entity

    def _reserve(self, scheduled_id: UUID, media_ids: list[UUID]) -> None:
        self._session.add_all(
            ScheduledMediaOrm(scheduled_id=scheduled_id, asset_id=asset_id) for asset_id in media_ids
        )

    async def read(self, scheduled_id: UUID) -> ScheduledMessage | None:
        stmt = select(ScheduledMessageOrm).where(
            ScheduledMessageOrm.id == scheduled_id,
            ScheduledMessageOrm.deleted_at.is_(None),
        )
        model = await self._session.scalar(stmt.with_for_update())
        return None if model is None else self._from_model(model)

    async def find_by_client_id(
        self,
        *,
        conversation_id: UUID,
        sender_id: UUID,
        client_message_id: UUID,
    ) -> ScheduledMessage | None:
        stmt = select(ScheduledMessageOrm).where(
            ScheduledMessageOrm.conversation_id == conversation_id,
            ScheduledMessageOrm.sender_id == sender_id,
            ScheduledMessageOrm.client_message_id == client_message_id,
        )
        model = await self._session.scalar(stmt)
        return None if model is None else self._from_model(model)

    async def list_for_author(
        self,
        *,
        organization_id: UUID,
        sender_id: UUID,
        conversation_id: UUID | None = None,
    ) -> list[ScheduledMessage]:
        stmt = (
            select(ScheduledMessageOrm)
            .join(
                ConversationMemberOrm,
                ConversationMemberOrm.conversation_id == ScheduledMessageOrm.conversation_id,
            )
            .where(
                ScheduledMessageOrm.organization_id == organization_id,
                ScheduledMessageOrm.sender_id == sender_id,
                ScheduledMessageOrm.status.in_(["pending", "failed"]),
                ScheduledMessageOrm.deleted_at.is_(None),
                ConversationMemberOrm.principal_id == sender_id,
                ConversationMemberOrm.left_at.is_(None),
                ConversationMemberOrm.deleted_at.is_(None),
                ConversationMemberOrm.hidden_at.is_(None),
                ScheduledMessageOrm.created_at >= ConversationMemberOrm.joined_at,
            )
        )
        if conversation_id is not None:
            stmt = stmt.where(ScheduledMessageOrm.conversation_id == conversation_id)
        stmt = stmt.order_by(ScheduledMessageOrm.send_at)
        rows = (await self._session.scalars(stmt)).all()
        return [self._from_model(row) for row in rows]

    async def update(self, entity: ScheduledMessage, *, media_ids: list[UUID] | None = None) -> None:
        stmt = (
            update(ScheduledMessageOrm)
            .where(ScheduledMessageOrm.id == entity.id)
            .values(
                status=entity.status.value,
                updated_at=datetime.now(UTC),
                revision=entity.revision,
                payload=entity.payload,
                send_at=entity.send_at,
                retry_at=entity.retry_at,
                attempts=entity.attempts,
                message_id=entity.message_id,
                error_code=entity.error_code,
            )
        )
        await self._session.execute(stmt)
        if entity.status is not ScheduledMessageStatus.PENDING or media_ids is not None:
            await self._session.execute(
                delete(ScheduledMediaOrm).where(ScheduledMediaOrm.scheduled_id == entity.id)
            )
            if media_ids:
                self._reserve(entity.id, media_ids)

    async def cancel_for_member(self, *, conversation_id: UUID, sender_id: UUID) -> bool:
        # Delivery locks a scheduled row first and then the chat. Never wait for it
        # while holding the chat lock, or silently skip a message being delivered.
        stmt = (
            select(ScheduledMessageOrm.id, ScheduledMessageOrm.status)
            .where(
                ScheduledMessageOrm.conversation_id == conversation_id,
                ScheduledMessageOrm.sender_id == sender_id,
                ScheduledMessageOrm.status.in_(
                    [ScheduledMessageStatus.PENDING.value, ScheduledMessageStatus.FAILED.value]
                ),
                ScheduledMessageOrm.deleted_at.is_(None),
            )
            .with_for_update(nowait=True)
        )
        try:
            rows = (await self._session.execute(stmt)).all()
        except DBAPIError as exc:
            if getattr(exc.orig, "sqlstate", None) == "55P03":
                raise ScheduledMessageConflictError("Delivery in progress. Try again.") from exc
            raise
        if not rows:
            return False
        # Failed deliveries are terminal. Hide the draft without changing its outcome.
        now = datetime.now(UTC)
        failed = [uid for uid, status in rows if status == ScheduledMessageStatus.FAILED.value]
        if failed:
            await self._session.execute(
                update(ScheduledMessageOrm)
                .where(ScheduledMessageOrm.id.in_(failed))
                .values(deleted_at=now, updated_at=now)
            )
        ids = [uid for uid, status in rows if status == ScheduledMessageStatus.PENDING.value]
        if not ids:
            return True
        await self._session.execute(
            update(ScheduledMessageOrm)
            .where(ScheduledMessageOrm.id.in_(ids))
            .values(
                status=ScheduledMessageStatus.CANCELLED.value,
                updated_at=now,
                revision=ScheduledMessageOrm.revision + 1,
                retry_at=None,
            )
        )
        await self._session.execute(delete(ScheduledMediaOrm).where(ScheduledMediaOrm.scheduled_id.in_(ids)))
        return True

    async def claim_due(self, *, limit: int, now: datetime | None = None) -> list[ScheduledMessage]:
        moment = now or datetime.now(UTC)
        stmt = (
            select(ScheduledMessageOrm)
            .where(
                ScheduledMessageOrm.status == ScheduledMessageStatus.PENDING.value,
                ScheduledMessageOrm.send_at <= moment,
                or_(ScheduledMessageOrm.retry_at.is_(None), ScheduledMessageOrm.retry_at <= moment),
                ScheduledMessageOrm.deleted_at.is_(None),
            )
            .order_by(ScheduledMessageOrm.send_at, ScheduledMessageOrm.id)
            .limit(limit)
            .with_for_update(skip_locked=True)
        )
        rows = list((await self._session.scalars(stmt)).all())
        return [self._from_model(row) for row in rows]

    @staticmethod
    def _from_model(model: ScheduledMessageOrm) -> ScheduledMessage:
        return ScheduledMessage(
            id=model.id,
            created_at=model.created_at,
            updated_at=model.updated_at,
            deleted_at=model.deleted_at,
            conversation_id=model.conversation_id,
            organization_id=model.organization_id,
            sender_id=model.sender_id,
            payload=model.payload,
            send_at=model.send_at,
            status=ScheduledMessageStatus(model.status),
            client_message_id=model.client_message_id,
            revision=model.revision,
            attempts=model.attempts,
            retry_at=model.retry_at,
            error_code=model.error_code,
            message_id=model.message_id,
        )
