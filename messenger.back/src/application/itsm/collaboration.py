"""Desk owns ticket ACL and staff selection. Messenger owns conversation membership."""

from itertools import batched
from uuid import UUID, uuid4

from ddf.application.outbox import OutboxStore
from ddf.application.uow import UnitOfWork

from src.application.audit.repositories import AuditRepository
from src.application.audit.service import log_audit
from src.application.auth import AuthUser
from src.application.auth.exceptions import PermissionDeniedError
from src.application.conversations.commands import require_active_membership, stage_group_conversation
from src.application.conversations.dtos import CreateGroupConversationDTO
from src.application.conversations.repositories import ConversationRepository, MembershipRepository
from src.application.itsm.commands import _link_dto, _validate_ticket_ref
from src.application.itsm.constants import DIODESK_PROVIDER, TICKET_RESOURCE_TYPE
from src.application.itsm.dtos import (
    ProvisionContextConversationResultDTO,
    ResourceReference,
    ShareTicketDTO,
    TicketAccessDTO,
    TicketConversationRequestDTO,
)
from src.application.itsm.exceptions import UnsupportedResourceError
from src.application.itsm.ports import TicketAccessResolver
from src.application.itsm.repositories import ContextLinkRepository
from src.application.media.repositories import MediaRepository
from src.application.messaging.commands import send_message
from src.application.messaging.dtos import ResourceBlock, SendMessageDTO, TextBlock
from src.application.messaging.repositories import ConversationEventStore, MessageRepository
from src.application.policies.repositories import ConversationPolicyRepository
from src.domain.itsm import ContextLink
from src.domain.memberships import MemberRole


def ticket_ref(ticket_id: UUID) -> ResourceReference:
    return ResourceReference(
        provider=DIODESK_PROVIDER, resource_type=TICKET_RESOURCE_TYPE, resource_id=str(ticket_id)
    )


async def resolve_ticket(
    ref: ResourceReference | ResourceBlock,
    *,
    actor: AuthUser,
    token: str,
    itsm: TicketAccessResolver,
    participant_ids: frozenset[UUID] = frozenset(),
) -> TicketAccessDTO:
    _validate_ticket_ref(ref.provider, ref.resource_type, ref.resource_id)
    if not actor.user.is_staff:
        raise PermissionDeniedError("Only staff can share tickets and open ticket chats.")
    ticket = await itsm.ticket_access(
        UUID(ref.resource_id), access_token=token, participant_ids=participant_ids
    )
    if actor.user.id not in ticket.participant_ids:
        raise PermissionDeniedError("Ticket access required.")
    return ticket


async def linked_chat(
    ticket_id: UUID,
    *,
    actor: AuthUser,
    context_link_repository: ContextLinkRepository,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
) -> ContextLink | None:
    link = await context_link_repository.get_by_resource(
        organization_id=actor.user.organization_id,
        provider=DIODESK_PROVIDER,
        resource_type=TICKET_RESOURCE_TYPE,
        resource_id=str(ticket_id),
    )
    if link is None:
        return None
    conversation = await conversation_repository.read(link.conversation_id)
    member = await membership_repository.get_active(
        conversation_id=link.conversation_id, principal_id=actor.user.id
    )
    if (
        conversation is None
        or conversation.organization_id != actor.user.organization_id
        or member is None
        or member.role is MemberRole.GUEST
    ):
        raise PermissionDeniedError("Access to the linked conversation is required.")
    return link


