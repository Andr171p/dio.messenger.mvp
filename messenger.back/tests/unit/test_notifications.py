from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from src.application.notifications.delivery import PushResult
from src.application.notifications.dtos import Preferences, QuietHours
from src.application.notifications.policy import MessageContent, is_quiet, preview, should_notify
from src.application.notifications.subscriptions import allowed_endpoint
from src.domain.notifications.types import DeliveryStatus


def test_policy() -> None:
    now = datetime(2026, 12, 10, 20, 0, tzinfo=UTC)
    hours = QuietHours.model_validate({"start": "22:00", "end": "07:00", "timezone": "Asia/Yekaterinburg"})
    assert is_quiet(hours, now)
    assert not is_quiet(hours, now + timedelta(hours=6))
    conversation = uuid4()
    prefs = Preferences.model_validate({"conversations": {str(conversation): "mentions"}})
    for mention in [True, False]:
        assert (
            should_notify(
                prefs,
                now=now,
                conversation_id=conversation,
                direct=False,
                invitation=False,
                mentioned=mention,
                reply=True,
            )
            == mention
        )


def test_private_preview() -> None:
    def render(text: str) -> str:
        return preview(
            MessageContent.model_validate({"blocks": [{"type": "text", "text": text}]}), mentioned=False
        )

    assert render("**Текст**\n\x01  сообщения") == "Текст сообщения"
    assert render("Bearer abc") == "Новое сообщение"
    assert len(render("🚀" * 300)) == 120


@pytest.mark.parametrize(
    "url",
    [
        "http://fcm.googleapis.com/a",
        "https://127.0.0.1/a",
        "https://fcm.googleapis.com@host/a",
        "https://web.push.apple.com.host/a",
        "https://fcm.googleapis.com:444/a",
    ],
)
def test_endpoint(url: str) -> None:
    assert not allowed_endpoint(url)


@pytest.mark.parametrize(
    ("code", "state"),
    [(201, "accepted"), (410, "failed"), (401, "failed"), (429, "retry"), (503, "retry"), (None, "retry")],
)
def test_retry(code, state: str) -> None:
    now = datetime.now(UTC)
    result = PushResult(code, retry_after=42)
    outcome, due = result.outcome(attempts=1, now=now, expires_at=now + timedelta(hours=1))
    assert outcome == state
    if outcome == DeliveryStatus.RETRY:
        assert due == now + timedelta(seconds=42)
        assert result.outcome(attempts=6, now=now, expires_at=due)[0] == DeliveryStatus.FAILED
        assert result.outcome(attempts=1, now=now, expires_at=due)[0] == DeliveryStatus.EXPIRED
