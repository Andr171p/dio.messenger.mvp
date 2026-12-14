from datetime import UTC, datetime, timedelta

from sqlalchemy import CursorResult, and_, delete, func, literal, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from src.application.notifications.delivery import MAX_ATTEMPTS, PushResult
from src.application.notifications.dtos import Preferences
from src.application.notifications.policy import (
    MessageContent,
    PushPayload,
    plain_text,
    preview,
    should_notify,
)
from src.domain.messages.events import MessageCreated
from src.domain.notifications.types import DeliveryStatus as Status
from src.infra.database.models import (
    ContextLinkOrm,
    ConversationPolicyOrm,
)
from src.infra.database.models import (
    ConversationMemberOrm as Member,
)
from src.infra.database.models import (
    ConversationOrm as Conversation,
)
from src.infra.database.models import (
    MessageOrm as Message,
)
from src.infra.database.models import (
    NotificationDeliveryOrm as Job,
)
from src.infra.database.models import (
    NotificationPreferencesOrm as Settings,
)
from src.infra.database.models import (
    PushSubscriptionOrm as Device,
)
from src.infra.database.repositories.messages import visible_thread_message
from src.infra.notifications.queue import NotificationEvent


async def enqueue(session: AsyncSession, event: NotificationEvent) -> int:
    occurred = event.occurred_on
    message_id = None
    hours = 24
    delay = 2
    if isinstance(event, MessageCreated):
        message_id = event.message_id
        audience = Member.principal_id != event.sender_id
        content = await session.scalar(
            select(Message.content).where(
                Message.id == message_id,
                Message.organization_id == event.organization_id,
                Message.conversation_id == event.conversation_id,
                Message.deleted_at.is_(None),
            )
        )
        if content is None:
            return 0
        mentions = content.get("mentions") or {}
        mentioned = bool(mentions.get("all") or mentions.get("principalIds"))
        hours = 8 if mentioned else 2
        delay = 1 if mentioned else 2
    else:
        audience = Member.principal_id == event.principal_id
    expires = occurred + timedelta(hours=hours)
    if expires <= datetime.now(UTC):
        return 0
    devices = (
        select(
            func.gen_random_uuid(),
            literal(event.event_id),
            Device.organization_id,
            literal(event.conversation_id),
            literal(message_id, type_=Job.message_id.type),
            Device.user_id,
            Device.id,
            literal(Status.PENDING.value),
            literal(0),
            literal(occurred),
            literal(occurred + timedelta(seconds=delay)),
            literal(expires),
        )
        .select_from(Member)
        .join(
            Device,
            and_(Device.organization_id == Member.organization_id, Device.user_id == Member.principal_id),
        )
        .where(
            Member.organization_id == event.organization_id,
            Member.conversation_id == event.conversation_id,
            Member.left_at.is_(None),
            Member.deleted_at.is_(None),
            Member.joined_at <= occurred,
            Device.disabled_at.is_(None),
            Device.created_at <= occurred,
            audience,
        )
    )
    statement = (
        insert(Job)
        .from_select(
            [
                "id",
                "event_id",
                "organization_id",
                "conversation_id",
                "message_id",
                "recipient_id",
                "subscription_id",
                "status",
                "attempts",
                "occurred_at",
                "scheduled_at",
                "expires_at",
            ],
            devices,
        )
        .on_conflict_do_nothing(index_elements=[Job.event_id, Job.subscription_id])
    )
    result = await session.execute(statement)
    assert isinstance(result, CursorResult)
    return result.rowcount


async def claim(session: AsyncSession, *, limit: int, now: datetime) -> list[Job]:
    rows = await session.scalars(
        select(Job)
        .where(Job.status.in_([Status.PENDING, Status.RETRY, Status.SENDING]), Job.scheduled_at <= now)
        .order_by(Job.scheduled_at)
        .limit(limit)
        .with_for_update(skip_locked=True)
    )
    claimed = []
    for row in rows:
        if row.expires_at <= now:
            row.status = Status.EXPIRED
        elif row.attempts >= MAX_ATTEMPTS:
            row.status = Status.FAILED
        else:
            row.status = Status.SENDING
            row.attempts += 1
            row.last_attempt_at = now
            row.scheduled_at = now + timedelta(seconds=60)
            claimed.append(row)
    return claimed


async def _visible_message(session: AsyncSession, job: Job, member: Member) -> Message | None:
    return await session.scalar(
        select(Message).where(
            Message.id == job.message_id,
            Message.organization_id == job.organization_id,
            Message.conversation_id == job.conversation_id,
            Message.sender_id != job.recipient_id,
            Message.deleted_at.is_(None),
            Message.created_seq >= member.history_from_seq,
            Message.created_seq > member.last_read_message_seq,
            visible_thread_message(),
        )
    )


