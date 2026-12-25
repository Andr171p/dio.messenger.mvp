from __future__ import annotations

from typing import TYPE_CHECKING

from datetime import UTC, datetime
from uuid import UUID

from ddf.application.outbox import OutboxStore, save_events_to_outbox
from ddf.application.uow import UnitOfWork
from ddf.domain.exceptions import InvalidStateError

from src.application.audit.repositories import AuditRepository
from src.application.audit.service import log_audit
from src.application.auth import AuthUser
from src.application.auth.exceptions import PermissionDeniedError
from src.application.conversations.dtos import (
    AddMemberDTO,
    ConversationDTO,
    ConversationMemberDTO,
    CreateDirectConversationDTO,
    CreateGroupConversationDTO,
)
from src.application.conversations.exceptions import ConversationNotFoundError
from src.application.conversations.repositories import ConversationRepository, MembershipRepository
from src.application.conversations.visibility import cancel_pending, notify_visibility
from src.application.policies.helpers import assert_external_members_allowed
from src.application.policies.repositories import ConversationPolicyRepository
from src.domain.conversations import Conversation, ConversationType
from src.domain.events import ConversationEvent
from src.domain.memberships import ConversationMembership, MemberRole
from src.domain.notifications.events import GroupInvitation
from src.domain.policies import default_conversation_policy

if TYPE_CHECKING:
    from src.application.itsm.repositories import ContextLinkRepository
    from src.application.messaging.repositories import ConversationEventStore
    from src.application.scheduled.repositories import ScheduledMessageRepository


async def conversation_dto(
    conversation: Conversation,
    *,
    principal_id: UUID,
    membership_repository: MembershipRepository,
) -> ConversationDTO:
    peer = None
    if conversation.type is ConversationType.DIRECT:
        members = await membership_repository.list_active(conversation.id)
        peer = next((m for m in members if m.principal_id != principal_id), None)
        membership = next((m for m in members if m.principal_id == principal_id), None)
    else:
        membership = await membership_repository.get_active(
            conversation_id=conversation.id, principal_id=principal_id
        )
    has_external = await membership_repository.has_role(conversation.id, role=MemberRole.GUEST)
    return ConversationDTO(
        id=conversation.id,
        organization_id=conversation.organization_id,
        type=conversation.type,
        title=conversation.title,
        description=conversation.description,
        avatar_url=conversation.avatar_url,
        peer_id=peer.principal_id if peer else None,
        history_from_seq=membership.history_from_seq if membership else 1,
        blocked_by_me=membership is not None and membership.blocked_at is not None,
        blocked_by_peer=peer is not None and peer.blocked_at is not None,
        last_event_seq=conversation.last_event_seq,
        created_by=conversation.created_by,
        has_external_members=has_external,
    )


def _resolve_add_role(requested: MemberRole) -> MemberRole:
    if requested is MemberRole.OWNER:
        raise PermissionDeniedError("Cannot assign owner role via add member.")
    if requested is MemberRole.ADMIN:
        return MemberRole.ADMIN
    if requested is MemberRole.GUEST:
        return MemberRole.GUEST
    return MemberRole.MEMBER


async def create_group_conversation(
    dto: CreateGroupConversationDTO,
    *,
    outbox_store: OutboxStore,
    actor: AuthUser,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    policy_repository: ConversationPolicyRepository | None = None,
    uow: UnitOfWork,
) -> ConversationDTO:
    conversation = await stage_group_conversation(
        dto,
        actor=actor,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        outbox_store=outbox_store,
        policy_repository=policy_repository,
    )
    await uow.commit()
    return await conversation_dto(
        conversation, principal_id=actor.user.id, membership_repository=membership_repository
    )


