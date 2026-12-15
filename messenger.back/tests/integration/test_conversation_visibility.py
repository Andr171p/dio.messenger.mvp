from __future__ import annotations

from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
from ddf.infra.outbox.sqlalchemy import SqlAlchemyOutboxStore

from src.application.auth import Auth, AuthType, AuthUser
from src.application.auth.exceptions import PermissionDeniedError
from src.application.conversations import commands as conv_commands
from src.application.conversations.dtos import AddMemberDTO, CreateDirectConversationDTO
from src.application.conversations.queries import list_conversations
from src.application.conversations.visibility import hide_direct_conversation, unblock_conversation
from src.application.messaging.commands import edit_message, send_message
from src.application.messaging.dtos import EditMessageDTO, SendMessageDTO, TextBlock
from src.application.messaging.queries import get_events, get_history
from src.application.search.queries import search_messages
from src.application.sync.queries import get_sync_manifest
from src.domain.conversations import Conversation, ConversationType
from src.domain.itsm import ContextLink
from src.domain.memberships import ConversationMembership, MemberRole
from src.domain.scheduled import ScheduledMessage, ScheduledMessageStatus
from src.infra.database.models.scheduled import ScheduledMessageOrm
from src.infra.database.repositories.audit import SqlAlchemyAuditRepository
from src.infra.database.repositories.conversations import (
    SqlAlchemyConversationRepository,
    SqlAlchemyMembershipRepository,
)
from src.infra.database.repositories.itsm import SqlAlchemyContextLinkRepository
from src.infra.database.repositories.media import SqlAlchemyMediaRepository
from src.infra.database.repositories.messages import (
    SqlAlchemyConversationEventStore,
    SqlAlchemyMessageRepository,
)
from src.infra.database.repositories.policies import SqlAlchemyConversationPolicyRepository
from src.infra.database.repositories.scheduled import SqlAlchemyScheduledMessageRepository
from src.infra.database.repositories.search import SqlAlchemyMessageSearchRepository

from .helpers import seed_conversation, seed_membership

pytestmark = pytest.mark.integration


def _actor(user_id: UUID, organization_id: UUID) -> AuthUser:
    return AuthUser(
        id=user_id,
        type=AuthType.USER,
        user=Auth.User(id=user_id, email=f"{user_id}@example.org", organization_id=organization_id),
    )


async def _seed_direct(db_session, *, org_id: UUID, user_a: UUID, user_b: UUID) -> Conversation:
    conv = Conversation(organization_id=org_id, type=ConversationType.DIRECT, created_by=user_a)
    await SqlAlchemyConversationRepository(db_session).create(conv)
    await seed_membership(db_session, conversation=conv, principal_id=user_a)
    await seed_membership(db_session, conversation=conv, principal_id=user_b)
    await db_session.flush()
    return conv


