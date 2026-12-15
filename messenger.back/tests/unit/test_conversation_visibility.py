from __future__ import annotations

from datetime import UTC, datetime
from uuid import UUID, uuid4

import pytest
from ddf.application.realtime import Subscription
from ddf.application.realtime.exceptions import SubscriptionDeniedError

from src.application.auth import Auth, AuthType, AuthUser
from src.application.auth.exceptions import PermissionDeniedError
from src.application.conversations import commands as conv_commands
from src.application.conversations.dtos import AddMemberDTO, CreateDirectConversationDTO
from src.application.conversations.exceptions import ConversationNotFoundError
from src.application.conversations.visibility import (
    ensure_can_send,
    hide_direct_conversation,
    list_blocked,
    unblock_conversation,
)
from src.application.messaging.queries import get_events
from src.domain.conversations import Conversation, ConversationType
from src.domain.events import ConversationEvent
from src.domain.itsm import ContextLink
from src.domain.memberships import ConversationMembership, MemberRole


def _actor(user_id: UUID, organization_id: UUID) -> AuthUser:
    return AuthUser(
        id=user_id,
        type=AuthType.USER,
        user=Auth.User(id=user_id, email=f"{user_id}@example.org", organization_id=organization_id),
    )


class _FakeUow:
    def __init__(self) -> None:
        self.commits = 0

    async def commit(self) -> None:
        self.commits += 1

    async def rollback(self) -> None:
        pass


class _FakeOutbox:
    def __init__(self) -> None:
        self.saved: list[object] = []

    async def save_all(self, messages) -> None:
        self.saved.extend(messages)


class _FakeConvRepo:
    def __init__(self, conversations: list[Conversation], memberships: _FakeMemberRepo) -> None:
        self._items = {c.id: c for c in conversations}
        self._memberships = memberships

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
            if conv.organization_id == organization_id and conv.type is ConversationType.DIRECT:
                active = {m.principal_id for m in self._memberships.all_active(conv.id)}
                if pair.issubset(active):
                    return conv
        return None

    async def list_blocked(self, *, organization_id: UUID, principal_id: UUID) -> list[Conversation]:
        result = []
        for conv in self._items.values():
            if conv.organization_id != organization_id or conv.deleted_at is not None:
                continue
            member = self._memberships.find_sync(conv.id, principal_id)
            if member is not None and member.blocked_at is not None and member.deleted_at is None:
                result.append(conv)
        return result


class _FakeMemberRepo:
    def __init__(self, members: list[ConversationMembership]) -> None:
        self._members = list(members)

    def all_active(self, conversation_id: UUID) -> list[ConversationMembership]:
        return [
            m
            for m in self._members
            if m.conversation_id == conversation_id and m.left_at is None and m.deleted_at is None
        ]

    def find_sync(self, conversation_id: UUID, principal_id: UUID) -> ConversationMembership | None:
        return next(
            (
                m
                for m in self._members
                if m.conversation_id == conversation_id and m.principal_id == principal_id
            ),
            None,
        )

    async def list_active(self, conversation_id: UUID) -> list[ConversationMembership]:
        return self.all_active(conversation_id)

    async def get_active(self, *, conversation_id: UUID, principal_id: UUID) -> ConversationMembership | None:
        return next(
            (m for m in self.all_active(conversation_id) if m.principal_id == principal_id),
            None,
        )

    async def find_member(self, conversation_id: UUID, principal_id: UUID) -> ConversationMembership | None:
        return self.find_sync(conversation_id, principal_id)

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


class _FakeScheduledRepo:
    def __init__(self, has_pending: bool = False) -> None:
        self.has_pending = has_pending
        self.calls: list[tuple[UUID, UUID]] = []

    async def cancel_for_member(self, *, conversation_id: UUID, sender_id: UUID) -> bool:
        self.calls.append((conversation_id, sender_id))
        return self.has_pending


