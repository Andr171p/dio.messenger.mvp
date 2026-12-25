from __future__ import annotations

from typing import Any

import asyncio
import json
import shutil
import subprocess
import sys
from datetime import UTC, datetime
from uuid import UUID, uuid4

import pytest
from ddf.application.events import serialize_event
from ddf.application.realtime import Connection, Event, Subscription
from pydantic import ValidationError

from src.application.auth import Auth, AuthType, AuthUser
from src.application.auth.exceptions import PermissionDeniedError
from src.application.conversations import commands as conv_commands
from src.application.conversations.dtos import (
    CreateDirectConversationDTO,
    CreateGroupConversationDTO,
)
from src.application.conversations.exceptions import ConversationNotFoundError
from src.application.media.commands import require_accessible_object
from src.application.media.config import MediaConfig
from src.application.media.exceptions import MediaNotFoundError
from src.application.media.metadata import ImageMeta, VideoMeta
from src.application.media.processing import process_uploaded_asset
from src.application.media.queries import get_media_asset
from src.application.media.validation import build_ready_meta, sniff_content_type
from src.application.messaging.builders import build_message_dto
from src.application.messaging.commands import delete_message, edit_message, send_message
from src.application.messaging.content import same_send_fingerprint
from src.application.messaging.dtos import (
    EditMessageDTO,
    ForwardedFromRefDTO,
    MediaBlock,
    SendMessageDTO,
    TextBlock,
)
from src.application.messaging.exceptions import (
    IdempotencyConflictError,
    MessageContentInvalidError,
    MessageNotFoundError,
    MessageRevisionConflictError,
)
from src.domain.conversations import Conversation, ConversationType
from src.domain.events import ConversationEvent
from src.domain.itsm import ContextLink
from src.domain.media import (
    MediaAsset,
    MediaObject,
    MediaObjectRole,
    MediaPresentation,
    MediaStatus,
    UploadTargetType,
)
from src.domain.memberships import ConversationMembership, MemberRole
from src.domain.memberships.events import MemberRemoved
from src.domain.messages import Message, create_message
from src.domain.policies import ConversationPolicy
from src.infra.realtime.fanout import publish_domain_event_payload
from src.infra.realtime.rooms import conversation_room, user_room
from src.infra.realtime.sessions import MessengerConnectionManager, WsSessionRegistry


def _actor(user_id: UUID, organization_id: UUID) -> AuthUser:
    return AuthUser(
        id=user_id,
        type=AuthType.USER,
        user=Auth.User(id=user_id, email=f"{user_id}@example.org", organization_id=organization_id),
    )


class _FakeUow:
    def __init__(self) -> None:
        self.commits = 0
        self.rollbacks = 0

    async def commit(self) -> None:
        self.commits += 1

    async def rollback(self) -> None:
        self.rollbacks += 1


class _FakeOutbox:
    def __init__(self) -> None:
        self.saved: list[Any] = []

    async def save_all(self, messages) -> None:
        self.saved.extend(messages)


class _FakeMemberRepo:
    def __init__(self, members: list[ConversationMembership] | None = None) -> None:
        self._members = list(members or [])

    def all_active(self, conversation_id: UUID) -> list[ConversationMembership]:
        return [
            m
            for m in self._members
            if m.conversation_id == conversation_id and m.left_at is None and m.deleted_at is None
        ]

    async def list_active(self, conversation_id: UUID) -> list[ConversationMembership]:
        return self.all_active(conversation_id)

    async def get_active(self, *, conversation_id: UUID, principal_id: UUID) -> ConversationMembership | None:
        return next(
            (m for m in self.all_active(conversation_id) if m.principal_id == principal_id),
            None,
        )

    async def find_member(self, conversation_id: UUID, principal_id: UUID) -> ConversationMembership | None:
        return next(
            (
                m
                for m in self._members
                if m.conversation_id == conversation_id and m.principal_id == principal_id
            ),
            None,
        )

    async def create(self, entity: ConversationMembership) -> ConversationMembership:
        self._members.append(entity)
        return entity

    async def update(self, entity: ConversationMembership) -> None:
        for idx, item in enumerate(self._members):
            if item.id == entity.id:
                self._members[idx] = entity
                return

    async def has_role(self, conversation_id: UUID, *, role: MemberRole) -> bool:
        return any(m.role is role for m in self.all_active(conversation_id))


class _FakeConvRepo:
    def __init__(
        self,
        conversations: list[Conversation] | None,
        memberships: _FakeMemberRepo,
    ) -> None:
        self._items = {c.id: c for c in (conversations or [])}
        self._memberships = memberships

    async def create(self, entity: Conversation) -> Conversation:
        self._items[entity.id] = entity
        return entity

    async def read(self, uid: UUID, with_lock: bool = False) -> Conversation | None:  # noqa: ARG002
        conv = self._items.get(uid)
        return None if conv is None or conv.deleted_at is not None else conv

    async def update(self, entity: Conversation) -> None:
        self._items[entity.id] = entity

    async def allocate_event_seq(self, conversation_id: UUID) -> int:
        conv = self._items[conversation_id]
        conv.last_event_seq += 1
        return conv.last_event_seq

    async def find_direct_between(
        self, *, organization_id: UUID, principal_a: UUID, principal_b: UUID
    ) -> Conversation | None:
        pair = {principal_a, principal_b}
        for conv in self._items.values():
            if (
                conv.organization_id == organization_id
                and conv.type is ConversationType.DIRECT
                and conv.deleted_at is None
            ):
                active = {m.principal_id for m in self._memberships.all_active(conv.id)}
                if pair.issubset(active):
                    return conv
        return None


class _FakeMessageRepo:
    def __init__(self, messages: list[Message] | None = None) -> None:
        self.items: dict[UUID, Message] = {m.id: m for m in (messages or [])}

    async def create(self, entity: Message) -> Message:
        self.items[entity.id] = entity
        return entity

    async def read(self, uid: UUID) -> Message | None:
        return self.items.get(uid)

    async def update(self, entity: Message) -> None:
        self.items[entity.id] = entity

    async def get_by_client_message_id(
        self,
        *,
        conversation_id: UUID,
        sender_id: UUID,
        client_message_id: UUID,
    ) -> Message | None:
        return next(
            (
                m
                for m in self.items.values()
                if m.conversation_id == conversation_id
                and m.sender_id == sender_id
                and m.client_message_id == client_message_id
            ),
            None,
        )