async def stage_group_conversation(
    dto: CreateGroupConversationDTO,
    *,
    outbox_store: OutboxStore,
    actor: AuthUser,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    policy_repository: ConversationPolicyRepository | None,
) -> Conversation:
    """Stage a group, its members, invitations and policy in the caller's transaction."""
    if actor.user.is_customer:
        raise PermissionDeniedError("Customers cannot create group conversations.")

    organization_id = actor.user.organization_id
    conversation = Conversation(
        organization_id=organization_id,
        type=ConversationType.GROUP,
        title=dto.title.strip(),
        description=dto.description or None,
        avatar_url=dto.avatar_url,
        created_by=actor.user.id,
    )
    await conversation_repository.create(conversation)

    now = datetime.now(UTC)
    owner_membership = ConversationMembership(
        conversation_id=conversation.id,
        organization_id=organization_id,
        principal_id=actor.user.id,
        role=MemberRole.OWNER,
        joined_at=now,
        history_from_seq=1,
    )
    await membership_repository.create(owner_membership)
    await notify_visibility(outbox_store, owner_membership)

    guest_ids = set(dto.guest_ids)
    for member_id in dict.fromkeys([*dto.member_ids, *dto.guest_ids]):
        if member_id == actor.user.id:
            continue
        role = MemberRole.GUEST if member_id in guest_ids else MemberRole.MEMBER
        membership = ConversationMembership(
            conversation_id=conversation.id,
            organization_id=organization_id,
            principal_id=member_id,
            role=role,
            joined_at=now,
            history_from_seq=1,
        )
        await membership_repository.create(membership)
        await notify_visibility(outbox_store, membership)

        conversation.register_event(
            GroupInvitation(
                organization_id=organization_id, conversation_id=conversation.id, principal_id=member_id
            )
        )
    await save_events_to_outbox(outbox_store, conversation)

    if policy_repository is not None:
        policy = default_conversation_policy(
            conversation_id=conversation.id,
            organization_id=organization_id,
        )
        if guest_ids:
            policy.allow_external_members = True
        await policy_repository.upsert(policy)

    return conversation


async def create_direct_conversation(
    dto: CreateDirectConversationDTO,
    *,
    actor: AuthUser,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    outbox_store: OutboxStore,
    uow: UnitOfWork,
) -> ConversationDTO:
    if dto.peer_id == actor.user.id:
        raise InvalidStateError("Cannot create a direct conversation with yourself.")

    organization_id = actor.user.organization_id
    existing = await conversation_repository.find_direct_between(
        organization_id=organization_id,
        principal_a=actor.user.id,
        principal_b=dto.peer_id,
    )
    if existing is not None:
        result = await conversation_dto(
            existing, principal_id=actor.user.id, membership_repository=membership_repository
        )
        if result.blocked_by_me or result.blocked_by_peer:
            raise PermissionDeniedError("Cannot open a blocked conversation.")
        membership = await membership_repository.get_active(
            conversation_id=existing.id, principal_id=actor.user.id
        )
        if membership is not None and membership.hidden_at is not None:
            membership.hidden_at = None
            membership.updated_at = datetime.now(UTC)
            await membership_repository.update(membership)
            await notify_visibility(outbox_store, membership)
            await uow.commit()
        return result

    conversation = Conversation(
        organization_id=organization_id,
        type=ConversationType.DIRECT,
        title=None,
        created_by=actor.user.id,
    )
    await conversation_repository.create(conversation)

    now = datetime.now(UTC)
    for principal_id, role in (
        (actor.user.id, MemberRole.MEMBER),
        (dto.peer_id, MemberRole.MEMBER),
    ):
        membership = ConversationMembership(
            conversation_id=conversation.id,
            organization_id=organization_id,
            principal_id=principal_id,
            role=role,
            joined_at=now,
            history_from_seq=1,
        )
        await membership_repository.create(membership)
        await notify_visibility(outbox_store, membership)

    await uow.commit()
    return await conversation_dto(
        conversation, principal_id=actor.user.id, membership_repository=membership_repository
    )


