from datetime import time
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import BaseModel, ConfigDict, Field, model_validator
from pydantic.alias_generators import to_camel

from src.domain.notifications.types import ConversationMode


class WireModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, frozen=True, extra="forbid")


class PushConfiguration(WireModel):
    public_key: str
    allow_preview: bool


class PushKeys(WireModel):
    p256dh: str = Field(pattern=r"^[A-Za-z0-9_-]{87}=?$", repr=False)
    auth: str = Field(pattern=r"^[A-Za-z0-9_-]{22}(==)?$", repr=False)


class RegisterSubscription(WireModel):
    device_id: UUID
    endpoint: str = Field(max_length=2048, repr=False)
    keys: PushKeys


class Subscription(WireModel):
    id: UUID


class QuietHours(WireModel):
    start: time
    end: time
    timezone: str = Field(max_length=80)

    @model_validator(mode="after")
    def check_interval(self) -> QuietHours:
        if self.start.tzinfo or self.end.tzinfo or self.start == self.end:
            raise ValueError("Expected distinct local times")
        try:
            ZoneInfo(self.timezone)
        except (ValueError, ZoneInfoNotFoundError) as exc:
            raise ValueError("Invalid timezone") from exc
        return self


class Preferences(WireModel):
    enabled: bool = True
    show_preview: bool = False
    direct_messages: bool = True
    group_messages: bool = True
    mentions: bool = True
    replies: bool = True
    invitations: bool = True
    quiet_hours: QuietHours | None = None
    conversations: dict[UUID, ConversationMode] = Field(default_factory=dict, max_length=2000)


class Activity(WireModel):
    tab_id: UUID
    conversation_id: UUID | None