async def test_direct_hide_and_peer_reopen_redacts_old_history(db_session) -> None:
    org_id, user_a, user_b = uuid4(), uuid4(), uuid4()
    conv = await _seed_direct(db_session, org_id=org_id, user_a=user_a, user_b=user_b)

    convs = SqlAlchemyConversationRepository(db_session)
    members = SqlAlchemyMembershipRepository(db_session)
    msgs = SqlAlchemyMessageRepository(db_session)
    events = SqlAlchemyConversationEventStore(db_session)
    media = SqlAlchemyMediaRepository(db_session)
    policies = SqlAlchemyConversationPolicyRepository(db_session)
    audit = SqlAlchemyAuditRepository(db_session)
    scheduled = SqlAlchemyScheduledMessageRepository(db_session)
    search = SqlAlchemyMessageSearchRepository(db_session)
    outbox = SqlAlchemyOutboxStore(db_session)

    old_msg = await send_message(
        SendMessageDTO(client_message_id=uuid4(), blocks=[TextBlock(text="before-hide secret")]),
        conversation_id=conv.id,
        actor=_actor(user_b, org_id),
        conversation_repository=convs,
        membership_repository=members,
        message_repository=msgs,
        event_store=events,
        media_repository=media,
        policy_repository=policies,
        outbox_store=outbox,
        uow=db_session,
        audit_repository=audit,
    )

    await hide_direct_conversation(
        conv.id,
        actor=_actor(user_a, org_id),
        block=False,
        conversation_repository=convs,
        membership_repository=members,
        scheduled_repository=scheduled,
        outbox_store=outbox,
        uow=db_session,
    )

    assert (
        await list_conversations(
            actor=_actor(user_a, org_id), conversation_repository=convs, membership_repository=members
        )
        == []
    )
    manifest = await get_sync_manifest(
        actor=_actor(user_a, org_id), conversation_repository=convs, membership_repository=members
    )
    assert manifest.conversations == []
    hidden_search = await search_messages(
        actor=_actor(user_a, org_id),
        q="before-hide",
        conversation_id=None,
        author_id=None,
        from_at=None,
        to_at=None,
        has_attachment=None,
        resource_provider=None,
        resource_type=None,
        resource_id=None,
        limit=20,
        conversation_repository=convs,
        membership_repository=members,
        search_repository=search,
    )
    assert hidden_search.items == []

    # Peer edits pre-cutover message then sends a new message -> reopens chat for user_a.
    await edit_message(
        EditMessageDTO(blocks=[TextBlock(text="edited secret")]),
        conversation_id=conv.id,
        message_id=old_msg.id,
        actor=_actor(user_b, org_id),
        conversation_repository=convs,
        membership_repository=members,
        message_repository=msgs,
        event_store=events,
        media_repository=media,
        outbox_store=outbox,
        uow=db_session,
    )
    new_msg = await send_message(
        SendMessageDTO(client_message_id=uuid4(), blocks=[TextBlock(text="after-reopen hello")]),
        conversation_id=conv.id,
        actor=_actor(user_b, org_id),
        conversation_repository=convs,
        membership_repository=members,
        message_repository=msgs,
        event_store=events,
        media_repository=media,
        policy_repository=policies,
        outbox_store=outbox,
        uow=db_session,
        audit_repository=audit,
    )

    visible_history = await get_history(
        conv.id,
        actor=_actor(user_a, org_id),
        conversation_repository=convs,
        membership_repository=members,
        message_repository=msgs,
    )
    assert [m.id for m in visible_history] == [new_msg.id]

    visible_events = await get_events(
        conv.id,
        actor=_actor(user_a, org_id),
        after_seq=1,
        conversation_repository=convs,
        membership_repository=members,
        event_store=events,
    )
    assert [e.type for e in visible_events] == ["message.edited", "message.created"]
    assert visible_events[0].payload == {}
    assert visible_events[1].payload["messageId"] == str(new_msg.id)


async def test_direct_block_cancels_scheduled_and_unblock_keeps_cutover(db_session) -> None:
    org_id, user_a, user_b = uuid4(), uuid4(), uuid4()
    conv = await _seed_direct(db_session, org_id=org_id, user_a=user_a, user_b=user_b)

    convs = SqlAlchemyConversationRepository(db_session)
    members = SqlAlchemyMembershipRepository(db_session)
    scheduled = SqlAlchemyScheduledMessageRepository(db_session)
    outbox = SqlAlchemyOutboxStore(db_session)

    pending = ScheduledMessage(
        conversation_id=conv.id,
        organization_id=org_id,
        sender_id=user_a,
        payload={"clientMessageId": str(uuid4()), "blocks": [{"type": "text", "text": "pending"}]},
        send_at=datetime.now(UTC) + timedelta(minutes=10),
        status=ScheduledMessageStatus.PENDING,
        client_message_id=uuid4(),
    )
    failed = ScheduledMessage(
        conversation_id=conv.id,
        organization_id=org_id,
        sender_id=user_a,
        payload={"clientMessageId": str(uuid4()), "blocks": [{"type": "text", "text": "failed"}]},
        send_at=datetime.now(UTC) - timedelta(minutes=5),
        status=ScheduledMessageStatus.FAILED,
        client_message_id=uuid4(),
    )
    await scheduled.create(pending, media_ids=[])
    await scheduled.create(failed, media_ids=[])
    await db_session.flush()

    await hide_direct_conversation(
        conv.id,
        actor=_actor(user_a, org_id),
        block=True,
        conversation_repository=convs,
        membership_repository=members,
        scheduled_repository=scheduled,
        outbox_store=outbox,
        uow=db_session,
    )

    assert await members.has_active_block(conv.id) is True
    assert len(await convs.list_blocked(organization_id=org_id, principal_id=user_a)) == 1
    pending_row = await db_session.get(ScheduledMessageOrm, pending.id)
    failed_row = await db_session.get(ScheduledMessageOrm, failed.id)
    assert pending_row is not None and pending_row.status == ScheduledMessageStatus.CANCELLED.value
    assert failed_row is not None and failed_row.deleted_at is not None

    with pytest.raises(PermissionDeniedError):
        await conv_commands.create_direct_conversation(
            CreateDirectConversationDTO(peer_id=user_a),
            actor=_actor(user_b, org_id),
            conversation_repository=convs,
            membership_repository=members,
            outbox_store=outbox,
            uow=db_session,
        )

    await unblock_conversation(
        conv.id,
        actor=_actor(user_a, org_id),
        conversation_repository=convs,
        membership_repository=members,
        outbox_store=outbox,
        uow=db_session,
    )
    assert await members.has_active_block(conv.id) is False


