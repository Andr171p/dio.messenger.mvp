from uuid import UUID

from fastapi import APIRouter, status

from src.api.dependencies.audit import AuditRepositoryDep
from src.api.dependencies.auth import BearerToken, CurrentUser
from src.api.dependencies.conversations import ConversationRepositoryDep, MembershipRepositoryDep
from src.api.dependencies.db import DBSession, OutboxDep
from src.api.dependencies.itsm import ContextLinkRepositoryDep, ItsmAdapterDep
from src.api.dependencies.media import MediaRepositoryDep
from src.api.dependencies.messaging import ConversationEventStoreDep, MessageRepositoryDep
from src.api.dependencies.policies import ConversationPolicyRepositoryDep
from src.application.itsm import collaboration
from src.application.itsm.dtos import ShareTicketDTO, TicketConversationDTO
from src.application.messaging.commands import send_message
from src.application.messaging.dtos import MessageDTO

router = APIRouter(prefix="/v1", tags=["itsm"])


@router.get("/resources/tickets/{ticket_id}/conversation", summary="Найти доступный чат заявки")
async def ticket_conversation(
    ticket_id: UUID,
    auth: CurrentUser,
    token: BearerToken,
    conversation_repository: ConversationRepositoryDep,
    membership_repository: MembershipRepositoryDep,
    context_link_repository: ContextLinkRepositoryDep,
    itsm: ItsmAdapterDep,
) -> TicketConversationDTO:
    await collaboration.resolve_ticket(
        collaboration.ticket_ref(ticket_id), actor=auth, token=token, itsm=itsm
    )
    link = await collaboration.linked_chat(
        ticket_id,
        actor=auth,
        context_link_repository=context_link_repository,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
    )
    return TicketConversationDTO(conversation_id=link.conversation_id if link else None)


@router.post(
    "/conversations/{conversation_id}/share-ticket",
    summary="Поделиться заявкой из DIO Desk",
    status_code=status.HTTP_201_CREATED,
)
async def share_ticket(
    conversation_id: UUID,
    dto: ShareTicketDTO,
    auth: CurrentUser,
    token: BearerToken,
    session: DBSession,
    conversation_repository: ConversationRepositoryDep,
    membership_repository: MembershipRepositoryDep,
    message_repository: MessageRepositoryDep,
    event_store: ConversationEventStoreDep,
    media_repository: MediaRepositoryDep,
    policy_repository: ConversationPolicyRepositoryDep,
    outbox_store: OutboxDep,
    audit_repository: AuditRepositoryDep,
    itsm: ItsmAdapterDep,
) -> MessageDTO:
    command = await collaboration.prepare_ticket_share(
        dto,
        conversation_id=conversation_id,
        actor=auth,
        token=token,
        itsm=itsm,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
    )
    return await send_message(
        command,
        conversation_id=conversation_id,
        actor=auth,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        message_repository=message_repository,
        event_store=event_store,
        media_repository=media_repository,
        policy_repository=policy_repository,
        outbox_store=outbox_store,
        audit_repository=audit_repository,
        uow=session,
    )