async def _private_conversation(session: AsyncSession, job: Job) -> bool:
    external = (
        select(ConversationPolicyOrm.id)
        .where(
            ConversationPolicyOrm.conversation_id == job.conversation_id,
            ConversationPolicyOrm.allow_external_members.is_(True),
        )
        .exists()
    )
    context = select(ContextLinkOrm.id).where(ContextLinkOrm.conversation_id == job.conversation_id).exists()
    guest = (
        select(Member.id)
        .where(
            Member.conversation_id == job.conversation_id, Member.role == "guest", Member.left_at.is_(None)
        )
        .exists()
    )
    return bool(await session.scalar(select(external | context | guest)))


async def prepare(
    session: AsyncSession, job: Job, *, allow_preview: bool
) -> tuple[Device, PushPayload] | None:
    result = await session.execute(
        select(Device, Member, Conversation)
        .select_from(Member)
        .join(Conversation, Conversation.id == Member.conversation_id)
        .join(Device, Device.user_id == Member.principal_id)
        .where(
            Device.id == job.subscription_id,
            Device.disabled_at.is_(None),
            Device.organization_id == job.organization_id,
            Member.organization_id == job.organization_id,
            Member.conversation_id == job.conversation_id,
            Member.principal_id == job.recipient_id,
            Member.joined_at <= job.occurred_at,
            Member.left_at.is_(None),
            Member.deleted_at.is_(None),
            Conversation.organization_id == job.organization_id,
            Conversation.deleted_at.is_(None),
        )
    )
    row = result.one_or_none()
    if row is None:
        return None
    device, member, conversation = row
    settings = await session.get(Settings, (job.organization_id, job.recipient_id))
    prefs = Preferences.model_validate(settings.settings) if settings else Preferences()
    message = await _visible_message(session, job, member) if job.message_id else None
    if job.message_id and not message:
        return None
    content = MessageContent.model_validate(message.content) if message else None
    mentioned = bool(content and content.mentions_user(job.recipient_id))
    reply = False
    if message and message.reply_to_id:
        reply = bool(
            await session.scalar(
                select(Message.id).where(
                    Message.id == message.reply_to_id,
                    Message.sender_id == job.recipient_id,
                    Message.conversation_id == job.conversation_id,
                    Message.organization_id == job.organization_id,
                    Message.created_seq >= member.history_from_seq,
                    Message.deleted_at.is_(None),
                )
            )
        )
    if not should_notify(
        prefs,
        now=datetime.now(UTC),
        conversation_id=job.conversation_id,
        direct=conversation.type == "direct",
        invitation=message is None,
        mentioned=mentioned,
        reply=reply,
    ):
        return None
    title = "DIO Messenger"
    body = "Новое сообщение" if message else "Вас добавили в группу"
    if allow_preview and prefs.show_preview and not await _private_conversation(session, job):
        title = plain_text(conversation.title or "") or title
        if content:
            body = preview(content, mentioned=mentioned)
    return device, PushPayload(
        event_id=job.event_id,
        subscription_id=device.id,
        conversation_id=job.conversation_id,
        message_id=job.message_id,
        created_seq=message.created_seq if message else None,
        title=title,
        body=body,
    )


async def finish(session: AsyncSession, job: Job, result: PushResult | None) -> Status:
    now = datetime.now(UTC)
    status, due = (Status.CANCELLED, now)
    code = None
    if result:
        status, due = result.outcome(attempts=job.attempts, now=now, expires_at=job.expires_at)
        if status != Status.ACCEPTED:
            code = str(result.status or "network")
        if result.invalid:
            await session.execute(
                update(Device)
                .where(
                    Device.id == job.subscription_id,
                    Device.user_id == job.recipient_id,
                    Device.organization_id == job.organization_id,
                )
                .values(disabled_at=now)
            )
    await session.execute(
        update(Job)
        .where(
            Job.id == job.id,
            Job.status == Status.SENDING,
            Job.attempts == job.attempts,
        )
        .values(status=status, scheduled_at=due, last_error_code=code)
    )
    return status


async def cleanup(session: AsyncSession) -> None:
    cutoff = datetime.now(UTC) - timedelta(days=7)
    await session.execute(delete(Job).where(Job.expires_at < cutoff))
    await session.execute(delete(Device).where(Device.disabled_at < cutoff))
