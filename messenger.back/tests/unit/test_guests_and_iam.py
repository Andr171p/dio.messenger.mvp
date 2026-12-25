from contextlib import asynccontextmanager
from datetime import UTC, datetime
from http import HTTPStatus
from uuid import uuid4

import pytest
from pydantic import AnyHttpUrl

from src.application.auth.dtos import PrincipalKind, principal_kind_from_roles
from src.application.policies.helpers import is_guest_membership
from src.domain.memberships import ConversationMembership, MemberRole
from src.infra.services.iam.client import SrvIamClient
from src.infra.services.iam.config import SrvIamConfig


def test_principal_kind_customer_roles() -> None:
    assert principal_kind_from_roles({"customer"}) is PrincipalKind.CUSTOMER
    assert principal_kind_from_roles({"customer_admin"}) is PrincipalKind.CUSTOMER
    assert principal_kind_from_roles({"customer", "customer_admin"}) is PrincipalKind.CUSTOMER


def test_principal_kind_staff_roles() -> None:
    assert principal_kind_from_roles({"support_agent"}) is PrincipalKind.STAFF
    assert principal_kind_from_roles({"admin"}) is PrincipalKind.STAFF
    assert principal_kind_from_roles({"customer", "support_agent"}) is PrincipalKind.STAFF
    assert principal_kind_from_roles(set()) is PrincipalKind.STAFF


def test_is_guest_membership() -> None:
    guest = ConversationMembership(
        conversation_id=uuid4(),
        organization_id=uuid4(),
        principal_id=uuid4(),
        role=MemberRole.GUEST,
        joined_at=datetime.now(UTC),
    )
    member = ConversationMembership(
        conversation_id=uuid4(),
        organization_id=uuid4(),
        principal_id=uuid4(),
        role=MemberRole.MEMBER,
        joined_at=datetime.now(UTC),
    )
    assert is_guest_membership(guest) is True
    assert is_guest_membership(member) is False
    assert is_guest_membership(None) is False


class _FakeResponse:
    def __init__(self, payload: object, status: int = HTTPStatus.OK) -> None:
        self._payload = payload
        self.status = status

    def raise_for_status(self) -> None:
        if self.status >= 400:
            raise AssertionError(f"Unexpected HTTP status {self.status}")

    async def json(self) -> object:
        return self._payload

    async def __aenter__(self) -> _FakeResponse:
        return self

    async def __aexit__(self, *_args: object) -> None:
        return None


class _FakeSession:
    def __init__(self, pages: dict[int, object]) -> None:
        self._pages = pages
        self.calls: list[dict[str, object]] = []
        self.closed = False

    def get(self, path: str, *, headers: dict[str, str], params: dict[str, object]) -> _FakeResponse:
        self.calls.append({"path": path, "headers": headers, "params": dict(params)})
        page = int(params["page"])  # type: ignore[arg-type]
        return _FakeResponse(self._pages.get(page, {"items": []}))


def _make_client(fake_session: _FakeSession) -> SrvIamClient:
    client = SrvIamClient(SrvIamConfig(base_url=AnyHttpUrl("http://iam.example.invalid")))

    @asynccontextmanager
    async def _get_session():
        yield fake_session

    client._get_session = _get_session  # type: ignore[method-assign]
    return client


def _user_item(index: int, *, full_name: str | None = None, is_active: bool = True) -> dict[str, object]:
    return {
        "id": str(uuid4()),
        "email": f"user{index}@example.org",
        "full_name": full_name or f"Сотрудник {index}",
        "username": f"user{index}",
        "roles": ["support_agent"],
        "is_active": is_active,
    }


@pytest.mark.asyncio
async def test_search_users_scans_multiple_pages_when_upstream_ignores_query() -> None:
    match_page_1 = _user_item(10, full_name="Иван Петров")
    match_page_2 = _user_item(150, full_name="Ольга Петрова")
    match_page_3 = _user_item(250, full_name="Сергей Петров")
    pages = {
        1: {"items": [match_page_1 if i == 10 else _user_item(i) for i in range(100)], "total": 300},
        2: {"items": [match_page_2 if i == 50 else _user_item(100 + i) for i in range(100)], "total": 300},
        3: {"items": [match_page_3 if i == 50 else _user_item(200 + i) for i in range(100)], "total": 300},
    }
    session = _FakeSession(pages)
    client = _make_client(session)

    found = await client.search_users("tok", query="петров", page=1, size=30)

    assert len(session.calls) == 3
    assert [str(u.id) for u in found] == [
        match_page_1["id"],
        match_page_2["id"],
        match_page_3["id"],
    ]


@pytest.mark.asyncio
async def test_search_users_stops_after_one_request_when_upstream_filters() -> None:
    match = _user_item(42, full_name="Ольга Петрова")
    session = _FakeSession({1: {"items": [match], "total": 1}})
    client = _make_client(session)

    found = await client.search_users("tok", query="петрова", page=1, size=30)

    assert len(session.calls) == 1
    assert session.calls[0]["params"] == {"page": 1, "size": 100, "q": "петрова", "search": "петрова"}
    assert [str(u.id) for u in found] == [match["id"]]


@pytest.mark.asyncio
async def test_search_users_breaks_when_upstream_repeats_same_ids() -> None:
    repeated = [_user_item(i) for i in range(100)]
    session = _FakeSession({1: {"items": repeated}, 2: {"items": repeated}})
    client = _make_client(session)

    found = await client.search_users("tok", query="неизвестный", page=1, size=30)

    assert found == []
    assert len(session.calls) == 2


@pytest.mark.asyncio
async def test_search_users_skips_inactive_without_truncating_page() -> None:
    page_1 = [_user_item(i, is_active=(i < 10)) for i in range(100)]
    page_2 = [_user_item(100 + i, is_active=True) for i in range(100)]
    session = _FakeSession({1: {"items": page_1, "total": 200}, 2: {"items": page_2, "total": 200}})
    client = _make_client(session)

    found = await client.search_users("tok", page=1, size=30)

    assert len(found) == 30
    assert len(session.calls) == 2
    assert {u.email for u in found} == {f"user{i}@example.org" for i in range(10)} | {
        f"user{100 + i}@example.org" for i in range(20)
    }