async def require_active_membership(
    *,
    conversation_id: UUID,
    actor: AuthUser,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    with_lock: bool = False,
) -> tuple[Conversation, ConversationMembership]:
    conversation = await conversation_repository.read(conversation_id, with_lock=with_lock)
    if conversation is None or conversation.organization_id != actor.user.organization_id:
        raise ConversationNotFoundError("Conversation not found.")

    membership = await membership_repository.get_active(
        conversation_id=conversation_id,
        principal_id=actor.user.id,
    )
    if membership is None:
        raise ConversationNotFoundError("Conversation not found.")

    return conversation, membership


async def add_member(  # noqa: C901
    dto: AddMemberDTO,
    *,
    conversation_id: UUID,
    actor: AuthUser,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    event_store: ConversationEventStore,
    outbox_store: OutboxStore,
    uow: UnitOfWork,
    policy_repository: ConversationPolicyRepository | None = None,
    audit_repository: AuditRepository | None = None,
) -> ConversationMemberDTO:
    conversation, actor_membership = await require_active_membership(
        conversation_id=conversation_id,
        actor=actor,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        with_lock=True,
    )
    if conversation.type is ConversationType.DIRECT:
        raise PermissionDeniedError("Cannot add members to a direct conversation.")

    role = _resolve_add_role(dto.role)
    if role is MemberRole.ADMIN and actor_membership.role not in {MemberRole.OWNER, MemberRole.ADMIN}:
        raise PermissionDeniedError("Insufficient permissions to assign an administrator.")
    if role is MemberRole.GUEST and actor.user.is_customer:
        raise PermissionDeniedError("Customers cannot invite guests.")

    existing = await membership_repository.find_member(conversation_id, dto.principal_id)
    if existing is not None and existing.blocked_at is not None:
        raise PermissionDeniedError("This member has blocked invitations to this group.")
    if existing is not None and existing.is_active:
        return ConversationMemberDTO.model_validate(existing, from_attributes=True)

    if role is MemberRole.GUEST and policy_repository is not None:
        stored = await policy_repository.get_for_conversation(conversation.id)
        if stored is None:
            policy = default_conversation_policy(
                conversation_id=conversation.id,
                organization_id=conversation.organization_id,
            )
            policy.allow_external_members = True
            await policy_repository.upsert(policy)
        elif not stored.allow_external_members:
            assert_external_members_allowed(stored)

    history_from_seq = max(1, conversation.last_event_seq + 1)
    membership = ConversationMembership(
        conversation_id=conversation.id,
        organization_id=conversation.organization_id,
        principal_id=dto.principal_id,
        role=role,
        joined_at=datetime.now(UTC),
        history_from_seq=history_from_seq,
    )
    seq = await conversation_repository.allocate_event_seq(conversation.id)
    if existing is not None:
        membership = existing
        membership.role = role
        membership.joined_at = datetime.now(UTC)
        membership.updated_at = membership.joined_at
        membership.left_at = None
        membership.deleted_at = None
        membership.history_from_seq = history_from_seq
        membership.last_read_message_seq = 0
        membership.last_delivered_message_seq = 0
        membership.register_joined(event_seq=seq)
        await membership_repository.update(membership)
    else:
        membership.register_joined(event_seq=seq)
        await membership_repository.create(membership)
    await event_store.append(
        ConversationEvent(
            conversation_id=conversation.id,
            organization_id=conversation.organization_id,
            seq=seq,
            type="member.joined",
            payload={
                "principalId": str(membership.principal_id),
                "eventSeq": seq,
                "historyFromSeq": membership.history_from_seq,
                "role": membership.role.value,
            },
        )
    )
    await save_events_to_outbox(outbox_store, membership)
    await notify_visibility(outbox_store, membership)
    if audit_repository is not None:
        await log_audit(
            audit_repository,
            organization_id=conversation.organization_id,
            actor_id=actor.user.id,
            action="member.added",
            conversation_id=conversation.id,
            resource_type="membership",
            resource_id=str(membership.principal_id),
            summary={"role": membership.role.value},
        )
    await uow.commit()
    return ConversationMemberDTO.model_validate(membership, from_attributes=True)


