from datetime import UTC, datetime
from uuid import UUID

from ddf.application.exceptions import UniqueConstraintViolationError
from ddf.application.outbox import OutboxStore, save_events_to_outbox
from ddf.application.uow import UnitOfWork

from src.application.auth import AuthUser
from src.application.conversations.commands import require_active_membership
from src.application.conversations.repositories import ConversationRepository, MembershipRepository
from src.application.conversations.visibility import ensure_can_send
from src.application.media.repositories import MediaRepository
from src.application.messaging.content import build_message_content, extract_media_blocks
from src.application.messaging.dtos import SendMessageDTO
from src.application.policies.helpers import assert_attachments_allowed, effective_policy
from src.application.policies.repositories import ConversationPolicyRepository
from src.application.scheduled.dtos import (
    CreateScheduledMessageDTO,
    ScheduledMessageDTO,
    UpdateScheduledMessageDTO,
)
from src.application.scheduled.exceptions import (
    ScheduledMessageConflictError,
    ScheduledMessageInvalidError,
    ScheduledMessageNotFoundError,
)
from src.application.scheduled.repositories import ScheduledMessageRepository
from src.domain.media.types import presentation_matches_content_type
from src.domain.scheduled import ScheduledMessage, ScheduledMessageStatus
from src.domain.scheduled.events import ScheduledMessageChanged


async def notify_author(entity: ScheduledMessage, action: str, outbox_store: OutboxStore) -> None:
    entity.register_event(
        ScheduledMessageChanged(
            organization_id=entity.organization_id,
            conversation_id=entity.conversation_id,
            sender_id=entity.sender_id,
            action=action,
        )
    )
    await save_events_to_outbox(outbox_store, entity)


async def validate_payload(
    message: SendMessageDTO,
    *,
    actor: AuthUser,
    conversation_id: UUID,
    media_repository: MediaRepository,
    policy_repository: ConversationPolicyRepository,
) -> list[UUID]:
    if message.forwarded_from is not None and not message.blocks:
        return []
    blocks = extract_media_blocks(build_message_content(message.blocks))
    if not blocks:
        return []
    policy = effective_policy(
        await policy_repository.get_for_conversation(conversation_id),
        conversation_id=conversation_id,
        organization_id=actor.user.organization_id,
    )
    assert_attachments_allowed(policy)
    for asset_id, presentation in blocks:
        asset = await media_repository.read(asset_id)
        if asset is None or asset.conversation_id != conversation_id:
            raise ScheduledMessageInvalidError("Attachment unavailable.")
        asset.ensure_attachable(owner_id=actor.user.id, organization_id=actor.user.organization_id)
        if asset.size > policy.max_attachment_bytes or not presentation_matches_content_type(
            presentation,
            asset.content_type,
        ):
            raise ScheduledMessageInvalidError("Invalid attachment.")
    return [asset_id for asset_id, _ in blocks]


def to_dto(entity: ScheduledMessage) -> ScheduledMessageDTO:
    return ScheduledMessageDTO(
        id=entity.id,
        conversation_id=entity.conversation_id,
        sender_id=entity.sender_id,
        send_at=entity.send_at,
        status=entity.status.value,
        client_message_id=entity.client_message_id,
        payload=entity.payload,
        revision=entity.revision,
        message_id=entity.message_id,
        error_code=entity.error_code,
    )


async def create_scheduled_message(
    command: CreateScheduledMessageDTO,
    *,
    conversation_id: UUID,
    actor: AuthUser,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    scheduled_repository: ScheduledMessageRepository,
    policy_repository: ConversationPolicyRepository,
    media_repository: MediaRepository,
    outbox_store: OutboxStore,
    uow: UnitOfWork,
) -> ScheduledMessageDTO:
    conversation, _ = await require_active_membership(
        conversation_id=conversation_id,
        actor=actor,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        with_lock=True,
    )

    await ensure_can_send(conversation, membership_repository)
    send_at = command.send_at.astimezone(UTC)
    if send_at <= datetime.now(UTC):
        raise ScheduledMessageInvalidError("sendAt must be in the future.")

    media_ids = await validate_payload(
        command.message,
        actor=actor,
        conversation_id=conversation_id,
        media_repository=media_repository,
        policy_repository=policy_repository,
    )
    payload = command.message.model_dump(mode="json", by_alias=True)
    entity = ScheduledMessage(
        conversation_id=conversation.id,
        organization_id=conversation.organization_id,
        sender_id=actor.user.id,
        payload=payload,
        send_at=send_at,
        client_message_id=command.message.client_message_id,
    )

    try:
        await scheduled_repository.create(entity, media_ids=media_ids)
        await notify_author(entity, "created", outbox_store)
        await uow.commit()
    except UniqueConstraintViolationError:
        await uow.rollback()
        previous = await scheduled_repository.find_by_client_id(
            conversation_id=conversation_id,
            sender_id=actor.user.id,
            client_message_id=entity.client_message_id,
        )
        if (
            previous is not None
            and previous.organization_id == actor.user.organization_id
            and previous.send_at == send_at
            and previous.payload == payload
            and previous.status in {ScheduledMessageStatus.PENDING, ScheduledMessageStatus.SENT}
        ):
            return to_dto(previous)
        raise ScheduledMessageConflictError(
            "client_message_id already scheduled in this conversation."
        ) from None

    return to_dto(entity)