class _FakeEventStore:
    def __init__(self, events: list[ConversationEvent] | None = None) -> None:
        self.events: list[ConversationEvent] = list(events or [])

    async def append(self, event: ConversationEvent) -> None:
        self.events.append(event)

    async def min_seq(self, conversation_id: UUID) -> int | None:  # noqa: ARG002
        return 1

    async def get_after(
        self,
        *,
        conversation_id: UUID,
        after_seq: int,
        history_from_seq: int,  # noqa: ARG002
        limit: int,
        min_retained_seq: int | None = None,  # noqa: ARG002
    ) -> list[ConversationEvent]:
        return [e for e in self.events if e.conversation_id == conversation_id and e.seq > after_seq][:limit]


class _FakeAuditRepo:
    def __init__(self) -> None:
        self.events: list[object] = []

    async def append(self, event) -> object:
        self.events.append(event)
        return event


class _FakeContextLinkRepo:
    def __init__(self, link: ContextLink | None = None) -> None:
        self.link = link
        self.deleted: list[ContextLink] = []

    async def get_by_conversation(self, conversation_id: UUID) -> ContextLink | None:
        if self.link is not None and self.link.conversation_id == conversation_id:
            return self.link
        return None

    async def delete(self, link: ContextLink) -> None:
        self.deleted.append(link)
        self.link = None


def _seed_direct(
    org_id: UUID, user_a: UUID, user_b: UUID, *, last_event_seq: int = 12
) -> tuple[Conversation, ConversationMembership, ConversationMembership]:
    conv = Conversation(
        organization_id=org_id,
        type=ConversationType.DIRECT,
        created_by=user_a,
        last_event_seq=last_event_seq,
    )
    now = datetime.now(UTC)
    member_a = ConversationMembership(
        conversation_id=conv.id,
        organization_id=org_id,
        principal_id=user_a,
        role=MemberRole.MEMBER,
        joined_at=now,
    )
    member_b = ConversationMembership(
        conversation_id=conv.id,
        organization_id=org_id,
        principal_id=user_b,
        role=MemberRole.MEMBER,
        joined_at=now,
    )
    return conv, member_a, member_b


async def test_hide_direct_without_block_sets_cutover_and_notifies_only_actor() -> None:
    org_id, user_a, user_b = uuid4(), uuid4(), uuid4()
    conv, member_a, member_b = _seed_direct(org_id, user_a, user_b, last_event_seq=12)
    members = _FakeMemberRepo([member_a, member_b])
    convs = _FakeConvRepo([conv], members)
    scheduled = _FakeScheduledRepo(has_pending=True)
    outbox = _FakeOutbox()
    uow = _FakeUow()

    await hide_direct_conversation(
        conv.id,
        actor=_actor(user_a, org_id),
        block=False,
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        scheduled_repository=scheduled,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
    )

    assert member_a.hidden_at is not None
    assert member_a.updated_at == member_a.hidden_at
    assert member_a.blocked_at is None
    assert member_a.history_from_seq == 13
    assert scheduled.calls == [(conv.id, user_a)]
    assert uow.commits == 1
    visibility_targets = [
        ev.payload["principal_id"]
        for ev in outbox.saved
        if getattr(ev, "type", "") == "conversation.visibility_changed"
    ]
    assert visibility_targets == [str(user_a)]
    assert any(getattr(ev, "type", "") == "scheduled_message.changed" for ev in outbox.saved)