async def _member_to_remove(
    actor_membership: ConversationMembership,
    principal_id: UUID,
    membership_repository: MembershipRepository,
) -> ConversationMembership:
    if actor_membership.role is not MemberRole.OWNER:
        raise PermissionDeniedError("Insufficient permissions to remove members.")
    member = await membership_repository.get_active(
        conversation_id=actor_membership.conversation_id, principal_id=principal_id
    )
    if member is None:
        raise ConversationNotFoundError("Member not found.")
    if member.role is MemberRole.OWNER:
        raise PermissionDeniedError("Cannot remove the conversation owner.")
    return member


async def remove_member(
    *,
    conversation_id: UUID,
    principal_id: UUID,
    actor: AuthUser,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    context_link_repository: ContextLinkRepository,
    scheduled_repository: ScheduledMessageRepository,
    event_store: ConversationEventStore,
    outbox_store: OutboxStore,
    uow: UnitOfWork,
    audit_repository: AuditRepository | None = None,
    successor_id: UUID | None = None,
    block: bool = False,
) -> None:
    conversation, actor_membership = await require_active_membership(
        conversation_id=conversation_id,
        actor=actor,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        with_lock=True,
    )
    if conversation.type is ConversationType.DIRECT:
        raise PermissionDeniedError("Cannot remove members from a direct conversation.")

    self_leave = principal_id == actor.user.id
    close_group = False
    if self_leave:
        target = actor_membership
        if successor_id is not None:
            await _stage_ownership_transfer(
                conversation=conversation,
                owner=actor_membership,
                principal_id=successor_id,
                conversation_repository=conversation_repository,
                membership_repository=membership_repository,
                event_store=event_store,
                audit_repository=audit_repository,
            )
        elif actor_membership.role is MemberRole.OWNER:
            active = await membership_repository.list_active(conversation_id)
            if any(member.principal_id != actor.user.id for member in active):
                raise PermissionDeniedError("Transfer ownership before leaving the group.")
            close_group = True
    else:
        if successor_id is not None or block:
            raise PermissionDeniedError("Only a leaving member can specify these options.")
        target = await _member_to_remove(actor_membership, principal_id, membership_repository)

    seq = await conversation_repository.allocate_event_seq(conversation.id)
    target.left_at = datetime.now(UTC)
    target.updated_at = target.left_at
    if block and not close_group:
        target.blocked_at = target.left_at
    target.register_removed(event_seq=seq, removed_by_id=actor.user.id)
    await membership_repository.update(target)
    await event_store.append(
        ConversationEvent(
            conversation_id=conversation.id,
            organization_id=conversation.organization_id,
            seq=seq,
            type="member.removed",
            payload={
                "principalId": str(target.principal_id),
                "eventSeq": seq,
                "removedById": str(actor.user.id),
            },
        )
    )
    await save_events_to_outbox(outbox_store, target)
    await cancel_pending(scheduled_repository, outbox_store, target)
    await notify_visibility(outbox_store, target)
    if close_group:
        conversation.last_event_seq = seq
        conversation.updated_at = conversation.deleted_at = target.left_at
        await conversation_repository.update(conversation)
        await _unlink_closed_group(conversation, actor, context_link_repository, audit_repository)
    if audit_repository is not None:
        await log_audit(
            audit_repository,
            organization_id=conversation.organization_id,
            actor_id=actor.user.id,
            action="member.removed",
            conversation_id=conversation.id,
            resource_type="membership",
            resource_id=str(target.principal_id),
            summary={"removedById": str(actor.user.id)},
        )
    await uow.commit()


async def _unlink_closed_group(
    conversation: Conversation,
    actor: AuthUser,
    context_link_repository: ContextLinkRepository,
    audit_repository: AuditRepository | None,
) -> None:
    # A ticket can only have one linked group. Release it in the same transaction.
    link = await context_link_repository.get_by_conversation(conversation.id)
    if link is None:
        return
    await context_link_repository.delete(link)
    if audit_repository is not None:
        await log_audit(
            audit_repository,
            organization_id=conversation.organization_id,
            actor_id=actor.user.id,
            action="context_link.deleted",
            conversation_id=conversation.id,
            resource_type=link.resource_type,
            resource_id=link.resource_id,
            summary={"provider": link.provider},
        )


