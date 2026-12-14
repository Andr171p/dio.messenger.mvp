import re
from datetime import datetime
from uuid import UUID
from zoneinfo import ZoneInfo

from pydantic import BaseModel, Field

from src.application.messaging.dtos import ContentBlock, MediaBlock, ResourceBlock, TextBlock
from src.application.notifications.dtos import Preferences, QuietHours, WireModel
from src.domain.notifications.types import ConversationMode


class Mentions(BaseModel):
    all: bool = False
    principal_ids: list[UUID] = Field(default_factory=list, alias="principalIds")


class MessageContent(BaseModel):
    blocks: list[ContentBlock] = Field(default_factory=list)
    mentions: Mentions = Field(default_factory=Mentions)
    poll: dict[str, object] | None = None

    def mentions_user(self, user_id: UUID) -> bool:
        return self.mentions.all or user_id in self.mentions.principal_ids


class PushPayload(WireModel):
    subscription_id: UUID
    conversation_id: UUID
    event_id: UUID
    message_id: UUID | None
    created_seq: int | None
    title: str
    body: str


def is_quiet(hours: QuietHours | None, now: datetime) -> bool:
    if hours is None:
        return False
    current = now.astimezone(ZoneInfo(hours.timezone)).time()
    if hours.start < hours.end:
        return hours.start <= current < hours.end
    return current >= hours.start or current < hours.end


def should_notify(
    settings: Preferences,
    *,
    now: datetime,
    conversation_id: UUID,
    direct: bool,
    invitation: bool,
    mentioned: bool,
    reply: bool,
) -> bool:
    mode = settings.conversations.get(conversation_id, ConversationMode.ALL)
    if not settings.enabled or mode == ConversationMode.MUTED or is_quiet(settings.quiet_hours, now):
        return False
    if invitation:
        return settings.invitations and mode == ConversationMode.ALL
    if mentioned:
        return settings.mentions
    if mode == ConversationMode.MENTIONS:
        return False
    if reply:
        return settings.replies
    return settings.direct_messages if direct else settings.group_messages


_MEDIA = {
    "image": "Фото",
    "video": "Видео",
    "voice": "Голосовое сообщение",
    "video_note": "Видеосообщение",
    "file": "Документ",
}
_SECRET = re.compile(r"(?i)\b(?:bearer|пароль|password|token|secret|api[_-]?key)\b|[A-Za-z0-9_-]{36,}")


def plain_text(text: str) -> str:
    text = re.sub(r"[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]", " ", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"[*_`~#]+", "", text)
    return " ".join(text.split())[:120]


def preview(content: MessageContent, *, mentioned: bool) -> str:
    text = " ".join(block.text for block in content.blocks if isinstance(block, TextBlock))
    if _SECRET.search(text) or any(isinstance(block, ResourceBlock) for block in content.blocks):
        return "Новое сообщение"
    media = [block for block in content.blocks if isinstance(block, MediaBlock)]
    parts = ["Вас упомянули"] if mentioned else []
    if content.poll:
        parts.append("Опрос")
    if len(media) == 1:
        parts.append(_MEDIA[media[0].presentation])
    elif media:
        parts.append(f"Вложений — {len(media)}")
    if text:
        parts.append(text)
    return plain_text(" · ".join(parts)) or "Новое сообщение"