async def ensure_ticket_conversation(
    dto: TicketConversationRequestDTO,
    *,
    actor: AuthUser,
    token: str,
    itsm: TicketAccessResolver,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    context_link_repository: ContextLinkRepository,
    message_repository: MessageRepository,
    event_store: ConversationEventStore,
    media_repository: MediaRepository,
    policy_repository: ConversationPolicyRepository,
    outbox_store: OutboxStore,
    audit_repository: AuditRepository,
    uow: UnitOfWork,
) -> ProvisionContextConversationResultDTO:
    ticket = await resolve_ticket(
        dto.resource, actor=actor, token=token, itsm=itsm, participant_ids=dto.participant_ids
    )
    organization_id = actor.user.organization_id
    await context_link_repository.lock_ticket(organization_id=organization_id, ticket_id=ticket.id)
    existing = await linked_chat(
        ticket.id,
        actor=actor,
        context_link_repository=context_link_repository,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
    )
    if existing is not None:
        return ProvisionContextConversationResultDTO(
            conversation_id=existing.conversation_id, created=False, link=_link_dto(existing)
        )

    if not dto.participant_ids <= ticket.participant_ids:
        raise PermissionDeniedError("All participants must be eligible active staff.")
    conversation = await stage_group_conversation(
        CreateGroupConversationDTO(
            title=f"DIO Desk · {ticket.number}", member_ids=sorted(dto.participant_ids)
        ),
        actor=actor,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        policy_repository=policy_repository,
        outbox_store=outbox_store,
    )
    ref = ticket_ref(ticket.id)
    link = ContextLink(
        organization_id=organization_id,
        conversation_id=conversation.id,
        created_by=actor.user.id,
        provider=ref.provider,
        resource_type=ref.resource_type,
        resource_id=ref.resource_id,
    )
    await context_link_repository.create(link)
    await log_audit(
        audit_repository,
        organization_id=organization_id,
        actor_id=actor.user.id,
        action="context_link.created",
        conversation_id=conversation.id,
        resource_type=ref.resource_type,
        resource_id=ref.resource_id,
        summary={"provider": ref.provider},
    )
    # The ordinary send commits the group, link, first card, audit and outbox together.
    await send_message(
        SendMessageDTO(client_message_id=uuid4(), blocks=[ResourceBlock(**ref.model_dump())]),
        conversation_id=conversation.id,
        actor=actor,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        message_repository=message_repository,
        event_store=event_store,
        media_repository=media_repository,
        policy_repository=policy_repository,
        outbox_store=outbox_store,
        audit_repository=audit_repository,
        uow=uow,
    )
    return ProvisionContextConversationResultDTO(
        conversation_id=conversation.id, created=True, link=_link_dto(link)
    )


async def _internal_members(
    conversation_id: UUID, membership_repository: MembershipRepository
) -> frozenset[UUID]:
    members = await membership_repository.list_active(conversation_id)
    if not members or any(member.role is MemberRole.GUEST for member in members):
        raise PermissionDeniedError("An internal conversation is required.")
    return frozenset(member.principal_id for member in members)


async def prepare_ticket_share(
    dto: ShareTicketDTO,
    *,
    conversation_id: UUID,
    actor: AuthUser,
    token: str,
    itsm: TicketAccessResolver,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
) -> SendMessageDTO:
    refs = [block for block in dto.blocks if isinstance(block, ResourceBlock)]
    if len(refs) != 1:
        raise UnsupportedResourceError("One ticket and an optional comment are required.")
    await require_active_membership(
        conversation_id=conversation_id,
        actor=actor,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
    )
    # A direct peer has role MEMBER even if their Desk account is external.
    recipients = await _internal_members(conversation_id, membership_repository)
    for batch in batched(sorted(recipients), 100, strict=False):
        ids = frozenset(batch)
        ticket = await resolve_ticket(refs[0], actor=actor, token=token, itsm=itsm, participant_ids=ids)
        if not ids <= ticket.participant_ids:
            raise PermissionDeniedError("The destination must contain only active staff.")

    # Avoid holding the conversation lock during HTTP. Recheck under the lock
    # used by member changes and keep it through send_message's commit.
    locked = await conversation_repository.read(conversation_id, with_lock=True)
    if locked is None or recipients != await _internal_members(conversation_id, membership_repository):
        raise PermissionDeniedError("Conversation membership changed. Please retry.")
    return SendMessageDTO(
        client_message_id=dto.client_message_id,
        blocks=[
            block
            if isinstance(block, TextBlock)
            else ResourceBlock(**ticket_ref(UUID(refs[0].resource_id)).model_dump())
            for block in dto.blocks
        ],
    )