class _FakeMediaRepo:
    def __init__(
        self,
        assets: list[MediaAsset] | None = None,
        messages: _FakeMessageRepo | None = None,
    ) -> None:
        self.items: dict[UUID, MediaAsset] = {a.id: a for a in (assets or [])}
        self.links: dict[UUID, list[UUID]] = {}
        self._messages = messages

    async def create(self, entity: MediaAsset) -> MediaAsset:
        self.items[entity.id] = entity
        return entity

    async def read(self, uid: UUID) -> MediaAsset | None:
        return self.items.get(uid)

    async def update(self, entity: MediaAsset) -> None:
        self.items[entity.id] = entity

    async def link_to_message(
        self, *, message_id: UUID, asset_ids: list[UUID], start_position: int = 0
    ) -> None:
        del start_position
        existing = self.links.setdefault(message_id, [])
        existing.extend(asset_ids)

    async def sync_message_links(self, *, message_id: UUID, asset_ids: list[UUID]) -> None:
        if asset_ids:
            self.links[message_id] = list(asset_ids)
        else:
            self.links.pop(message_id, None)

    async def get_attached_message_seq(self, asset_id: UUID) -> int | None:
        if self._messages is None:
            return None
        seqs = [
            msg.created_seq
            for msg_id, asset_ids in self.links.items()
            if asset_id in asset_ids
            and (msg := self._messages.items.get(msg_id)) is not None
            and not msg.is_tombstone
        ]
        return max(seqs) if seqs else None

    async def is_deleted_message_media(self, asset_id: UUID) -> bool:
        linked_msg_ids = [msg_id for msg_id, asset_ids in self.links.items() if asset_id in asset_ids]
        if not linked_msg_ids:
            return False
        if self._messages is None:
            return False
        has_live = any(
            (msg := self._messages.items.get(msg_id)) is not None and not msg.is_tombstone
            for msg_id in linked_msg_ids
        )
        return not has_live


class _FakePolicyRepo:
    def __init__(self, policies: list[ConversationPolicy] | None = None) -> None:
        self.items: dict[UUID, ConversationPolicy] = {p.conversation_id: p for p in (policies or [])}

    async def get_for_conversation(self, conversation_id: UUID) -> ConversationPolicy | None:
        return self.items.get(conversation_id)

    async def upsert(self, policy: ConversationPolicy) -> ConversationPolicy:
        self.items[policy.conversation_id] = policy
        return policy


class _FakeEventStore:
    def __init__(self) -> None:
        self.events: list[ConversationEvent] = []

    async def append(self, event: ConversationEvent) -> None:
        self.events.append(event)


class _FakeScheduledRepo:
    def __init__(self, has_pending: bool = False) -> None:
        self.has_pending = has_pending
        self.calls: list[tuple[UUID, UUID]] = []

    async def cancel_for_member(self, *, conversation_id: UUID, sender_id: UUID) -> bool:
        self.calls.append((conversation_id, sender_id))
        return self.has_pending


class _FakeAuditRepo:
    def __init__(self) -> None:
        self.events: list[Any] = []

    async def append(self, event: Any) -> Any:
        self.events.append(event)
        return event


class _FakeContextLinkRepo:
    async def get_by_conversation(self, conversation_id: UUID) -> ContextLink | None:  # noqa: ARG002
        return None

    async def delete(self, link: ContextLink) -> None:
        pass


class _RecordingWebSocket:
    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    async def send_text(self, text: str) -> None:
        self.sent.append(json.loads(text))


def _ready_image_asset(
    *,
    organization_id: UUID,
    owner_id: UUID,
    conversation_id: UUID,
    include_staging: bool = False,
    thumb_size: int = 120,
    thumb_key_suffix: str = ".thumb.webp",
) -> MediaAsset:
    asset_id = uuid4()
    base_key = f"messenger/staging/{organization_id}/{asset_id}"
    objects = [
        MediaObject(
            id=uuid4(),
            asset_id=asset_id,
            role=MediaObjectRole.ORIGINAL,
            key=base_key,
            content_type="image/png",
            size=512,
        ),
        MediaObject(
            id=uuid4(),
            asset_id=asset_id,
            role=MediaObjectRole.THUMBNAIL,
            key=f"{base_key}{thumb_key_suffix}",
            content_type="image/webp",
            size=thumb_size,
        ),
    ]
    if include_staging:
        objects.append(
            MediaObject(
                id=uuid4(),
                asset_id=asset_id,
                role=MediaObjectRole.STAGING,
                key=f"{base_key}.upload",
                content_type="image/png",
                size=512,
            )
        )
    return MediaAsset(
        id=asset_id,
        organization_id=organization_id,
        owner_id=owner_id,
        conversation_id=conversation_id,
        filename="diagram.png",
        content_type="image/png",
        size=512,
        status=MediaStatus.READY,
        target_type=UploadTargetType.MESSAGE,
        meta={"type": "image", "width": 320, "height": 240},
        objects=objects,
    )


