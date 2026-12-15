from uuid import UUID

from fastapi import APIRouter, status

from src.api.dependencies.auth import CurrentUser
from src.api.dependencies.conversations import ConversationRepositoryDep, MembershipRepositoryDep
from src.api.dependencies.db import DBSession, OutboxDep
from src.api.dependencies.scheduled import ScheduledMessageRepositoryDep
from src.application.conversations import visibility
from src.application.conversations.dtos import HideDirectConversationDTO

router = APIRouter(prefix="/v1", tags=["conversations"])


@router.post(
    "/conversations/{conversation_id}/hide",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Удалить личный чат у себя и при желании заблокировать собеседника",
)
async def hide_direct_conversation(
    conversation_id: UUID,
    dto: HideDirectConversationDTO,
    auth: CurrentUser,
    conversation_repository: ConversationRepositoryDep,
    membership_repository: MembershipRepositoryDep,
    scheduled_repository: ScheduledMessageRepositoryDep,
    outbox_store: OutboxDep,
    session: DBSession,
) -> None:
    await visibility.hide_direct_conversation(
        conversation_id,
        actor=auth,
        block=dto.block,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        scheduled_repository=scheduled_repository,
        outbox_store=outbox_store,
        uow=session,
    )


@router.get("/blocked-conversations", summary="Мои блокировки")
async def list_blocked_conversations(
    auth: CurrentUser,
    conversation_repository: ConversationRepositoryDep,
    membership_repository: MembershipRepositoryDep,
) -> list[visibility.BlockedConversationDTO]:
    return await visibility.list_blocked(
        actor=auth,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
    )


@router.delete(
    "/blocked-conversations/{conversation_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Снять блокировку без восстановления истории или членства",
)
async def unblock_conversation(
    conversation_id: UUID,
    auth: CurrentUser,
    conversation_repository: ConversationRepositoryDep,
    membership_repository: MembershipRepositoryDep,
    outbox_store: OutboxDep,
    session: DBSession,
) -> None:
    await visibility.unblock_conversation(
        conversation_id,
        actor=auth,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        outbox_store=outbox_store,
        uow=session,
    )
