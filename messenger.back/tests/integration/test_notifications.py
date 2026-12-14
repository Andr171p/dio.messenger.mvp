from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import text, update

from src.application.auth.dtos import Auth, AuthType, AuthUser
from src.application.notifications.delivery import PushResult
from src.application.notifications.dtos import Preferences, PushKeys, RegisterSubscription
from src.application.notifications.subscriptions import SubscriptionConflictError
from src.domain.messages.events import MessageCreated
from src.domain.notifications.events import GroupInvitation
from src.domain.notifications.types import DeliveryStatus
from src.infra.database.models import ConversationMemberOrm, MessageOrm, PushSubscriptionOrm
from src.infra.database.repositories.notification_jobs import claim, enqueue, finish, prepare
from src.infra.database.repositories.notifications import SqlNotificationRepository

from .helpers import seed_conversation, seed_membership, seed_message

pytestmark = pytest.mark.integration


@pytest.fixture(autouse=True)
async def isolated_queue(db_session) -> None:
    # A worker may have left due jobs in the shared integration database.
    await db_session.execute(
        text("CREATE TEMP TABLE notification_deliveries (LIKE public.notification_deliveries INCLUDING ALL)")
    )
    await db_session.commit()


def actor() -> AuthUser:
    user = Auth.User(id=uuid4(), organization_id=uuid4(), email="user@example.com")
    return AuthUser(id=user.id, type=AuthType.USER, user=user)


def subscription() -> RegisterSubscription:
    return RegisterSubscription(
        device_id=uuid4(),
        endpoint=f"https://fcm.googleapis.com/send/{uuid4()}",
        keys=PushKeys(p256dh="A" * 87, auth="A" * 22),
    )


async def test_device_ownership_and_patch(db_session) -> None:
    repo = SqlNotificationRepository(db_session)
    user = actor()
    dto = subscription()
    device = await repo.register(user, dto)
    assert await repo.register(user, dto) == device
    await repo.disable(actor(), device)
    await repo.preferences(user, Preferences(enabled=False))
    result = await repo.preferences(user, Preferences(mentions=False))
    assert not result.enabled and not result.mentions
    assert (await db_session.get(PushSubscriptionOrm, device)).disabled_at is None
    await db_session.commit()
    with pytest.raises(SubscriptionConflictError):
        await repo.register(actor(), dto)


@pytest.mark.parametrize("reason", ["read", "deleted", "left", "hidden", "muted", "other_org", "disabled"])
async def test_recheck_before_dispatch(db_session, reason: str) -> None:
    user = actor()
    repo = SqlNotificationRepository(db_session)
    device_id = await repo.register(user, subscription())
    conversation = await seed_conversation(db_session, organization_id=user.user.organization_id)
    member = await seed_membership(db_session, conversation=conversation, principal_id=user.id)
    sender = uuid4()
    message_id = await seed_message(
        db_session, conversation=conversation, sender_id=sender, created_seq=3, text="hello"
    )
    event = MessageCreated(
        organization_id=conversation.organization_id,
        conversation_id=conversation.id,
        message_id=message_id,
        sender_id=sender,
        client_message_id=uuid4(),
        created_seq=3,
        event_seq=3,
    )
    assert await enqueue(db_session, event) == 1
    assert await enqueue(db_session, event) == 0
    assert not await claim(db_session, limit=1, now=event.occurred_on)
    jobs = await claim(db_session, limit=1, now=event.occurred_on + timedelta(seconds=3))
    job = jobs[0]
    await db_session.commit()
    request = await prepare(db_session, job, allow_preview=True)
    assert request and request[1].body == "Новое сообщение"
    await db_session.commit()
    await repo.preferences(user, Preferences(show_preview=True))
    request = await prepare(db_session, job, allow_preview=True)
    assert request and request[1].body == "hello"
    await db_session.commit()
    if reason == "read":
        await db_session.execute(
            update(ConversationMemberOrm)
            .where(ConversationMemberOrm.id == member.id)
            .values(last_read_message_seq=3)
        )
    elif reason == "deleted":
        await db_session.execute(
            update(MessageOrm).where(MessageOrm.id == message_id).values(deleted_at=datetime.now(UTC))
        )
    elif reason == "left":
        await db_session.execute(
            update(ConversationMemberOrm)
            .where(ConversationMemberOrm.id == member.id)
            .values(left_at=datetime.now(UTC))
        )
    elif reason == "hidden":
        await db_session.execute(
            update(ConversationMemberOrm)
            .where(ConversationMemberOrm.id == member.id)
            .values(history_from_seq=4)
        )
    elif reason == "muted":
        await repo.preferences(user, Preferences(conversations={conversation.id: "muted"}))
    elif reason == "disabled":
        await repo.disable(user, device_id)
    else:
        await db_session.execute(
            update(PushSubscriptionOrm)
            .where(PushSubscriptionOrm.id == device_id)
            .values(organization_id=uuid4())
        )
    assert await prepare(db_session, job, allow_preview=True) is None
    assert await finish(db_session, job, None) == DeliveryStatus.CANCELLED


async def test_invite_multi_device_and_recovery(db_session) -> None:
    user = actor()
    repo = SqlNotificationRepository(db_session)
    for _ in range(3):
        await repo.register(user, subscription())
    conversation = await seed_conversation(db_session, organization_id=user.user.organization_id)
    await seed_membership(db_session, conversation=conversation, principal_id=user.id)
    event = GroupInvitation(
        organization_id=conversation.organization_id, conversation_id=conversation.id, principal_id=user.id
    )
    assert await enqueue(db_session, event) == 3
    now = datetime.now(UTC) + timedelta(seconds=5)
    jobs = await claim(db_session, limit=8, now=now)
    assert len(jobs) == 3
    await db_session.flush()
    assert await finish(db_session, jobs[0], PushResult(410)) == DeliveryStatus.FAILED
    assert (await db_session.get(PushSubscriptionOrm, jobs[0].subscription_id)).disabled_at
    assert await finish(db_session, jobs[1], PushResult(201)) == DeliveryStatus.ACCEPTED
    assert not await claim(db_session, limit=8, now=now)
    recovered = await claim(db_session, limit=8, now=now + timedelta(seconds=61))
    assert len(recovered) == 1 and recovered[0].attempts == 2