# ---------------------------------------------------------------------------
# 1. Member Removal Flow
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("removed_role", [MemberRole.ADMIN, MemberRole.MEMBER, MemberRole.GUEST])
async def test_owner_removes_admin_member_or_guest(removed_role: MemberRole) -> None:
    org_id, owner_id, target_id = uuid4(), uuid4(), uuid4()
    group = Conversation(
        organization_id=org_id,
        type=ConversationType.GROUP,
        title="Core",
        created_by=owner_id,
        last_event_seq=4,
    )
    now = datetime.now(UTC)
    owner = ConversationMembership(
        conversation_id=group.id,
        organization_id=org_id,
        principal_id=owner_id,
        role=MemberRole.OWNER,
        joined_at=now,
    )
    target = ConversationMembership(
        conversation_id=group.id,
        organization_id=org_id,
        principal_id=target_id,
        role=removed_role,
        joined_at=now,
    )
    members = _FakeMemberRepo([owner, target])
    convs = _FakeConvRepo([group], members)
    scheduled = _FakeScheduledRepo(has_pending=True)
    events = _FakeEventStore()
    outbox = _FakeOutbox()
    audit = _FakeAuditRepo()
    uow = _FakeUow()

    await conv_commands.remove_member(
        conversation_id=group.id,
        principal_id=target_id,
        actor=_actor(owner_id, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        context_link_repository=_FakeContextLinkRepo(),  # type: ignore[arg-type]
        scheduled_repository=scheduled,  # type: ignore[arg-type]
        event_store=events,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
        audit_repository=audit,  # type: ignore[arg-type]
    )

    assert target.left_at is not None
    assert await members.get_active(conversation_id=group.id, principal_id=target_id) is None
    assert scheduled.calls == [(group.id, target_id)]
    assert len(events.events) == 1
    assert events.events[0].type == "member.removed"
    assert events.events[0].payload == {
        "principalId": str(target_id),
        "eventSeq": 5,
        "removedById": str(owner_id),
    }
    assert len(audit.events) == 1
    assert audit.events[0].action == "member.removed"
    assert audit.events[0].actor_id == owner_id
    assert audit.events[0].resource_id == str(target_id)

    outbox_types = [getattr(ev, "type", "") for ev in outbox.saved]
    assert "member.removed" in outbox_types
    assert "scheduled_message.changed" in outbox_types
    assert "conversation.visibility_changed" in outbox_types
    vis_events = [ev for ev in outbox.saved if getattr(ev, "type", "") == "conversation.visibility_changed"]
    assert [ev.payload["principal_id"] for ev in vis_events] == [str(target_id)]
    assert uow.commits == 1


@pytest.mark.parametrize("actor_role", [MemberRole.ADMIN, MemberRole.MEMBER, MemberRole.GUEST])
async def test_non_owner_cannot_remove_another_member(actor_role: MemberRole) -> None:
    org_id, owner_id, actor_id, target_id = uuid4(), uuid4(), uuid4(), uuid4()
    group = Conversation(
        organization_id=org_id,
        type=ConversationType.GROUP,
        title="Core",
        created_by=owner_id,
    )
    now = datetime.now(UTC)
    members = _FakeMemberRepo(
        [
            ConversationMembership(
                conversation_id=group.id,
                organization_id=org_id,
                principal_id=owner_id,
                role=MemberRole.OWNER,
                joined_at=now,
            ),
            ConversationMembership(
                conversation_id=group.id,
                organization_id=org_id,
                principal_id=actor_id,
                role=actor_role,
                joined_at=now,
            ),
            ConversationMembership(
                conversation_id=group.id,
                organization_id=org_id,
                principal_id=target_id,
                role=MemberRole.MEMBER,
                joined_at=now,
            ),
        ]
    )
    convs = _FakeConvRepo([group], members)

    with pytest.raises(PermissionDeniedError, match="Insufficient permissions"):
        await conv_commands.remove_member(
            conversation_id=group.id,
            principal_id=target_id,
            actor=_actor(actor_id, org_id),
            conversation_repository=convs,  # type: ignore[arg-type]
            membership_repository=members,  # type: ignore[arg-type]
            context_link_repository=_FakeContextLinkRepo(),  # type: ignore[arg-type]
            scheduled_repository=_FakeScheduledRepo(),  # type: ignore[arg-type]
            event_store=_FakeEventStore(),  # type: ignore[arg-type]
            outbox_store=_FakeOutbox(),  # type: ignore[arg-type]
            uow=_FakeUow(),
        )


async def test_owner_cannot_remove_owner_or_remove_in_direct_conversation() -> None:
    org_id, owner_id, co_owner_id, peer_id = uuid4(), uuid4(), uuid4(), uuid4()
    now = datetime.now(UTC)
    group = Conversation(
        organization_id=org_id,
        type=ConversationType.GROUP,
        title="Owners",
        created_by=owner_id,
    )
    direct = Conversation(
        organization_id=org_id,
        type=ConversationType.DIRECT,
        created_by=owner_id,
    )
    members = _FakeMemberRepo(
        [
            ConversationMembership(
                conversation_id=group.id,
                organization_id=org_id,
                principal_id=owner_id,
                role=MemberRole.OWNER,
                joined_at=now,
            ),
            ConversationMembership(
                conversation_id=group.id,
                organization_id=org_id,
                principal_id=co_owner_id,
                role=MemberRole.OWNER,
                joined_at=now,
            ),
            ConversationMembership(
                conversation_id=direct.id,
                organization_id=org_id,
                principal_id=owner_id,
                role=MemberRole.MEMBER,
                joined_at=now,
            ),
            ConversationMembership(
                conversation_id=direct.id,
                organization_id=org_id,
                principal_id=peer_id,
                role=MemberRole.MEMBER,
                joined_at=now,
            ),
        ]
    )
    convs = _FakeConvRepo([group, direct], members)
    deps: dict[str, Any] = {
        "conversation_repository": convs,
        "membership_repository": members,
        "context_link_repository": _FakeContextLinkRepo(),
        "scheduled_repository": _FakeScheduledRepo(),
        "event_store": _FakeEventStore(),
        "outbox_store": _FakeOutbox(),
        "uow": _FakeUow(),
    }

    with pytest.raises(PermissionDeniedError, match="Cannot remove the conversation owner"):
        await conv_commands.remove_member(
            conversation_id=group.id,
            principal_id=co_owner_id,
            actor=_actor(owner_id, org_id),
            **deps,
        )

    with pytest.raises(PermissionDeniedError, match="Cannot remove members from a direct conversation"):
        await conv_commands.remove_member(
            conversation_id=direct.id,
            principal_id=peer_id,
            actor=_actor(owner_id, org_id),
            **deps,
        )


async def test_member_removed_fanout_and_ws_manager_drops_conversation_access() -> None:
    org_id, conv_id, owner_id, removed_id = uuid4(), uuid4(), uuid4(), uuid4()
    domain_event = MemberRemoved(
        organization_id=org_id,
        conversation_id=conv_id,
        principal_id=removed_id,
        event_seq=7,
        removed_by_id=owner_id,
    )
    published: list[tuple[Event[Any], Any]] = []

    registry = WsSessionRegistry()
    manager = MessengerConnectionManager(registry)
    owner_ws = _RecordingWebSocket()
    removed_ws = _RecordingWebSocket()
    owner_conn = Connection(owner_ws)  # type: ignore[arg-type]
    removed_conn = Connection(removed_ws)  # type: ignore[arg-type]

    conv_room = conversation_room(conv_id)
    removed_user_room = user_room(organization_id=org_id, user_id=removed_id)
    sub = Subscription(topic="conversation", key=str(conv_id))

    async def publisher(realtime_event: Event[Any], *, to) -> None:
        published.append((realtime_event, to))
        manager.emit(realtime_event, to=to)

    with manager.connect(owner_conn), manager.connect(removed_conn):
        owner_writer = asyncio.create_task(owner_conn.write())
        removed_writer = asyncio.create_task(removed_conn.write())
        registry.register(owner_conn, organization_id=org_id, user_id=owner_id)
        registry.register(removed_conn, organization_id=org_id, user_id=removed_id)
        manager.join(removed_conn, removed_user_room)
        manager.subscribe(owner_conn, sub, conv_room)
        manager.subscribe(removed_conn, sub, conv_room)

        await publish_domain_event_payload(
            event_type=domain_event.event_type,
            payload=serialize_event(domain_event),
            publisher=publisher,
        )

        # Post-removal conversation event must NOT reach the removed user's connection.
        manager.emit(
            Event(
                type="message.created",
                payload={"conversationId": str(conv_id), "eventSeq": 8},
                occurred_at=datetime.now(UTC),
            ),
            to=conv_room,
        )
        await asyncio.sleep(0.02)
        owner_conn.request_close()
        removed_conn.request_close()
        await asyncio.gather(owner_writer, removed_writer)

    assert [(ev.type, room) for ev, room in published] == [
        ("member.removed", conv_room),
        ("member.removed", removed_user_room),
        ("access.revoked", removed_user_room),
    ]
    assert [frame["type"] for frame in owner_ws.sent] == ["member.removed", "message.created"]
    assert [frame["type"] for frame in removed_ws.sent] == [
        "member.removed",
        "member.removed",
        "access.revoked",
    ]


# ---------------------------------------------------------------------------
# 2. New Conversation Realtime Visibility
# ---------------------------------------------------------------------------


async def test_stage_group_and_create_direct_emit_visibility_for_all_memberships() -> None:
    org_id, owner_id, member_id, guest_id = uuid4(), uuid4(), uuid4(), uuid4()
    members = _FakeMemberRepo()
    convs = _FakeConvRepo([], members)
    policies = _FakePolicyRepo()
    group_outbox = _FakeOutbox()

    group = await conv_commands.stage_group_conversation(
        CreateGroupConversationDTO(
            title="Launch Room",
            member_ids=[member_id, owner_id],
            guest_ids=[guest_id],
        ),
        actor=_actor(owner_id, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        outbox_store=group_outbox,  # type: ignore[arg-type]
        policy_repository=policies,  # type: ignore[arg-type]
    )

    group_vis = [
        (ev.payload["conversation_id"], ev.payload["principal_id"])
        for ev in group_outbox.saved
        if getattr(ev, "type", "") == "conversation.visibility_changed"
    ]
    assert group_vis == [
        (str(group.id), str(owner_id)),
        (str(group.id), str(member_id)),
        (str(group.id), str(guest_id)),
    ]

    peer_id = uuid4()
    direct_outbox = _FakeOutbox()
    direct_uow = _FakeUow()
    direct_dto = await conv_commands.create_direct_conversation(
        CreateDirectConversationDTO(peer_id=peer_id),
        actor=_actor(owner_id, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        outbox_store=direct_outbox,  # type: ignore[arg-type]
        uow=direct_uow,
    )

    direct_vis = [
        (ev.payload["conversation_id"], ev.payload["principal_id"])
        for ev in direct_outbox.saved
        if getattr(ev, "type", "") == "conversation.visibility_changed"
    ]
    assert direct_vis == [
        (str(direct_dto.id), str(owner_id)),
        (str(direct_dto.id), str(peer_id)),
    ]
    assert direct_uow.commits == 1


# ---------------------------------------------------------------------------
# 3. Message Editing & Soft-Deletion
# ---------------------------------------------------------------------------


async def test_edit_message_revisions_idempotent_retry_and_media_link_sync() -> None:
    org_id, sender_id, mentioned_id = uuid4(), uuid4(), uuid4()
    group = Conversation(
        organization_id=org_id,
        type=ConversationType.GROUP,
        title="Dev",
        created_by=sender_id,
    )
    now = datetime.now(UTC)
    members = _FakeMemberRepo(
        [
            ConversationMembership(
                conversation_id=group.id,
                organization_id=org_id,
                principal_id=sender_id,
                role=MemberRole.OWNER,
                joined_at=now,
            ),
            ConversationMembership(
                conversation_id=group.id,
                organization_id=org_id,
                principal_id=mentioned_id,
                role=MemberRole.MEMBER,
                joined_at=now,
            ),
        ]
    )
    convs = _FakeConvRepo([group], members)
    msgs = _FakeMessageRepo()
    asset_1 = _ready_image_asset(organization_id=org_id, owner_id=sender_id, conversation_id=group.id)
    asset_2 = _ready_image_asset(organization_id=org_id, owner_id=sender_id, conversation_id=group.id)
    media = _FakeMediaRepo([asset_1, asset_2], messages=msgs)
    events = _FakeEventStore()
    outbox = _FakeOutbox()
    uow = _FakeUow()

    sent = await send_message(
        SendMessageDTO(
            client_message_id=uuid4(),
            blocks=[
                TextBlock(text="v1"),
                MediaBlock(asset_id=asset_1.id, presentation=MediaPresentation.IMAGE),
            ],
            mentions=[mentioned_id],
        ),
        conversation_id=group.id,
        actor=_actor(sender_id, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        message_repository=msgs,  # type: ignore[arg-type]
        event_store=events,  # type: ignore[arg-type]
        media_repository=media,  # type: ignore[arg-type]
        policy_repository=_FakePolicyRepo(),  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
        audit_repository=_FakeAuditRepo(),  # type: ignore[arg-type]
    )
    assert sent.revision == 1
    assert media.links[sent.id] == [asset_1.id]

    edit_cmd = EditMessageDTO(
        blocks=[
            TextBlock(text="v2"),
            MediaBlock(asset_id=asset_2.id, presentation=MediaPresentation.IMAGE),
        ],
        expected_revision=1,
    )
    edited = await edit_message(
        edit_cmd,
        conversation_id=group.id,
        message_id=sent.id,
        actor=_actor(sender_id, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        message_repository=msgs,  # type: ignore[arg-type]
        event_store=events,  # type: ignore[arg-type]
        media_repository=media,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
    )
    assert edited.revision == 2
    assert edited.edited_at is not None
    assert media.links[sent.id] == [asset_2.id]
    edited_events = [e for e in events.events if e.type == "message.edited"]
    assert len(edited_events) == 1
    assert edited_events[0].payload["revision"] == 2
    assert edited_events[0].payload["editedAt"] == edited.edited_at.isoformat()
    assert edited_events[0].payload["content"] == edited.content

    # Idempotent retry with expected_revision=1 (expected_revision + 1 == 2) and identical blocks
    retry = await edit_message(
        edit_cmd,
        conversation_id=group.id,
        message_id=sent.id,
        actor=_actor(sender_id, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        message_repository=msgs,  # type: ignore[arg-type]
        event_store=events,  # type: ignore[arg-type]
        media_repository=media,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
    )
    assert retry.revision == 2
    assert len([e for e in events.events if e.type == "message.edited"]) == 1

    # Stale expected_revision with differing blocks raises MessageRevisionConflictError
    with pytest.raises(MessageRevisionConflictError):
        await edit_message(
            EditMessageDTO(blocks=[TextBlock(text="conflicting edit")], expected_revision=1),
            conversation_id=group.id,
            message_id=sent.id,
            actor=_actor(sender_id, org_id),
            conversation_repository=convs,  # type: ignore[arg-type]
            membership_repository=members,  # type: ignore[arg-type]
            message_repository=msgs,  # type: ignore[arg-type]
            event_store=events,  # type: ignore[arg-type]
            media_repository=media,  # type: ignore[arg-type]
            outbox_store=outbox,  # type: ignore[arg-type]
            uow=uow,
        )


async def test_edit_message_rejects_tombstones_forwards_and_polls() -> None:
    org_id, sender_id = uuid4(), uuid4()
    group = Conversation(
        organization_id=org_id,
        type=ConversationType.GROUP,
        title="Guards",
        created_by=sender_id,
        last_event_seq=10,
    )
    members = _FakeMemberRepo(
        [
            ConversationMembership(
                conversation_id=group.id,
                organization_id=org_id,
                principal_id=sender_id,
                role=MemberRole.OWNER,
                joined_at=datetime.now(UTC),
            )
        ]
    )
    convs = _FakeConvRepo([group], members)

    tombstone = create_message(
        conversation_id=group.id,
        organization_id=org_id,
        sender_id=sender_id,
        client_message_id=uuid4(),
        created_seq=1,
        content={"blocks": [{"type": "text", "text": "gone"}]},
    )
    tombstone.soft_delete(event_seq=2)

    forwarded = create_message(
        conversation_id=group.id,
        organization_id=org_id,
        sender_id=sender_id,
        client_message_id=uuid4(),
        created_seq=3,
        content={
            "blocks": [{"type": "text", "text": "fwd"}],
            "forwardedFrom": {
                "conversationId": str(uuid4()),
                "messageId": str(uuid4()),
                "authorId": str(uuid4()),
                "text": "fwd",
            },
        },
    )

    poll_msg = create_message(
        conversation_id=group.id,
        organization_id=org_id,
        sender_id=sender_id,
        client_message_id=uuid4(),
        created_seq=4,
        content={
            "blocks": [{"type": "text", "text": "poll?"}],
            "poll": {"id": str(uuid4()), "question": "poll?"},
        },
    )

    msgs = _FakeMessageRepo([tombstone, forwarded, poll_msg])
    deps: dict[str, Any] = {
        "conversation_id": group.id,
        "actor": _actor(sender_id, org_id),
        "conversation_repository": convs,
        "membership_repository": members,
        "message_repository": msgs,
        "event_store": _FakeEventStore(),
        "media_repository": _FakeMediaRepo(messages=msgs),
        "outbox_store": _FakeOutbox(),
        "uow": _FakeUow(),
    }

    with pytest.raises(MessageNotFoundError):
        await edit_message(EditMessageDTO(blocks=[TextBlock(text="new")]), message_id=tombstone.id, **deps)

    with pytest.raises(MessageContentInvalidError, match="Forwarded messages cannot be edited"):
        await edit_message(EditMessageDTO(blocks=[TextBlock(text="new")]), message_id=forwarded.id, **deps)

    with pytest.raises(MessageContentInvalidError, match="Published polls cannot be edited"):
        await edit_message(EditMessageDTO(blocks=[TextBlock(text="new")]), message_id=poll_msg.id, **deps)


async def test_soft_delete_increments_revision_redacts_dto_and_blocks_deleted_message_media() -> None:
    org_id, owner_id, peer_id = uuid4(), uuid4(), uuid4()
    group = Conversation(
        organization_id=org_id,
        type=ConversationType.GROUP,
        title="Media Lifecycle",
        created_by=owner_id,
    )
    now = datetime.now(UTC)
    members = _FakeMemberRepo(
        [
            ConversationMembership(
                conversation_id=group.id,
                organization_id=org_id,
                principal_id=owner_id,
                role=MemberRole.OWNER,
                joined_at=now,
            ),
            ConversationMembership(
                conversation_id=group.id,
                organization_id=org_id,
                principal_id=peer_id,
                role=MemberRole.MEMBER,
                joined_at=now,
            ),
        ]
    )
    convs = _FakeConvRepo([group], members)
    msgs = _FakeMessageRepo()
    unlinked_asset = _ready_image_asset(organization_id=org_id, owner_id=owner_id, conversation_id=group.id)
    attached_asset = _ready_image_asset(organization_id=org_id, owner_id=owner_id, conversation_id=group.id)
    media = _FakeMediaRepo([unlinked_asset, attached_asset], messages=msgs)
    events = _FakeEventStore()
    outbox = _FakeOutbox()
    uow = _FakeUow()

    # Unlinked newly-uploaded READY asset remains accessible to its owner before send.
    pre_send_dto = await get_media_asset(
        unlinked_asset.id,
        actor=_actor(owner_id, org_id),
        media_repository=media,  # type: ignore[arg-type]
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
    )
    assert pre_send_dto.id == unlinked_asset.id
    _, pre_send_obj = await require_accessible_object(
        unlinked_asset.id,
        actor=_actor(owner_id, org_id),
        media_repository=media,  # type: ignore[arg-type]
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
    )
    assert pre_send_obj.role is MediaObjectRole.ORIGINAL

    # Domain soft_delete increments revision 1 -> 2 and build_message_dto redacts content to {}.
    domain_msg = create_message(
        conversation_id=group.id,
        organization_id=org_id,
        sender_id=owner_id,
        client_message_id=uuid4(),
        created_seq=99,
        content={"blocks": [{"type": "text", "text": "secret"}]},
    )
    assert domain_msg.revision == 1
    domain_msg.soft_delete(event_seq=100)
    assert domain_msg.revision == 2
    redacted_dto = build_message_dto(domain_msg, event_seq=100)
    assert redacted_dto.revision == 2
    assert redacted_dto.content == {}
    assert redacted_dto.deleted_at is not None

    # Send message with attached_asset, then soft-delete via delete_message -> blocks media access.
    sent = await send_message(
        SendMessageDTO(
            client_message_id=uuid4(),
            blocks=[MediaBlock(asset_id=attached_asset.id, presentation=MediaPresentation.IMAGE)],
        ),
        conversation_id=group.id,
        actor=_actor(owner_id, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        message_repository=msgs,  # type: ignore[arg-type]
        event_store=events,  # type: ignore[arg-type]
        media_repository=media,  # type: ignore[arg-type]
        policy_repository=_FakePolicyRepo(),  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
        audit_repository=_FakeAuditRepo(),  # type: ignore[arg-type]
    )
    deleted = await delete_message(
        conversation_id=group.id,
        message_id=sent.id,
        actor=_actor(owner_id, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        message_repository=msgs,  # type: ignore[arg-type]
        event_store=events,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
    )
    assert deleted.revision == 2
    assert deleted.content == {}

    for viewer_id in (owner_id, peer_id):
        with pytest.raises(MediaNotFoundError):
            await get_media_asset(
                attached_asset.id,
                actor=_actor(viewer_id, org_id),
                media_repository=media,  # type: ignore[arg-type]
                conversation_repository=convs,  # type: ignore[arg-type]
                membership_repository=members,  # type: ignore[arg-type]
            )
        with pytest.raises(MediaNotFoundError):
            await require_accessible_object(
                attached_asset.id,
                actor=_actor(viewer_id, org_id),
                media_repository=media,  # type: ignore[arg-type]
                conversation_repository=convs,  # type: ignore[arg-type]
                membership_repository=members,  # type: ignore[arg-type]
            )

    # Unlinked upload is still untouched and accessible to its owner.
    still_ok = await get_media_asset(
        unlinked_asset.id,
        actor=_actor(owner_id, org_id),
        media_repository=media,  # type: ignore[arg-type]
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
    )
    assert still_ok.id == unlinked_asset.id


# ---------------------------------------------------------------------------
# 4. Forwarding with Media & Author
# ---------------------------------------------------------------------------


def test_send_message_dto_blocks_validation_and_forward_fingerprint() -> None:
    ref = ForwardedFromRefDTO(conversation_id=uuid4(), message_id=uuid4())
    other_ref = ForwardedFromRefDTO(conversation_id=uuid4(), message_id=uuid4())

    dto = SendMessageDTO(client_message_id=uuid4(), blocks=[], forwarded_from=ref)
    assert dto.blocks == []

    with pytest.raises(ValidationError):
        SendMessageDTO(client_message_id=uuid4(), blocks=[], forwarded_from=None)

    stored_forwarded_content = {
        "blocks": [
            {"type": "text", "text": "hello"},
            {"type": "media", "assetId": str(uuid4()), "presentation": "image"},
        ],
        "forwardedFrom": {
            "conversationId": str(ref.conversation_id),
            "messageId": str(ref.message_id),
            "authorId": str(uuid4()),
            "text": "hello",
        },
        "mentions": {"principalIds": [], "all": False},
    }
    assert same_send_fingerprint(stored_forwarded_content, dto) is True
    different = SendMessageDTO(client_message_id=dto.client_message_id, blocks=[], forwarded_from=other_ref)
    assert same_send_fingerprint(stored_forwarded_content, different) is False


async def test_forward_clones_media_asset_preserves_chain_author_and_legacy_fallback() -> None:
    org_id = uuid4()
    author_a, bridge_ab, bridge_bc, viewer_c = uuid4(), uuid4(), uuid4(), uuid4()
    now = datetime.now(UTC)

    conv_a = Conversation(organization_id=org_id, type=ConversationType.GROUP, title="A", created_by=author_a)
    conv_b = Conversation(
        organization_id=org_id, type=ConversationType.GROUP, title="B", created_by=bridge_ab
    )
    conv_c = Conversation(
        organization_id=org_id, type=ConversationType.GROUP, title="C", created_by=bridge_bc
    )
    members = _FakeMemberRepo(
        [
            ConversationMembership(
                conversation_id=conv_a.id,
                organization_id=org_id,
                principal_id=author_a,
                role=MemberRole.OWNER,
                joined_at=now,
            ),
            ConversationMembership(
                conversation_id=conv_a.id,
                organization_id=org_id,
                principal_id=bridge_ab,
                role=MemberRole.MEMBER,
                joined_at=now,
            ),
            ConversationMembership(
                conversation_id=conv_b.id,
                organization_id=org_id,
                principal_id=bridge_ab,
                role=MemberRole.OWNER,
                joined_at=now,
            ),
            ConversationMembership(
                conversation_id=conv_b.id,
                organization_id=org_id,
                principal_id=bridge_bc,
                role=MemberRole.MEMBER,
                joined_at=now,
            ),
            ConversationMembership(
                conversation_id=conv_c.id,
                organization_id=org_id,
                principal_id=bridge_bc,
                role=MemberRole.OWNER,
                joined_at=now,
            ),
            ConversationMembership(
                conversation_id=conv_c.id,
                organization_id=org_id,
                principal_id=viewer_c,
                role=MemberRole.MEMBER,
                joined_at=now,
            ),
        ]
    )
    convs = _FakeConvRepo([conv_a, conv_b, conv_c], members)
    msgs = _FakeMessageRepo()
    source_asset = _ready_image_asset(
        organization_id=org_id,
        owner_id=author_a,
        conversation_id=conv_a.id,
        include_staging=True,
    )
    media = _FakeMediaRepo([source_asset], messages=msgs)
    policies = _FakePolicyRepo()
    events = _FakeEventStore()
    outbox = _FakeOutbox()
    audit = _FakeAuditRepo()
    uow = _FakeUow()

    common: dict[str, Any] = {
        "conversation_repository": convs,
        "membership_repository": members,
        "message_repository": msgs,
        "event_store": events,
        "media_repository": media,
        "policy_repository": policies,
        "outbox_store": outbox,
        "uow": uow,
        "audit_repository": audit,
    }

    msg_a = await send_message(
        SendMessageDTO(
            client_message_id=uuid4(),
            blocks=[
                TextBlock(text="origin caption"),
                MediaBlock(asset_id=source_asset.id, presentation=MediaPresentation.IMAGE),
            ],
        ),
        conversation_id=conv_a.id,
        actor=_actor(author_a, org_id),
        **common,
    )

    # Forward A -> B (bridge_ab forwards to conv_b, where bridge_bc is NOT in conv_a)
    fwd_ab_client_id = uuid4()
    fwd_ab_cmd = SendMessageDTO(
        client_message_id=fwd_ab_client_id,
        blocks=[],
        forwarded_from=ForwardedFromRefDTO(conversation_id=conv_a.id, message_id=msg_a.id),
    )
    msg_b = await send_message(
        fwd_ab_cmd,
        conversation_id=conv_b.id,
        actor=_actor(bridge_ab, org_id),
        **common,
    )
    assert msg_b.content["forwardedFrom"]["authorId"] == str(author_a)
    cloned_b_id = UUID(msg_b.content["blocks"][1]["assetId"])
    assert cloned_b_id != source_asset.id

    cloned_b = await media.read(cloned_b_id)
    assert cloned_b is not None
    assert cloned_b.conversation_id == conv_b.id
    assert cloned_b.owner_id == bridge_ab
    assert cloned_b.status is MediaStatus.READY
    assert {obj.role for obj in cloned_b.objects} == {MediaObjectRole.ORIGINAL, MediaObjectRole.THUMBNAIL}
    assert all(obj.asset_id == cloned_b_id for obj in cloned_b.objects)
    assert media.links[msg_b.id] == [cloned_b_id]

    # Idempotent retry of forward with same client_message_id does not clone another asset.
    asset_count_before_retry = len(media.items)
    retry_b = await send_message(
        fwd_ab_cmd,
        conversation_id=conv_b.id,
        actor=_actor(bridge_ab, org_id),
        **common,
    )
    assert retry_b.id == msg_b.id
    assert len(media.items) == asset_count_before_retry

    with pytest.raises(IdempotencyConflictError):
        await send_message(
            SendMessageDTO(
                client_message_id=fwd_ab_client_id,
                blocks=[],
                forwarded_from=ForwardedFromRefDTO(conversation_id=conv_a.id, message_id=uuid4()),
            ),
            conversation_id=conv_b.id,
            actor=_actor(bridge_ab, org_id),
            **common,
        )

    # Member of B (bridge_bc, not in A) can read cloned_b, denied on source_asset in A.
    dto_b = await get_media_asset(
        cloned_b_id,
        actor=_actor(bridge_bc, org_id),
        media_repository=media,  # type: ignore[arg-type]
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
    )
    assert dto_b.id == cloned_b_id
    with pytest.raises(ConversationNotFoundError):
        await get_media_asset(
            source_asset.id,
            actor=_actor(bridge_bc, org_id),
            media_repository=media,  # type: ignore[arg-type]
            conversation_repository=convs,  # type: ignore[arg-type]
            membership_repository=members,  # type: ignore[arg-type]
        )

    # Chain forward B -> C keeps original author_a!
    msg_c = await send_message(
        SendMessageDTO(
            client_message_id=uuid4(),
            blocks=[],
            forwarded_from=ForwardedFromRefDTO(conversation_id=conv_b.id, message_id=msg_b.id),
        ),
        conversation_id=conv_c.id,
        actor=_actor(bridge_bc, org_id),
        **common,
    )
    assert msg_c.content["forwardedFrom"]["authorId"] == str(author_a)
    cloned_c_id = UUID(msg_c.content["blocks"][1]["assetId"])
    assert cloned_c_id not in {source_asset.id, cloned_b_id}

    # Re-forwarding a legacy pre-patch message whose forwardedFrom lacks authorId falls back to sender_id.
    legacy_msg_b = create_message(
        conversation_id=conv_b.id,
        organization_id=org_id,
        sender_id=bridge_ab,
        client_message_id=uuid4(),
        created_seq=await convs.allocate_event_seq(conv_b.id),
        content={
            "blocks": [{"type": "text", "text": "legacy forwarded text"}],
            "forwardedFrom": {
                "conversationId": str(uuid4()),
                "messageId": str(uuid4()),
                "text": "legacy forwarded text",
            },
        },
    )
    await msgs.create(legacy_msg_b)

    reforwarded_legacy = await send_message(
        SendMessageDTO(
            client_message_id=uuid4(),
            blocks=[],
            forwarded_from=ForwardedFromRefDTO(conversation_id=conv_b.id, message_id=legacy_msg_b.id),
        ),
        conversation_id=conv_c.id,
        actor=_actor(bridge_bc, org_id),
        **common,
    )
    assert reforwarded_legacy.content["forwardedFrom"]["authorId"] == str(bridge_ab)


# ---------------------------------------------------------------------------
# 5. Media Thumbnails, EXIF Orientation & Legacy 0-Byte Stubs
# ---------------------------------------------------------------------------


def test_build_ready_meta_returns_none_for_images() -> None:
    for mime in ("image/jpeg", "image/png", "image/webp", "image/gif"):
        assert build_ready_meta(content_type=mime) is None


async def test_legacy_zero_byte_thumbnail_stub_falls_back_to_primary_object() -> None:
    org_id, owner_id = uuid4(), uuid4()
    group = Conversation(
        organization_id=org_id,
        type=ConversationType.GROUP,
        title="Legacy Stubs",
        created_by=owner_id,
    )
    members = _FakeMemberRepo(
        [
            ConversationMembership(
                conversation_id=group.id,
                organization_id=org_id,
                principal_id=owner_id,
                role=MemberRole.OWNER,
                joined_at=datetime.now(UTC),
            )
        ]
    )
    convs = _FakeConvRepo([group], members)
    legacy_asset = _ready_image_asset(
        organization_id=org_id,
        owner_id=owner_id,
        conversation_id=group.id,
        thumb_size=0,
        thumb_key_suffix=".thumb.stub",
    )
    media = _FakeMediaRepo([legacy_asset])

    dto = await get_media_asset(
        legacy_asset.id,
        actor=_actor(owner_id, org_id),
        media_repository=media,  # type: ignore[arg-type]
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
    )
    assert dto.has_thumbnail is False

    _, resolved = await require_accessible_object(
        legacy_asset.id,
        actor=_actor(owner_id, org_id),
        media_repository=media,  # type: ignore[arg-type]
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        role=MediaObjectRole.THUMBNAIL,
    )
    assert resolved == legacy_asset.primary_object()
    assert resolved.role is MediaObjectRole.ORIGINAL


async def test_image_and_video_upload_processing_generates_webp_thumbnail_and_meta(tmp_path) -> None:
    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        pytest.skip("FFmpeg/ffprobe unavailable")

    img_path = tmp_path / "sample.png"
    vid_path = tmp_path / "sample.mp4"
    await asyncio.to_thread(
        subprocess.run,
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:size=120x80",
            "-frames:v",
            "1",
            str(img_path),
        ],
        check=True,
    )
    await asyncio.to_thread(
        subprocess.run,
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=green:size=96x64:duration=0.2",
            "-pix_fmt",
            "yuv420p",
            str(vid_path),
        ],
        check=True,
    )

    org_id, owner_id = uuid4(), uuid4()
    group = Conversation(
        organization_id=org_id,
        type=ConversationType.GROUP,
        title="Uploads",
        created_by=owner_id,
    )
    members = _FakeMemberRepo(
        [
            ConversationMembership(
                conversation_id=group.id,
                organization_id=org_id,
                principal_id=owner_id,
                role=MemberRole.OWNER,
                joined_at=datetime.now(UTC),
            )
        ]
    )
    convs = _FakeConvRepo([group], members)
    media = _FakeMediaRepo()

    class _WebpOnlyStorage:
        def __init__(self, expected_key: str, source_bytes: bytes) -> None:
            self.expected_key = expected_key
            self.source_bytes = source_bytes
            self.uploads: dict[str, bytes] = {}

        async def download_stream(self, key: str, **_kwargs: Any):
            assert key == self.expected_key
            yield self.source_bytes

        async def upload(self, handle: Any, key: str, content_type: str) -> None:
            data = handle.read()
            assert content_type == "image/webp"
            assert sniff_content_type(data).detected_content_type == "image/webp"
            self.uploads[key] = data

    for filename, mime, payload in (
        ("sample.png", "image/png", img_path.read_bytes()),
        ("sample.mp4", "video/mp4", vid_path.read_bytes()),
    ):
        asset_id = uuid4()
        original = MediaObject(
            id=uuid4(),
            asset_id=asset_id,
            role=MediaObjectRole.ORIGINAL,
            key=f"orig/{asset_id}",
            content_type=mime,
            size=len(payload),
        )
        asset = MediaAsset(
            id=asset_id,
            organization_id=org_id,
            owner_id=owner_id,
            conversation_id=group.id,
            filename=filename,
            content_type=mime,
            size=len(payload),
            status=MediaStatus.SCANNING,
            target_type=UploadTargetType.MESSAGE,
            objects=[original],
        )
        await media.create(asset)
        storage = _WebpOnlyStorage(original.key, payload)

        await process_uploaded_asset(asset, storage=storage, media_repository=media)  # type: ignore[arg-type]
        assert asset.status is MediaStatus.READY
        assert f"{original.key}.thumb.webp" in storage.uploads

        dto = await get_media_asset(
            asset.id,
            actor=_actor(owner_id, org_id),
            media_repository=media,  # type: ignore[arg-type]
            conversation_repository=convs,  # type: ignore[arg-type]
            membership_repository=members,  # type: ignore[arg-type]
        )
        assert dto.has_thumbnail is True
        if mime == "image/png":
            assert isinstance(dto.meta, ImageMeta)
            assert (dto.meta.width, dto.meta.height) == (120, 80)
        else:
            assert isinstance(dto.meta, VideoMeta)
            assert (dto.meta.width, dto.meta.height) == (96, 64)
            assert dto.meta.duration_ms >= 100


@pytest.mark.parametrize(
    ("probe_payload", "expected_size"),
    [
        (
            {
                "streams": [{"width": 120, "height": 80}],
                "frames": [{"tags": {"Orientation": "6"}}],
            },
            (80, 120),
        ),
        (
            {
                "streams": [{"width": 120, "height": 80}],
                "frames": [{"tags": {"Orientation": "Right-top"}}],
            },
            (80, 120),
        ),
        (
            {
                "streams": [
                    {
                        "width": 120,
                        "height": 80,
                        "tags": {"Orientation": "-90.0", "rotate": "-90.0"},
                        "side_data_list": [{"rotation": "-90.0"}],
                    }
                ],
                "frames": [],
            },
            (80, 120),
        ),
        (
            {
                "streams": [
                    {
                        "width": 120,
                        "height": 80,
                        "tags": {"Orientation": "1", "rotate": "180.0"},
                        "side_data_list": [{"rotation": "0.0"}],
                    }
                ],
                "frames": [],
            },
            (120, 80),
        ),
    ],
)
async def test_portrait_exif_and_float_rotation_swap_dimensions_cleanly(
    monkeypatch: pytest.MonkeyPatch,
    probe_payload: dict[str, Any],
    expected_size: tuple[int, int],
) -> None:
    spawn = asyncio.create_subprocess_exec
    probe_json = json.dumps(probe_payload)
    webp_stub = b"RIFF\x10\x00\x00\x00WEBPVP8 "

    async def fake_cli(program: str, *_args: str, **kwargs: Any):
        if program == "fake-ffprobe":
            script = f"import sys; sys.stdout.write({probe_json!r})"
        elif program == "fake-ffmpeg":
            script = f"import sys; sys.stdout.buffer.write({webp_stub!r})"
        else:
            pytest.fail(f"Unexpected program: {program}")
        return await spawn(sys.executable, "-c", script, **kwargs)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_cli)

    jpeg_header = b"\xff\xd8\xff\xe0" + b"\x00" * 32
    asset_id = uuid4()
    org_id, owner_id, conv_id = uuid4(), uuid4(), uuid4()
    original = MediaObject(
        id=uuid4(),
        asset_id=asset_id,
        role=MediaObjectRole.ORIGINAL,
        key=f"orig/{asset_id}.jpg",
        content_type="image/jpeg",
        size=len(jpeg_header),
    )
    asset = MediaAsset(
        id=asset_id,
        organization_id=org_id,
        owner_id=owner_id,
        conversation_id=conv_id,
        filename="portrait.jpg",
        content_type="image/jpeg",
        size=len(jpeg_header),
        status=MediaStatus.SCANNING,
        target_type=UploadTargetType.MESSAGE,
        objects=[original],
    )
    media = _FakeMediaRepo([asset])

    class _Storage:
        async def download_stream(self, _key: str, **_kwargs: Any):
            yield jpeg_header

        async def upload(self, handle: Any, key: str, content_type: str) -> None:
            assert key == f"{original.key}.thumb.webp"
            assert content_type == "image/webp"
            assert sniff_content_type(handle.read()).detected_content_type == "image/webp"

    config = MediaConfig(ffprobe_path="fake-ffprobe", ffmpeg_path="fake-ffmpeg")
    await process_uploaded_asset(asset, storage=_Storage(), media_repository=media, config=config)  # type: ignore[arg-type]

    assert asset.status is MediaStatus.READY
    assert asset.meta == {"type": "image", "width": expected_size[0], "height": expected_size[1]}
    thumb = asset.object_for(MediaObjectRole.THUMBNAIL)
    assert thumb is not None and thumb.size == len(webp_stub)