async def test_hide_direct_with_block_notifies_both_and_blocks_reopen() -> None:
    org_id, user_a, user_b = uuid4(), uuid4(), uuid4()
    conv, member_a, member_b = _seed_direct(org_id, user_a, user_b, last_event_seq=5)
    members = _FakeMemberRepo([member_a, member_b])
    convs = _FakeConvRepo([conv], members)
    scheduled = _FakeScheduledRepo(has_pending=False)
    outbox = _FakeOutbox()
    uow = _FakeUow()

    await hide_direct_conversation(
        conv.id,
        actor=_actor(user_a, org_id),
        block=True,
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        scheduled_repository=scheduled,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
    )

    assert member_a.blocked_at is not None
    assert member_b.blocked_at is None
    visibility_targets = [
        ev.payload["principal_id"]
        for ev in outbox.saved
        if getattr(ev, "type", "") == "conversation.visibility_changed"
    ]
    assert set(visibility_targets) == {str(user_a), str(user_b)}

    blocked = await list_blocked(
        actor=_actor(user_a, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
    )
    assert len(blocked) == 1
    assert blocked[0].conversation_id == conv.id
    assert blocked[0].peer_id == user_b

    with pytest.raises(PermissionDeniedError):
        await ensure_can_send(conv, members, restore_with=outbox)  # type: ignore[arg-type]

    with pytest.raises(PermissionDeniedError):
        await conv_commands.create_direct_conversation(
            CreateDirectConversationDTO(peer_id=user_a),
            actor=_actor(user_b, org_id),
            conversation_repository=convs,  # type: ignore[arg-type]
            membership_repository=members,  # type: ignore[arg-type]
            outbox_store=outbox,  # type: ignore[arg-type]
            uow=uow,
        )

    with pytest.raises(PermissionDeniedError):
        await conv_commands.create_direct_conversation(
            CreateDirectConversationDTO(peer_id=user_b),
            actor=_actor(user_a, org_id),
            conversation_repository=convs,  # type: ignore[arg-type]
            membership_repository=members,  # type: ignore[arg-type]
            outbox_store=outbox,  # type: ignore[arg-type]
            uow=uow,
        )


async def test_hide_rejects_group_and_non_member() -> None:
    org_id, user_a, outsider = uuid4(), uuid4(), uuid4()
    group = Conversation(organization_id=org_id, type=ConversationType.GROUP, title="G", created_by=user_a)
    direct, member_a, _ = _seed_direct(org_id, user_a, uuid4())
    members = _FakeMemberRepo([member_a])
    convs = _FakeConvRepo([group, direct], members)
    deps = {
        "conversation_repository": convs,
        "membership_repository": members,
        "scheduled_repository": _FakeScheduledRepo(),
        "outbox_store": _FakeOutbox(),
        "uow": _FakeUow(),
    }

    with pytest.raises(ConversationNotFoundError):
        await hide_direct_conversation(group.id, actor=_actor(user_a, org_id), block=False, **deps)  # type: ignore[arg-type]

    with pytest.raises(ConversationNotFoundError):
        await hide_direct_conversation(direct.id, actor=_actor(outsider, org_id), block=False, **deps)  # type: ignore[arg-type]


async def test_unblock_preserves_hidden_cutover_and_allows_reopen() -> None:
    org_id, user_a, user_b = uuid4(), uuid4(), uuid4()
    conv, member_a, member_b = _seed_direct(org_id, user_a, user_b, last_event_seq=8)
    member_a.hidden_at = member_a.blocked_at = datetime.now(UTC)
    member_a.history_from_seq = 9
    members = _FakeMemberRepo([member_a, member_b])
    convs = _FakeConvRepo([conv], members)
    outbox = _FakeOutbox()
    uow = _FakeUow()

    await unblock_conversation(
        conv.id,
        actor=_actor(user_a, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
    )

    assert member_a.blocked_at is None
    assert member_a.hidden_at is not None
    assert member_a.history_from_seq == 9
    assert uow.commits == 1
    visibility_targets = [
        ev.payload["principal_id"]
        for ev in outbox.saved
        if getattr(ev, "type", "") == "conversation.visibility_changed"
    ]
    assert set(visibility_targets) == {str(user_a), str(user_b)}

    # Reopening via create_direct_conversation restores hidden_at=None for the caller.
    dto = await conv_commands.create_direct_conversation(
        CreateDirectConversationDTO(peer_id=user_b),
        actor=_actor(user_a, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
    )
    assert dto.id == conv.id
    assert member_a.hidden_at is None
    assert member_a.history_from_seq == 9

    with pytest.raises(ConversationNotFoundError):
        await unblock_conversation(
            conv.id,
            actor=_actor(user_a, org_id),
            conversation_repository=convs,  # type: ignore[arg-type]
            membership_repository=members,  # type: ignore[arg-type]
            outbox_store=outbox,  # type: ignore[arg-type]
            uow=uow,
        )


async def test_ensure_can_send_restores_hidden_only_with_outbox() -> None:
    org_id, user_a, user_b = uuid4(), uuid4(), uuid4()
    conv, member_a, member_b = _seed_direct(org_id, user_a, user_b)
    member_b.hidden_at = datetime.now(UTC)
    members = _FakeMemberRepo([member_a, member_b])
    outbox = _FakeOutbox()

    await ensure_can_send(conv, members, restore_with=None)  # type: ignore[arg-type]
    assert member_b.hidden_at is not None
    assert outbox.saved == []

    await ensure_can_send(conv, members, restore_with=outbox)  # type: ignore[arg-type]
    assert member_b.hidden_at is None
    assert len(outbox.saved) == 1
    assert outbox.saved[0].payload["principal_id"] == str(user_b)


async def test_group_leave_block_and_reinvite_after_unblock() -> None:
    org_id, owner_id, member_id = uuid4(), uuid4(), uuid4()
    group = Conversation(
        organization_id=org_id,
        type=ConversationType.GROUP,
        title="Team",
        created_by=owner_id,
        last_event_seq=10,
    )
    now = datetime.now(UTC)
    owner = ConversationMembership(
        conversation_id=group.id,
        organization_id=org_id,
        principal_id=owner_id,
        role=MemberRole.OWNER,
        joined_at=now,
    )
    member = ConversationMembership(
        conversation_id=group.id,
        organization_id=org_id,
        principal_id=member_id,
        role=MemberRole.MEMBER,
        joined_at=now,
    )
    members = _FakeMemberRepo([owner, member])
    convs = _FakeConvRepo([group], members)
    events = _FakeEventStore()
    outbox = _FakeOutbox()
    uow = _FakeUow()

    await conv_commands.remove_member(
        conversation_id=group.id,
        principal_id=member_id,
        actor=_actor(member_id, org_id),
        block=True,
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        context_link_repository=_FakeContextLinkRepo(),  # type: ignore[arg-type]
        scheduled_repository=_FakeScheduledRepo(True),  # type: ignore[arg-type]
        event_store=events,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
    )

    assert member.left_at is not None
    assert member.blocked_at == member.left_at

    with pytest.raises(PermissionDeniedError, match="blocked invitations"):
        await conv_commands.add_member(
            AddMemberDTO(principal_id=member_id),
            conversation_id=group.id,
            actor=_actor(owner_id, org_id),
            conversation_repository=convs,  # type: ignore[arg-type]
            membership_repository=members,  # type: ignore[arg-type]
            event_store=events,  # type: ignore[arg-type]
            outbox_store=outbox,  # type: ignore[arg-type]
            uow=uow,
        )

    await unblock_conversation(
        group.id,
        actor=_actor(member_id, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
    )
    assert member.blocked_at is None
    assert member.left_at is not None

    rejoined = await conv_commands.add_member(
        AddMemberDTO(principal_id=member_id),
        conversation_id=group.id,
        actor=_actor(owner_id, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        event_store=events,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
    )
    assert rejoined.principal_id == member_id
    assert member.left_at is None
    assert member.history_from_seq == 12


async def test_owner_leave_transfers_or_closes_group_and_unlinks_context() -> None:
    org_id, owner_id, peer_id, guest_id = uuid4(), uuid4(), uuid4(), uuid4()
    group = Conversation(
        organization_id=org_id,
        type=ConversationType.GROUP,
        title="Ops",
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
    peer = ConversationMembership(
        conversation_id=group.id,
        organization_id=org_id,
        principal_id=peer_id,
        role=MemberRole.MEMBER,
        joined_at=now,
    )
    guest = ConversationMembership(
        conversation_id=group.id,
        organization_id=org_id,
        principal_id=guest_id,
        role=MemberRole.GUEST,
        joined_at=now,
    )
    members = _FakeMemberRepo([owner, peer, guest])
    convs = _FakeConvRepo([group], members)
    events = _FakeEventStore()
    outbox = _FakeOutbox()
    audit = _FakeAuditRepo()
    link = ContextLink(
        organization_id=org_id,
        conversation_id=group.id,
        provider="diodesk",
        resource_type="ticket",
        resource_id=str(uuid4()),
        created_by=owner_id,
    )
    links = _FakeContextLinkRepo(link)
    uow = _FakeUow()

    # Cannot kick with block/successor_id
    with pytest.raises(PermissionDeniedError):
        await conv_commands.remove_member(
            conversation_id=group.id,
            principal_id=peer_id,
            actor=_actor(owner_id, org_id),
            block=True,
            conversation_repository=convs,  # type: ignore[arg-type]
            membership_repository=members,  # type: ignore[arg-type]
            context_link_repository=links,  # type: ignore[arg-type]
            scheduled_repository=_FakeScheduledRepo(),  # type: ignore[arg-type]
            event_store=events,  # type: ignore[arg-type]
            outbox_store=outbox,  # type: ignore[arg-type]
            uow=uow,
        )

    # Owner cannot leave without successor when others exist
    with pytest.raises(PermissionDeniedError, match="Transfer ownership"):
        await conv_commands.remove_member(
            conversation_id=group.id,
            principal_id=owner_id,
            actor=_actor(owner_id, org_id),
            conversation_repository=convs,  # type: ignore[arg-type]
            membership_repository=members,  # type: ignore[arg-type]
            context_link_repository=links,  # type: ignore[arg-type]
            scheduled_repository=_FakeScheduledRepo(),  # type: ignore[arg-type]
            event_store=events,  # type: ignore[arg-type]
            outbox_store=outbox,  # type: ignore[arg-type]
            uow=uow,
        )

    # Cannot transfer ownership to guest
    with pytest.raises(PermissionDeniedError):
        await conv_commands.remove_member(
            conversation_id=group.id,
            principal_id=owner_id,
            actor=_actor(owner_id, org_id),
            successor_id=guest_id,
            conversation_repository=convs,  # type: ignore[arg-type]
            membership_repository=members,  # type: ignore[arg-type]
            context_link_repository=links,  # type: ignore[arg-type]
            scheduled_repository=_FakeScheduledRepo(),  # type: ignore[arg-type]
            event_store=events,  # type: ignore[arg-type]
            outbox_store=outbox,  # type: ignore[arg-type]
            uow=uow,
        )

    # Owner transfers to peer and leaves
    await conv_commands.remove_member(
        conversation_id=group.id,
        principal_id=owner_id,
        actor=_actor(owner_id, org_id),
        successor_id=peer_id,
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        context_link_repository=links,  # type: ignore[arg-type]
        scheduled_repository=_FakeScheduledRepo(),  # type: ignore[arg-type]
        event_store=events,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
        audit_repository=audit,  # type: ignore[arg-type]
    )
    assert peer.role is MemberRole.OWNER
    assert owner.left_at is not None
    assert group.deleted_at is None
    assert [e.type for e in events.events] == ["conversation.updated", "member.removed"]

    # Remove guest, then last owner leaves -> closes group & unlinks context link without setting blocked_at
    await conv_commands.remove_member(
        conversation_id=group.id,
        principal_id=guest_id,
        actor=_actor(peer_id, org_id),
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        context_link_repository=links,  # type: ignore[arg-type]
        scheduled_repository=_FakeScheduledRepo(),  # type: ignore[arg-type]
        event_store=events,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
    )
    await conv_commands.remove_member(
        conversation_id=group.id,
        principal_id=peer_id,
        actor=_actor(peer_id, org_id),
        block=True,
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        context_link_repository=links,  # type: ignore[arg-type]
        scheduled_repository=_FakeScheduledRepo(),  # type: ignore[arg-type]
        event_store=events,  # type: ignore[arg-type]
        outbox_store=outbox,  # type: ignore[arg-type]
        uow=uow,
        audit_repository=audit,  # type: ignore[arg-type]
    )
    assert group.deleted_at is not None
    assert peer.blocked_at is None
    assert len(links.deleted) == 1
    assert any(getattr(ev, "action", "") == "context_link.deleted" for ev in audit.events)


async def test_get_events_redacts_edits_of_pre_cutover_messages() -> None:
    org_id, user_id = uuid4(), uuid4()
    conv, member, _ = _seed_direct(org_id, user_id, uuid4(), last_event_seq=20)
    member.history_from_seq = 10
    members = _FakeMemberRepo([member])
    convs = _FakeConvRepo([conv], members)
    store = _FakeEventStore(
        [
            ConversationEvent(
                conversation_id=conv.id,
                organization_id=org_id,
                seq=11,
                type="message.edited",
                payload={"messageId": str(uuid4()), "createdSeq": 5, "content": {"blocks": []}},
            ),
            ConversationEvent(
                conversation_id=conv.id,
                organization_id=org_id,
                seq=12,
                type="message.created",
                payload={"messageId": str(uuid4()), "createdSeq": 12, "content": {"blocks": []}},
            ),
        ]
    )

    result = await get_events(
        conv.id,
        actor=_actor(user_id, org_id),
        after_seq=10,
        conversation_repository=convs,  # type: ignore[arg-type]
        membership_repository=members,  # type: ignore[arg-type]
        event_store=store,  # type: ignore[arg-type]
    )

    assert [e.seq for e in result] == [11, 12]
    assert result[0].payload == {}
    assert result[1].payload["createdSeq"] == 12


async def test_ws_rejects_hidden_and_blocked_memberships(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SRV_IAM_BASE_URL", "http://localhost:8000")
    monkeypatch.setenv("SRV_DIODESK_BASE_URL", "http://localhost:8001")
    monkeypatch.setenv("S3_ENDPOINT_URL", "http://localhost:9000")
    monkeypatch.setenv("S3_ACCESS_KEY", "test-access")
    monkeypatch.setenv("S3_SECRET_KEY", "test-secret")
    monkeypatch.setenv("S3_BUCKET", "test-bucket")
    from src.api.routers.websocket import connection as ws_connection
    from src.api.routers.websocket import handler as ws_handler

    org_id, user_id, conv_id = uuid4(), uuid4(), uuid4()
    hidden_member = ConversationMembership(
        conversation_id=conv_id,
        organization_id=org_id,
        principal_id=user_id,
        role=MemberRole.MEMBER,
        joined_at=datetime.now(UTC),
        hidden_at=datetime.now(UTC),
    )
    visible_member = ConversationMembership(
        conversation_id=conv_id,
        organization_id=org_id,
        principal_id=user_id,
        role=MemberRole.MEMBER,
        joined_at=datetime.now(UTC),
    )

    class _DummySession:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

    state = {"member": hidden_member, "blocked": False}

    class _Repo:
        def __init__(self, session) -> None:
            self._session = session

        async def get_active(self, *, conversation_id: UUID, principal_id: UUID):  # noqa: ARG002
            return state["member"]

        async def has_active_block(self, conversation_id: UUID) -> bool:  # noqa: ARG002
            return state["blocked"]

    monkeypatch.setattr(ws_connection, "sessionmaker", _DummySession)
    monkeypatch.setattr(ws_connection, "SqlAlchemyMembershipRepository", _Repo)
    monkeypatch.setattr(ws_handler, "sessionmaker", _DummySession)
    monkeypatch.setattr(ws_handler, "SqlAlchemyMembershipRepository", _Repo)

    resolve = ws_connection._make_room_resolver(organization_id=org_id, user_id=user_id)
    with pytest.raises(SubscriptionDeniedError):
        await resolve(Subscription(topic="conversation", key=str(conv_id)))

    assert (
        await ws_handler._is_active_member(conversation_id=conv_id, user_id=user_id, organization_id=org_id)
        is False
    )

    state["member"] = visible_member
    state["blocked"] = True
    assert (
        await ws_handler._is_active_member(conversation_id=conv_id, user_id=user_id, organization_id=org_id)
        is False
    )

    state["blocked"] = False
    assert (
        await ws_handler._is_active_member(conversation_id=conv_id, user_id=user_id, organization_id=org_id)
        is True
    )
