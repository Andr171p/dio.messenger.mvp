from ddf.application.exceptions import ApplicationError, UniqueConstraintViolationError
from ddf.domain.exceptions import DomainError
from ddf.infra.outbox.sqlalchemy import SqlAlchemyOutboxStore
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from src.application.auth import AuthUser
from src.application.messaging.commands import send_message
from src.application.messaging.dtos import SendMessageDTO
from src.application.scheduled.commands import notify_author, validate_payload
from src.domain.scheduled import ScheduledMessage, ScheduledMessageStatus
from src.infra.database.repositories.audit import SqlAlchemyAuditRepository
from src.infra.database.repositories.conversations import (
    SqlAlchemyConversationRepository,
    SqlAlchemyMembershipRepository,
)
from src.infra.database.repositories.media import SqlAlchemyMediaRepository
from src.infra.database.repositories.messages import (
    SqlAlchemyConversationEventStore,
    SqlAlchemyMessageRepository,
)
from src.infra.database.repositories.policies import SqlAlchemyConversationPolicyRepository
from src.infra.database.repositories.scheduled import SqlAlchemyScheduledMessageRepository
from src.infra.database.repositories.threads import SqlAlchemyThreadRepository
from src.infra.outbox import OUTBOX_CHANNEL


async def deliver(session: AsyncSession, entity: ScheduledMessage, *, actor: AuthUser) -> None:
    """Caller holds the row lock until message, outbox and status commit together."""
    outbox = SqlAlchemyOutboxStore(session, notify_channel=OUTBOX_CHANNEL)
    conversations = SqlAlchemyConversationRepository(session)
    media = SqlAlchemyMediaRepository(session)
    policy = SqlAlchemyConversationPolicyRepository(session)
    try:
        async with session.begin_nested():
            # All membership changes allocate an event sequence under this same lock.
            # Acquire it before send_message reads the active membership.
            await conversations.read(entity.conversation_id, with_lock=True)
            command = SendMessageDTO.model_validate(entity.payload)
            await validate_payload(
                command,
                actor=actor,
                conversation_id=entity.conversation_id,
                media_repository=media,
                policy_repository=policy,
            )
            result = await send_message(
                command,
                conversation_id=entity.conversation_id,
                actor=actor,
                conversation_repository=conversations,
                membership_repository=SqlAlchemyMembershipRepository(session),
                message_repository=SqlAlchemyMessageRepository(session),
                event_store=SqlAlchemyConversationEventStore(session),
                media_repository=media,
                policy_repository=policy,
                outbox_store=outbox,
                uow=session,
                audit_repository=SqlAlchemyAuditRepository(session),
                thread_repository=SqlAlchemyThreadRepository(session),
                commit=False,
            )
    except UniqueConstraintViolationError:
        raise
    except (ApplicationError, DomainError, ValidationError) as exc:
        entity.status = ScheduledMessageStatus.FAILED
        entity.error_code = getattr(exc, "error_code", "invalid_payload")
    else:
        entity.mark_sent()
        entity.message_id = result.id
    entity.revision += 1
    entity.retry_at = None
    await SqlAlchemyScheduledMessageRepository(session).update(entity)
    await notify_author(entity, entity.status.value, outbox)