async def update_group_avatar(
    conversation_id: UUID,
    avatar_url: str | None,
    *,
    title: str | None = None,
    description: str | None = None,
    actor: AuthUser,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    event_store: ConversationEventStore,
    uow: UnitOfWork,
) -> None:
    conversation = await conversation_repository.read(conversation_id, with_lock=True)
    if conversation is None or conversation.organization_id != actor.user.organization_id:
        raise ConversationNotFoundError("Conversation not found.")
    _, membership = await require_active_membership(
        conversation_id=conversation_id,
        actor=actor,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
    )
    if conversation.type is not ConversationType.GROUP or membership.role not in {
        MemberRole.OWNER,
        MemberRole.ADMIN,
    }:
        raise PermissionDeniedError("Insufficient permissions to change group avatar.")
    changes = {}
    if conversation.avatar_url != avatar_url:
        conversation.avatar_url = avatar_url
        changes["avatarUrl"] = avatar_url
    if title is not None:
        title = title.strip()
        description = (description or "").strip() or None
        if conversation.title != title or conversation.description != description:
            conversation.title = title
            conversation.description = description
            changes.update(title=title, description=description)
    if changes:
        conversation.updated_at = datetime.now(UTC)
        await conversation_repository.update(conversation)
        seq = await conversation_repository.allocate_event_seq(conversation.id)
        await event_store.append(
            ConversationEvent(
                conversation_id=conversation.id,
                organization_id=conversation.organization_id,
                seq=seq,
                type="conversation.updated",
                payload=changes,
            )
        )
    await uow.commit()


async def transfer_group_ownership(
    conversation_id: UUID,
    principal_id: UUID,
    *,
    actor: AuthUser,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    event_store: ConversationEventStore,
    audit_repository: AuditRepository,
    uow: UnitOfWork,
) -> None:
    conversation, owner = await require_active_membership(
        conversation_id=conversation_id,
        actor=actor,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        with_lock=True,
    )
    await _stage_ownership_transfer(
        conversation=conversation,
        owner=owner,
        principal_id=principal_id,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        event_store=event_store,
        audit_repository=audit_repository,
    )
    await uow.commit()


async def _stage_ownership_transfer(
    *,
    conversation: Conversation,
    owner: ConversationMembership,
    principal_id: UUID,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    event_store: ConversationEventStore,
    audit_repository: AuditRepository | None,
) -> None:
    if conversation.type is not ConversationType.GROUP or owner.role is not MemberRole.OWNER:
        raise PermissionDeniedError("Only the group owner can transfer ownership.")
    target = await membership_repository.get_active(
        conversation_id=conversation.id, principal_id=principal_id
    )
    if (
        target is None
        or target.role not in {MemberRole.MEMBER, MemberRole.ADMIN}
        or target.principal_id == owner.principal_id
    ):
        raise PermissionDeniedError("Select an active member or administrator.")
    owner.role = MemberRole.ADMIN
    target.role = MemberRole.OWNER
    owner.updated_at = target.updated_at = datetime.now(UTC)
    await membership_repository.update(owner)
    await membership_repository.update(target)
    seq = await conversation_repository.allocate_event_seq(conversation.id)
    await event_store.append(
        ConversationEvent(
            conversation_id=conversation.id,
            organization_id=conversation.organization_id,
            seq=seq,
            type="conversation.updated",
            payload={"ownerId": str(target.principal_id), "previousOwnerId": str(owner.principal_id)},
        )
    )
    if audit_repository is not None:
        await log_audit(
            audit_repository,
            organization_id=conversation.organization_id,
            actor_id=owner.principal_id,
            action="conversation.owner_transferred",
            conversation_id=conversation.id,
            resource_type="membership",
            resource_id=str(target.principal_id),
        )