async def list_scheduled_messages(
    *,
    conversation_id: UUID,
    actor: AuthUser,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    scheduled_repository: ScheduledMessageRepository,
) -> list[ScheduledMessageDTO]:
    await require_active_membership(
        conversation_id=conversation_id,
        actor=actor,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
    )
    items = await scheduled_repository.list_for_author(
        conversation_id=conversation_id,
        sender_id=actor.user.id,
        organization_id=actor.user.organization_id,
    )
    return [to_dto(item) for item in items]


async def lock_pending(
    scheduled_id: UUID,
    *,
    actor: AuthUser,
    scheduled_repository: ScheduledMessageRepository,
    revision: int | None,
    conversation_id: UUID | None = None,
) -> ScheduledMessage:
    entity = await scheduled_repository.read(scheduled_id)
    if (
        entity is None
        or (conversation_id is not None and entity.conversation_id != conversation_id)
        or entity.organization_id != actor.user.organization_id
        or entity.sender_id != actor.user.id
    ):
        raise ScheduledMessageNotFoundError("Scheduled message not found.")
    if entity.status is not ScheduledMessageStatus.PENDING or (
        revision is not None and entity.revision != revision
    ):
        raise ScheduledMessageConflictError("Scheduled message changed. Refresh and try again.")
    return entity


async def update_scheduled_message(
    command: UpdateScheduledMessageDTO,
    *,
    scheduled_id: UUID,
    actor: AuthUser,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    scheduled_repository: ScheduledMessageRepository,
    policy_repository: ConversationPolicyRepository,
    media_repository: MediaRepository,
    outbox_store: OutboxStore,
    uow: UnitOfWork,
) -> ScheduledMessageDTO:
    entity = await lock_pending(
        scheduled_id, actor=actor, scheduled_repository=scheduled_repository, revision=command.revision
    )
    conversation, _ = await require_active_membership(
        conversation_id=entity.conversation_id,
        actor=actor,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
    )
    await ensure_can_send(conversation, membership_repository)
    if command.message.client_message_id != entity.client_message_id:
        raise ScheduledMessageInvalidError("Cannot change clientMessageId.")
    if command.send_at <= datetime.now(UTC):
        raise ScheduledMessageInvalidError("sendAt must be in the future.")
    media_ids = await validate_payload(
        command.message,
        actor=actor,
        conversation_id=entity.conversation_id,
        media_repository=media_repository,
        policy_repository=policy_repository,
    )
    entity.send_at = command.send_at.astimezone(UTC)
    entity.payload = command.message.model_dump(mode="json", by_alias=True)
    entity.revision += 1
    entity.attempts = 0
    entity.retry_at = None
    await scheduled_repository.update(entity, media_ids=media_ids)
    await notify_author(entity, "updated", outbox_store)
    await uow.commit()
    return to_dto(entity)


async def cancel_scheduled_message(
    *,
    conversation_id: UUID | None,
    scheduled_id: UUID,
    revision: int | None,
    actor: AuthUser,
    scheduled_repository: ScheduledMessageRepository,
    outbox_store: OutboxStore,
    uow: UnitOfWork,
) -> ScheduledMessageDTO:
    entity = await lock_pending(
        scheduled_id,
        actor=actor,
        scheduled_repository=scheduled_repository,
        revision=revision,
        conversation_id=conversation_id,
    )
    entity.mark_cancelled()
    entity.revision += 1
    await scheduled_repository.update(entity)
    await notify_author(entity, "cancelled", outbox_store)
    await uow.commit()
    return to_dto(entity)
