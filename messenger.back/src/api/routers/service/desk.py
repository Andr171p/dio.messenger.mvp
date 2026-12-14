from typing import Annotated

from fastapi import APIRouter, Header, Request

from src.api.dependencies.audit import AuditRepositoryDep
from src.api.dependencies.auth import CurrentClient, authenticate, get_current_user
from src.api.dependencies.conversations import ConversationRepositoryDep, MembershipRepositoryDep
from src.api.dependencies.db import DBSession, OutboxDep
from src.api.dependencies.itsm import ContextLinkRepositoryDep, ItsmAdapterDep
from src.api.dependencies.media import MediaRepositoryDep
from src.api.dependencies.messaging import ConversationEventStoreDep, MessageRepositoryDep
from src.api.dependencies.policies import ConversationPolicyRepositoryDep
from src.application.auth.exceptions import PermissionDeniedError
from src.application.itsm import collaboration
from src.application.itsm.dtos import ProvisionContextConversationResultDTO, TicketConversationRequestDTO

router = APIRouter(prefix="/v1/service", tags=["service-itsm"])


@router.post("/conversations/from-resource", summary="Создать или открыть внутренний чат заявки")
async def create_ticket_conversation(
    dto: TicketConversationRequestDTO,
    request: Request,
    service: CurrentClient,
    user_token: Annotated[str, Header(alias="X-Desk-User-Token")],
    context_link_repository: ContextLinkRepositoryDep,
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
) -> ProvisionContextConversationResultDTO:
    actor = get_current_user(await authenticate(user_token, cache=request.app.state.auth_cache))
    if service.user and service.user.organization_id != actor.user.organization_id:
        raise PermissionDeniedError("Service and actor must belong to the same organization.")
    return await collaboration.ensure_ticket_conversation(
        dto,
        actor=actor,
        token=user_token,
        itsm=itsm,
        context_link_repository=context_link_repository,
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