async def test_group_leave_block_and_last_owner_close_unlink(db_session) -> None:
    conv = await seed_conversation(db_session, last_event_seq=3)
    owner_id, member_id = conv.created_by, uuid4()
    await seed_membership(db_session, conversation=conv, principal_id=owner_id, role=MemberRole.OWNER)
    await seed_membership(db_session, conversation=conv, principal_id=member_id, role=MemberRole.MEMBER)

    convs = SqlAlchemyConversationRepository(db_session)
    members = SqlAlchemyMembershipRepository(db_session)
    links = SqlAlchemyContextLinkRepository(db_session)
    scheduled = SqlAlchemyScheduledMessageRepository(db_session)
    events = SqlAlchemyConversationEventStore(db_session)
    audit = SqlAlchemyAuditRepository(db_session)
    outbox = SqlAlchemyOutboxStore(db_session)

    await links.create(
        ContextLink(
            organization_id=conv.organization_id,
            conversation_id=conv.id,
            provider="diodesk",
            resource_type="ticket",
            resource_id=str(uuid4()),
            created_by=owner_id,
        )
    )

    await conv_commands.remove_member(
        conversation_id=conv.id,
        principal_id=member_id,
        actor=_actor(member_id, conv.organization_id),
        block=True,
        conversation_repository=convs,
        membership_repository=members,
        context_link_repository=links,
        scheduled_repository=scheduled,
        event_store=events,
        outbox_store=outbox,
        uow=db_session,
        audit_repository=audit,
    )

    with pytest.raises(PermissionDeniedError):
        await conv_commands.add_member(
            AddMemberDTO(principal_id=member_id),
            conversation_id=conv.id,
            actor=_actor(owner_id, conv.organization_id),
            conversation_repository=convs,
            membership_repository=members,
            event_store=events,
            outbox_store=outbox,
            uow=db_session,
        )

    await unblock_conversation(
        conv.id,
        actor=_actor(member_id, conv.organization_id),
        conversation_repository=convs,
        membership_repository=members,
        outbox_store=outbox,
        uow=db_session,
    )

    rejoined = await conv_commands.add_member(
        AddMemberDTO(principal_id=member_id),
        conversation_id=conv.id,
        actor=_actor(owner_id, conv.organization_id),
        conversation_repository=convs,
        membership_repository=members,
        event_store=events,
        outbox_store=outbox,
        uow=db_session,
    )
    assert rejoined.principal_id == member_id

    # Remove member, then last owner leaves and closes the group.
    await conv_commands.remove_member(
        conversation_id=conv.id,
        principal_id=member_id,
        actor=_actor(owner_id, conv.organization_id),
        conversation_repository=convs,
        membership_repository=members,
        context_link_repository=links,
        scheduled_repository=scheduled,
        event_store=events,
        outbox_store=outbox,
        uow=db_session,
        audit_repository=audit,
    )
    await conv_commands.remove_member(
        conversation_id=conv.id,
        principal_id=owner_id,
        actor=_actor(owner_id, conv.organization_id),
        conversation_repository=convs,
        membership_repository=members,
        context_link_repository=links,
        scheduled_repository=scheduled,
        event_store=events,
        outbox_store=outbox,
        uow=db_session,
        audit_repository=audit,
    )

    assert await convs.read(conv.id) is None
    assert await links.get_by_conversation(conv.id) is None
