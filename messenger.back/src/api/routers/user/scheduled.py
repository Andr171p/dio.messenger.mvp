from uuid import UUID

from fastapi import APIRouter, status

from src.api.dependencies.auth import CurrentUser
from src.api.dependencies.conversations import ConversationRepositoryDep, MembershipRepositoryDep
from src.api.dependencies.db import DBSession, OutboxDep
from src.api.dependencies.media import MediaRepositoryDep
from src.api.dependencies.policies import ConversationPolicyRepositoryDep
from src.api.dependencies.scheduled import ScheduledMessageRepositoryDep
from src.application.scheduled import commands
from src.application.scheduled.dtos import (
    CreateScheduledMessageDTO,
    ScheduledMessageDTO,
    UpdateScheduledMessageDTO,
)
from src.infra.scheduled.delivery import deliver

router = APIRouter(prefix="/v1", tags=["scheduled-messages"])


@router.post(
    "/conversations/{conversation_id}/scheduled-messages",
    status_code=status.HTTP_201_CREATED,
    summary="Запланировать отправку сообщения",
)
async def create_scheduled_message(
    conversation_id: UUID,
    dto: CreateScheduledMessageDTO,
    auth: CurrentUser,
    session: DBSession,
    outbox: OutboxDep,
    media_repository: MediaRepositoryDep,
    policy_repository: ConversationPolicyRepositoryDep,
    conversation_repository: ConversationRepositoryDep,
    membership_repository: MembershipRepositoryDep,
    scheduled_repository: ScheduledMessageRepositoryDep,
) -> ScheduledMessageDTO:
    return await commands.create_scheduled_message(
        dto,
        conversation_id=conversation_id,
        actor=auth,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        scheduled_repository=scheduled_repository,
        outbox_store=outbox,
        media_repository=media_repository,
        policy_repository=policy_repository,
        uow=session,
    )


@router.get(
    "/conversations/{conversation_id}/scheduled-messages",
    status_code=status.HTTP_200_OK,
    summary="Список ожидающих отложенных сообщений автора",
)
async def list_scheduled_messages(
    conversation_id: UUID,
    auth: CurrentUser,
    conversation_repository: ConversationRepositoryDep,
    membership_repository: MembershipRepositoryDep,
    scheduled_repository: ScheduledMessageRepositoryDep,
) -> list[ScheduledMessageDTO]:
    return await commands.list_scheduled_messages(
        conversation_id=conversation_id,
        actor=auth,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        scheduled_repository=scheduled_repository,
    )


@router.get("/scheduled-messages", summary="Все ожидающие и неотправленные сообщения автора")
async def list_my_schedule(
    auth: CurrentUser, scheduled_repository: ScheduledMessageRepositoryDep
) -> list[ScheduledMessageDTO]:
    rows = await scheduled_repository.list_for_author(
        organization_id=auth.user.organization_id, sender_id=auth.user.id
    )
    return [commands.to_dto(row) for row in rows]


@router.delete("/conversations/{conversation_id}/scheduled-messages/{scheduled_id}")
async def cancel_scheduled_message(
    conversation_id: UUID,
    scheduled_id: UUID,
    auth: CurrentUser,
    session: DBSession,
    scheduled_repository: ScheduledMessageRepositoryDep,
    outbox: OutboxDep,
    revision: int | None = None,
) -> ScheduledMessageDTO:
    return await commands.cancel_scheduled_message(
        conversation_id=conversation_id,
        scheduled_id=scheduled_id,
        revision=revision,
        actor=auth,
        scheduled_repository=scheduled_repository,
        outbox_store=outbox,
        uow=session,
    )


@router.delete("/scheduled-messages/{scheduled_id}", summary="Отменить отложенное сообщение")
async def cancel_my_message(
    scheduled_id: UUID,
    revision: int,
    auth: CurrentUser,
    session: DBSession,
    scheduled_repository: ScheduledMessageRepositoryDep,
    outbox: OutboxDep,
) -> ScheduledMessageDTO:
    return await commands.cancel_scheduled_message(
        conversation_id=None,
        scheduled_id=scheduled_id,
        revision=revision,
        actor=auth,
        scheduled_repository=scheduled_repository,
        outbox_store=outbox,
        uow=session,
    )


@router.patch("/scheduled-messages/{scheduled_id}", summary="Изменить отложенное сообщение")
async def update_scheduled_message(
    scheduled_id: UUID,
    dto: UpdateScheduledMessageDTO,
    auth: CurrentUser,
    session: DBSession,
    conversation_repository: ConversationRepositoryDep,
    membership_repository: MembershipRepositoryDep,
    scheduled_repository: ScheduledMessageRepositoryDep,
    outbox: OutboxDep,
    media_repository: MediaRepositoryDep,
    policy_repository: ConversationPolicyRepositoryDep,
) -> ScheduledMessageDTO:
    return await commands.update_scheduled_message(
        dto,
        scheduled_id=scheduled_id,
        actor=auth,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
        scheduled_repository=scheduled_repository,
        outbox_store=outbox,
        media_repository=media_repository,
        policy_repository=policy_repository,
        uow=session,
    )


@router.post("/scheduled-messages/{scheduled_id}/send-now", summary="Отправить сейчас")
async def send_now(
    scheduled_id: UUID,
    revision: int,
    auth: CurrentUser,
    session: DBSession,
    scheduled_repository: ScheduledMessageRepositoryDep,
) -> ScheduledMessageDTO:
    entity = await commands.lock_pending(
        scheduled_id,
        actor=auth,
        scheduled_repository=scheduled_repository,
        revision=revision,
    )
    await deliver(session, entity, actor=auth)
    await session.commit()
    return commands.to_dto(entity)
