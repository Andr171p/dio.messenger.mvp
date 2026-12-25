"""PostgreSQL integration tests for the 24.12.2026 stability patch."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
from ddf.infra.outbox.sqlalchemy import SqlAlchemyOutboxStore
from sqlalchemy import func, select, update

from src.application.auth import Auth, AuthType, AuthUser
from src.application.conversations import commands as conv_commands
from src.application.conversations.exceptions import ConversationNotFoundError
from src.application.media.commands import require_accessible_object
from src.application.media.exceptions import MediaNotFoundError
from src.application.media.queries import get_gallery_position, get_media_asset
from src.application.messaging.commands import delete_message, edit_message, send_message
from src.application.messaging.dtos import (
    EditMessageDTO,
    ForwardedFromRefDTO,
    MediaBlock,
    SendMessageDTO,
    TextBlock,
)
from src.application.messaging.queries import get_events, get_history
from src.application.pins.commands import pin_message
from src.application.pins.dtos import AddPinDTO
from src.application.polls.commands import create_poll_message, vote_poll
from src.application.polls.dtos import CreatePollDTO, VotePollDTO
from src.application.reactions.commands import add_reaction
from src.application.reactions.dtos import AddReactionDTO
from src.application.threads.commands import create_conversation_thread
from src.application.threads.dtos import CreateThreadDTO
from src.domain.media import (
    MediaAsset,
    MediaObject,
    MediaObjectRole,
    MediaPresentation,
    MediaStatus,
    UploadTargetType,
)
from src.domain.memberships import MemberRole
from src.infra.database.models import (
    ConversationThreadOrm,
    MediaAssetOrm,
    MessageMediaOrm,
    MessageOrm,
    MessagePinOrm,
    MessageReactionOrm,
    PollOptionOrm,
    PollOrm,
    PollVoteOrm,
)
from src.infra.database.models.polls import PollVoteOperationOrm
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
from src.infra.database.repositories.pins import SqlAlchemyPinRepository
from src.infra.database.repositories.policies import SqlAlchemyConversationPolicyRepository
from src.infra.database.repositories.polls import SqlAlchemyPollRepository
from src.infra.database.repositories.reactions import SqlAlchemyReactionRepository
from src.infra.database.repositories.scheduled import SqlAlchemyScheduledMessageRepository
from src.infra.database.repositories.threads import SqlAlchemyThreadRepository
from src.infra.retention.worker import _purge_tombstoned_messages

from .helpers import seed_conversation, seed_membership

pytestmark = pytest.mark.integration


def _actor(user_id: UUID, organization_id: UUID) -> AuthUser:
    return AuthUser(
        id=user_id,
        type=AuthType.USER,
        user=Auth.User(id=user_id, email=f"{user_id}@example.org", organization_id=organization_id),
    )


async def _seed_ready_image(
    db_session,
    *,
    organization_id: UUID,
    conversation_id: UUID,
    owner_id: UUID,
    filename: str = "photo.png",
) -> MediaAsset:
    asset_id = uuid4()
    base_key = f"messenger/staging/{organization_id}/{asset_id}"
    asset = MediaAsset(
        id=asset_id,
        organization_id=organization_id,
        owner_id=owner_id,
        conversation_id=conversation_id,
        filename=filename,
        content_type="image/png",
        size=256,
        status=MediaStatus.READY,
        target_type=UploadTargetType.MESSAGE,
        meta={"type": "image", "width": 160, "height": 120},
        objects=[
            MediaObject(
                id=uuid4(),
                asset_id=asset_id,
                role=MediaObjectRole.ORIGINAL,
                key=base_key,
                content_type="image/png",
                size=256,
            ),
            MediaObject(
                id=uuid4(),
                asset_id=asset_id,
                role=MediaObjectRole.THUMBNAIL,
                key=f"{base_key}.thumb.webp",
                content_type="image/webp",
                size=96,
            ),
        ],
    )
    await SqlAlchemyMediaRepository(db_session).create(asset)
    await db_session.flush()
    return asset


async def test_remove_member_revokes_active_membership_and_blocks_queries(db_session) -> None:
    conv = await seed_conversation(db_session, last_event_seq=2)
    org_id = conv.organization_id
    owner_id = conv.created_by
    removed_id = uuid4()
    await seed_membership(db_session, conversation=conv, principal_id=owner_id, role=MemberRole.OWNER)
    await seed_membership(db_session, conversation=conv, principal_id=removed_id, role=MemberRole.MEMBER)

    convs = SqlAlchemyConversationRepository(db_session)
    members = SqlAlchemyMembershipRepository(db_session)
    msgs = SqlAlchemyMessageRepository(db_session)
    events = SqlAlchemyConversationEventStore(db_session)
    media = SqlAlchemyMediaRepository(db_session)
    policies = SqlAlchemyConversationPolicyRepository(db_session)
    audit = SqlAlchemyAuditRepository(db_session)
    scheduled = SqlAlchemyScheduledMessageRepository(db_session)
    links = SqlAlchemyContextLinkRepository(db_session)
    outbox = SqlAlchemyOutboxStore(db_session)

    asset = await _seed_ready_image(
        db_session,
        organization_id=org_id,
        conversation_id=conv.id,
        owner_id=owner_id,
    )
    await send_message(
        SendMessageDTO(
            client_message_id=uuid4(),
            blocks=[
                TextBlock(text="before kick"),
                MediaBlock(asset_id=asset.id, presentation=MediaPresentation.IMAGE),
            ],
        ),
        conversation_id=conv.id,
        actor=_actor(owner_id, org_id),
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

    # Pre-removal member can read history and media.
    assert (
        len(
            await get_history(
                conv.id,
                actor=_actor(removed_id, org_id),
                conversation_repository=convs,
                membership_repository=members,
                message_repository=msgs,
            )
        )
        == 1
    )
    assert (
        await get_media_asset(
            asset.id,
            actor=_actor(removed_id, org_id),
            media_repository=media,
            conversation_repository=convs,
            membership_repository=members,
        )
    ).id == asset.id

    await conv_commands.remove_member(
        conversation_id=conv.id,
        principal_id=removed_id,
        actor=_actor(owner_id, org_id),
        conversation_repository=convs,
        membership_repository=members,
        context_link_repository=links,
        scheduled_repository=scheduled,
        event_store=events,
        outbox_store=outbox,
        uow=db_session,
        audit_repository=audit,
    )

    assert await members.get_active(conversation_id=conv.id, principal_id=removed_id) is None
    stored_member = await members.find_member(conv.id, removed_id)
    assert stored_member is not None and stored_member.left_at is not None

    with pytest.raises(ConversationNotFoundError):
        await get_history(
            conv.id,
            actor=_actor(removed_id, org_id),
            conversation_repository=convs,
            membership_repository=members,
            message_repository=msgs,
        )
    with pytest.raises(ConversationNotFoundError):
        await get_events(
            conv.id,
            actor=_actor(removed_id, org_id),
            after_seq=0,
            conversation_repository=convs,
            membership_repository=members,
            event_store=events,
        )
    with pytest.raises(ConversationNotFoundError):
        await get_media_asset(
            asset.id,
            actor=_actor(removed_id, org_id),
            media_repository=media,
            conversation_repository=convs,
            membership_repository=members,
        )
    with pytest.raises(ConversationNotFoundError):
        await require_accessible_object(
            asset.id,
            actor=_actor(removed_id, org_id),
            media_repository=media,
            conversation_repository=convs,
            membership_repository=members,
        )


async def test_cross_conversation_forwarding_media_acl_and_source_soft_delete(db_session) -> None:
    org_id = uuid4()
    author_a, forwarder, member_b = uuid4(), uuid4(), uuid4()
    conv_a = await seed_conversation(db_session, organization_id=org_id, created_by=author_a, title="Chat A")
    conv_b = await seed_conversation(db_session, organization_id=org_id, created_by=forwarder, title="Chat B")
    await seed_membership(db_session, conversation=conv_a, principal_id=author_a, role=MemberRole.OWNER)
    await seed_membership(db_session, conversation=conv_a, principal_id=forwarder, role=MemberRole.MEMBER)
    await seed_membership(db_session, conversation=conv_b, principal_id=forwarder, role=MemberRole.OWNER)
    await seed_membership(db_session, conversation=conv_b, principal_id=member_b, role=MemberRole.MEMBER)

    convs = SqlAlchemyConversationRepository(db_session)
    members = SqlAlchemyMembershipRepository(db_session)
    msgs = SqlAlchemyMessageRepository(db_session)
    events = SqlAlchemyConversationEventStore(db_session)
    media = SqlAlchemyMediaRepository(db_session)
    policies = SqlAlchemyConversationPolicyRepository(db_session)
    audit = SqlAlchemyAuditRepository(db_session)
    outbox = SqlAlchemyOutboxStore(db_session)

    orig_asset = await _seed_ready_image(
        db_session,
        organization_id=org_id,
        conversation_id=conv_a.id,
        owner_id=author_a,
    )
    source_msg = await send_message(
        SendMessageDTO(
            client_message_id=uuid4(),
            blocks=[
                TextBlock(text="shared chart"),
                MediaBlock(asset_id=orig_asset.id, presentation=MediaPresentation.IMAGE),
            ],
        ),
        conversation_id=conv_a.id,
        actor=_actor(author_a, org_id),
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

    forwarded_msg = await send_message(
        SendMessageDTO(
            client_message_id=uuid4(),
            blocks=[],
            forwarded_from=ForwardedFromRefDTO(conversation_id=conv_a.id, message_id=source_msg.id),
        ),
        conversation_id=conv_b.id,
        actor=_actor(forwarder, org_id),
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
    cloned_asset_id = UUID(forwarded_msg.content["blocks"][1]["assetId"])
    assert cloned_asset_id != orig_asset.id
    assert forwarded_msg.content["forwardedFrom"]["authorId"] == str(author_a)

    # Conversation B member accesses cloned asset, denied on Conversation A's original asset.
    cloned_dto = await get_media_asset(
        cloned_asset_id,
        actor=_actor(member_b, org_id),
        media_repository=media,
        conversation_repository=convs,
        membership_repository=members,
    )
    assert cloned_dto.id == cloned_asset_id
    assert cloned_dto.has_thumbnail is True
    _, cloned_obj = await require_accessible_object(
        cloned_asset_id,
        actor=_actor(member_b, org_id),
        media_repository=media,
        conversation_repository=convs,
        membership_repository=members,
        role=MediaObjectRole.THUMBNAIL,
    )
    assert cloned_obj.role is MediaObjectRole.THUMBNAIL

    with pytest.raises(ConversationNotFoundError):
        await get_media_asset(
            orig_asset.id,
            actor=_actor(member_b, org_id),
            media_repository=media,
            conversation_repository=convs,
            membership_repository=members,
        )
    with pytest.raises(ConversationNotFoundError):
        await require_accessible_object(
            orig_asset.id,
            actor=_actor(member_b, org_id),
            media_repository=media,
            conversation_repository=convs,
            membership_repository=members,
        )

    # Soft-deleting original message in Conversation A blocks A's MediaAsset via is_deleted_message_media,
    # while keeping Conversation B's cloned MediaAsset accessible!
    await delete_message(
        conversation_id=conv_a.id,
        message_id=source_msg.id,
        actor=_actor(author_a, org_id),
        conversation_repository=convs,
        membership_repository=members,
        message_repository=msgs,
        event_store=events,
        outbox_store=outbox,
        uow=db_session,
    )
    assert await media.is_deleted_message_media(orig_asset.id) is True
    assert await media.is_deleted_message_media(cloned_asset_id) is False

    with pytest.raises(MediaNotFoundError):
        await get_media_asset(
            orig_asset.id,
            actor=_actor(author_a, org_id),
            media_repository=media,
            conversation_repository=convs,
            membership_repository=members,
        )
    with pytest.raises(MediaNotFoundError):
        await require_accessible_object(
            orig_asset.id,
            actor=_actor(author_a, org_id),
            media_repository=media,
            conversation_repository=convs,
            membership_repository=members,
        )

    still_accessible = await get_media_asset(
        cloned_asset_id,
        actor=_actor(member_b, org_id),
        media_repository=media,
        conversation_repository=convs,
        membership_repository=members,
    )
    assert still_accessible.id == cloned_asset_id


async def test_sync_message_links_removes_dropped_media_from_gallery_after_edit(db_session) -> None:
    conv = await seed_conversation(db_session)
    org_id = conv.organization_id
    sender_id = conv.created_by
    await seed_membership(db_session, conversation=conv, principal_id=sender_id, role=MemberRole.OWNER)

    convs = SqlAlchemyConversationRepository(db_session)
    members = SqlAlchemyMembershipRepository(db_session)
    msgs = SqlAlchemyMessageRepository(db_session)
    events = SqlAlchemyConversationEventStore(db_session)
    media = SqlAlchemyMediaRepository(db_session)
    policies = SqlAlchemyConversationPolicyRepository(db_session)
    audit = SqlAlchemyAuditRepository(db_session)
    outbox = SqlAlchemyOutboxStore(db_session)

    asset_1 = await _seed_ready_image(
        db_session, organization_id=org_id, conversation_id=conv.id, owner_id=sender_id, filename="1.png"
    )
    asset_2 = await _seed_ready_image(
        db_session, organization_id=org_id, conversation_id=conv.id, owner_id=sender_id, filename="2.png"
    )

    msg = await send_message(
        SendMessageDTO(
            client_message_id=uuid4(),
            blocks=[
                MediaBlock(asset_id=asset_1.id, presentation=MediaPresentation.IMAGE),
                MediaBlock(asset_id=asset_2.id, presentation=MediaPresentation.IMAGE),
            ],
        ),
        conversation_id=conv.id,
        actor=_actor(sender_id, org_id),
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

    before_pos = await get_gallery_position(
        asset_1.id,
        msg.id,
        actor=_actor(sender_id, org_id),
        media_repository=media,
        conversation_repository=convs,
        membership_repository=members,
    )
    assert (before_pos.position, before_pos.total) == (1, 2)

    await edit_message(
        EditMessageDTO(
            blocks=[MediaBlock(asset_id=asset_2.id, presentation=MediaPresentation.IMAGE)],
            expected_revision=msg.revision,
        ),
        conversation_id=conv.id,
        message_id=msg.id,
        actor=_actor(sender_id, org_id),
        conversation_repository=convs,
        membership_repository=members,
        message_repository=msgs,
        event_store=events,
        media_repository=media,
        outbox_store=outbox,
        uow=db_session,
    )

    with pytest.raises(MediaNotFoundError):
        await get_gallery_position(
            asset_1.id,
            msg.id,
            actor=_actor(sender_id, org_id),
            media_repository=media,
            conversation_repository=convs,
            membership_repository=members,
        )

    remaining_pos = await get_gallery_position(
        asset_2.id,
        msg.id,
        actor=_actor(sender_id, org_id),
        media_repository=media,
        conversation_repository=convs,
        membership_repository=members,
    )
    assert (remaining_pos.position, remaining_pos.total) == (1, 1)
    assert remaining_pos.previous is None and remaining_pos.next is None


async def _seed_tombstone_purge_graph(
    db_session,
    *,
    conv,
    owner_id: UUID,
    peer_id: UUID,
    orphan_asset_id: UUID,
    live_asset_id: UUID,
) -> tuple[UUID, UUID, UUID, UUID, UUID]:
    org_id = conv.organization_id
    convs = SqlAlchemyConversationRepository(db_session)
    members = SqlAlchemyMembershipRepository(db_session)
    msgs = SqlAlchemyMessageRepository(db_session)
    events = SqlAlchemyConversationEventStore(db_session)
    media = SqlAlchemyMediaRepository(db_session)
    policies = SqlAlchemyConversationPolicyRepository(db_session)
    pins = SqlAlchemyPinRepository(db_session)
    reactions = SqlAlchemyReactionRepository(db_session)
    threads = SqlAlchemyThreadRepository(db_session)
    polls = SqlAlchemyPollRepository(db_session)
    audit = SqlAlchemyAuditRepository(db_session)
    outbox = SqlAlchemyOutboxStore(db_session)

    rich_msg = await send_message(
        SendMessageDTO(
            client_message_id=uuid4(),
            blocks=[
                TextBlock(text="to be tombstoned"),
                MediaBlock(asset_id=orphan_asset_id, presentation=MediaPresentation.IMAGE),
            ],
        ),
        conversation_id=conv.id,
        actor=_actor(owner_id, org_id),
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
    await pin_message(
        AddPinDTO(message_id=rich_msg.id),
        conversation_id=conv.id,
        actor=_actor(owner_id, org_id),
        conversation_repository=convs,
        membership_repository=members,
        message_repository=msgs,
        pin_repository=pins,
        event_store=events,
        outbox_store=outbox,
        uow=db_session,
        audit_repository=audit,
    )
    await add_reaction(
        AddReactionDTO(message_id=rich_msg.id, emoji="🔥"),
        conversation_id=conv.id,
        actor=_actor(peer_id, org_id),
        conversation_repository=convs,
        membership_repository=members,
        message_repository=msgs,
        reaction_repository=reactions,
        event_store=events,
        outbox_store=outbox,
        uow=db_session,
    )
    thread_dto = await create_conversation_thread(
        CreateThreadDTO(root_message_id=rich_msg.id, title="Discussion"),
        conversation_id=conv.id,
        actor=_actor(owner_id, org_id),
        conversation_repository=convs,
        membership_repository=members,
        message_repository=msgs,
        thread_repository=threads,
        event_store=events,
        outbox_store=outbox,
        uow=db_session,
    )
    reply_msg = await send_message(
        SendMessageDTO(
            client_message_id=uuid4(),
            blocks=[
                TextBlock(text="surviving reply"),
                MediaBlock(asset_id=live_asset_id, presentation=MediaPresentation.IMAGE),
            ],
            reply_to_id=rich_msg.id,
            thread_id=thread_dto.id,
        ),
        conversation_id=conv.id,
        actor=_actor(peer_id, org_id),
        conversation_repository=convs,
        membership_repository=members,
        message_repository=msgs,
        event_store=events,
        media_repository=media,
        policy_repository=policies,
        outbox_store=outbox,
        uow=db_session,
        audit_repository=audit,
        thread_repository=threads,
    )
    poll_dto = await create_poll_message(
        CreatePollDTO(
            client_message_id=uuid4(),
            question="Purge poll?",
            options=["Yes", "No"],
            allows_multiple=False,
            show_voters=True,
        ),
        conversation_id=conv.id,
        actor=_actor(owner_id, org_id),
        conversation_repository=convs,
        membership_repository=members,
        message_repository=msgs,
        poll_repository=polls,
        media_repository=media,
        thread_repository=threads,
        event_store=events,
        outbox_store=outbox,
        uow=db_session,
    )
    await vote_poll(
        VotePollDTO(option_ids=[poll_dto.options[0].id], operation_id=uuid4()),
        conversation_id=conv.id,
        poll_id=poll_dto.id,
        actor=_actor(peer_id, org_id),
        conversation_repository=convs,
        membership_repository=members,
        message_repository=msgs,
        poll_repository=polls,
        event_store=events,
        outbox_store=outbox,
        uow=db_session,
    )
    for target_msg_id in (rich_msg.id, poll_dto.message_id):
        await delete_message(
            conversation_id=conv.id,
            message_id=target_msg_id,
            actor=_actor(owner_id, org_id),
            conversation_repository=convs,
            membership_repository=members,
            message_repository=msgs,
            event_store=events,
            outbox_store=outbox,
            uow=db_session,
        )
    return rich_msg.id, poll_dto.id, poll_dto.message_id, reply_msg.id, thread_dto.id


async def test_purge_tombstoned_messages_cleans_dependents_without_fk_errors(db_session) -> None:
    conv = await seed_conversation(db_session)
    org_id = conv.organization_id
    owner_id = conv.created_by
    peer_id = uuid4()
    await seed_membership(db_session, conversation=conv, principal_id=owner_id, role=MemberRole.OWNER)
    await seed_membership(db_session, conversation=conv, principal_id=peer_id, role=MemberRole.MEMBER)

    orphan_asset = await _seed_ready_image(
        db_session,
        organization_id=org_id,
        conversation_id=conv.id,
        owner_id=owner_id,
        filename="orphan.png",
    )
    live_asset = await _seed_ready_image(
        db_session,
        organization_id=org_id,
        conversation_id=conv.id,
        owner_id=peer_id,
        filename="live.png",
    )
    rich_msg_id, poll_id, poll_msg_id, reply_msg_id, thread_id = await _seed_tombstone_purge_graph(
        db_session,
        conv=conv,
        owner_id=owner_id,
        peer_id=peer_id,
        orphan_asset_id=orphan_asset.id,
        live_asset_id=live_asset.id,
    )

    aged_deleted_at = datetime.now(UTC) - timedelta(days=45)
    await db_session.execute(
        update(MessageOrm)
        .where(MessageOrm.id.in_([rich_msg_id, poll_msg_id]))
        .values(deleted_at=aged_deleted_at)
    )
    await db_session.flush()

    cutoff = datetime.now(UTC) - timedelta(days=30)
    purged = await _purge_tombstoned_messages(db_session, tombstone_cutoff=cutoff)
    await db_session.flush()

    assert purged == 2
    assert await db_session.get(MessageOrm, rich_msg_id) is None
    assert await db_session.get(MessageOrm, poll_msg_id) is None

    # Reply survives with reply_to_id cleared; thread survives with root_message_id cleared.
    surviving_reply = await db_session.get(MessageOrm, reply_msg_id)
    assert surviving_reply is not None
    assert surviving_reply.reply_to_id is None
    assert surviving_reply.thread_id == thread_id

    surviving_thread = await db_session.get(ConversationThreadOrm, thread_id)
    assert surviving_thread is not None
    assert surviving_thread.root_message_id is None

    # Dependent rows for purged messages are gone.
    for model, col, val in (
        (MessageMediaOrm, MessageMediaOrm.message_id, rich_msg_id),
        (MessagePinOrm, MessagePinOrm.message_id, rich_msg_id),
        (MessageReactionOrm, MessageReactionOrm.message_id, rich_msg_id),
        (PollOrm, PollOrm.id, poll_id),
        (PollOptionOrm, PollOptionOrm.poll_id, poll_id),
        (PollVoteOrm, PollVoteOrm.poll_id, poll_id),
        (PollVoteOperationOrm, PollVoteOperationOrm.poll_id, poll_id),
    ):
        remaining = await db_session.scalar(select(func.count()).select_from(model).where(col == val))
        assert int(remaining or 0) == 0

    # Orphaned media_asset is marked deleted, while live reply's media_asset stays READY.
    orphan_row = await db_session.get(MediaAssetOrm, orphan_asset.id)
    assert orphan_row is not None
    assert orphan_row.status == MediaStatus.DELETED.value
    assert orphan_row.deleted_at is not None

    live_row = await db_session.get(MediaAssetOrm, live_asset.id)
    assert live_row is not None
    assert live_row.status == MediaStatus.READY.value
    assert live_row.deleted_at is None
