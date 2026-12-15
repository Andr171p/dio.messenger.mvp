from __future__ import annotations

from typing import TYPE_CHECKING

from datetime import UTC, datetime
from uuid import UUID

from ddf.application.outbox import OutboxStore, save_events_to_outbox
from ddf.application.uow import UnitOfWork
from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel

from src.application.auth import AuthUser
from src.application.auth.exceptions import PermissionDeniedError
from src.application.conversations.exceptions import ConversationNotFoundError
from src.application.conversations.repositories import ConversationRepository, MembershipRepository
from src.domain.conversations import Conversation, ConversationType
from src.domain.memberships import ConversationMembership
from src.domain.memberships.events import ConversationVisibilityChanged
from src.domain.scheduled.events import ScheduledMessageChanged

if TYPE_CHECKING:
    from src.application.scheduled.repositories import ScheduledMessageRepository


class BlockedConversationDTO(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, frozen=True)

    conversation_id: UUID
    type: ConversationType
    title: str | None
    peer_id: UUID | None


async def notify_visibility(outbox_store: OutboxStore, membership: ConversationMembership) -> None:
    membership.register_event(
        ConversationVisibilityChanged(
            organization_id=membership.organization_id,
            conversation_id=membership.conversation_id,
            principal_id=membership.principal_id,
        )
    )
    await save_events_to_outbox(outbox_store, membership)


async def cancel_pending(
    scheduled_repository: ScheduledMessageRepository,
    outbox_store: OutboxStore,
    membership: ConversationMembership,
) -> None:
    if await scheduled_repository.cancel_for_member(
        conversation_id=membership.conversation_id, sender_id=membership.principal_id
    ):
        membership.register_event(
            ScheduledMessageChanged(
                organization_id=membership.organization_id,
                conversation_id=membership.conversation_id,
                sender_id=membership.principal_id,
                action="cancelled",
            )
        )
        await save_events_to_outbox(outbox_store, membership)


async def ensure_can_send(
    conversation: Conversation,
    membership_repository: MembershipRepository,
    *,
    restore_with: OutboxStore | None = None,
) -> None:
    """Call under the chat lock. Only a new message restores a hidden direct chat."""
    if conversation.type is not ConversationType.DIRECT:
        return
    members = await membership_repository.list_active(conversation.id)
    if any(member.blocked_at for member in members):
        raise PermissionDeniedError("Messaging is unavailable in this conversation.")
    if restore_with is not None:
        for member in members:
            if member.hidden_at is not None:
                member.hidden_at = None
                await membership_repository.update(member)
                await notify_visibility(restore_with, member)


async def hide_direct_conversation(
    conversation_id: UUID,
    *,
    actor: AuthUser,
    block: bool,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    scheduled_repository: ScheduledMessageRepository,
    outbox_store: OutboxStore,
    uow: UnitOfWork,
) -> None:
    conversation = await conversation_repository.read(conversation_id, with_lock=True)
    if (
        conversation is None
        or conversation.organization_id != actor.user.organization_id
        or conversation.type is not ConversationType.DIRECT
    ):
        raise ConversationNotFoundError("Direct conversation not found.")
    members = await membership_repository.list_active(conversation_id)
    membership = next((m for m in members if m.principal_id == actor.user.id), None)
    if membership is None:
        raise ConversationNotFoundError("Direct conversation not found.")
    now = datetime.now(UTC)
    membership.hidden_at = now
    membership.updated_at = now
    membership.history_from_seq = conversation.last_event_seq + 1
    if block:
        membership.blocked_at = now
    await cancel_pending(scheduled_repository, outbox_store, membership)
    await membership_repository.update(membership)
    await notify_visibility(outbox_store, membership)
    if block:
        for peer in members:
            if peer.principal_id != actor.user.id:
                await notify_visibility(outbox_store, peer)
    await uow.commit()


async def list_blocked(
    *,
    actor: AuthUser,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
) -> list[BlockedConversationDTO]:
    conversations = await conversation_repository.list_blocked(
        organization_id=actor.user.organization_id, principal_id=actor.user.id
    )
    result = []
    for chat in conversations:
        peer_id = None
        if chat.type is ConversationType.DIRECT:
            members = await membership_repository.list_active(chat.id)
            peer_id = next((m.principal_id for m in members if m.principal_id != actor.user.id), None)
        result.append(
            BlockedConversationDTO(conversation_id=chat.id, type=chat.type, title=chat.title, peer_id=peer_id)
        )
    return result


async def unblock_conversation(
    conversation_id: UUID,
    *,
    actor: AuthUser,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    outbox_store: OutboxStore,
    uow: UnitOfWork,
) -> None:
    conversation = await conversation_repository.read(conversation_id, with_lock=True)
    if conversation is None or conversation.organization_id != actor.user.organization_id:
        raise ConversationNotFoundError("Conversation not found.")
    member = await membership_repository.find_member(conversation_id, actor.user.id)
    if member is None or member.is_deleted or member.blocked_at is None:
        raise ConversationNotFoundError("Blocked conversation not found.")
    member.blocked_at = None
    member.updated_at = datetime.now(UTC)
    await membership_repository.update(member)
    await notify_visibility(outbox_store, member)
    if conversation.type is ConversationType.DIRECT:
        for peer in await membership_repository.list_active(conversation_id):
            if peer.principal_id != actor.user.id:
                await notify_visibility(outbox_store, peer)
    await uow.commit()
