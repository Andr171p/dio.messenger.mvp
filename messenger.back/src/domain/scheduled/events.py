from typing import ClassVar

from dataclasses import dataclass
from uuid import UUID

from ddf.domain.events import Event


@dataclass(kw_only=True, frozen=True)
class ScheduledMessageChanged(Event):
    event_type: ClassVar[str] = "scheduled_message.changed"

    organization_id: UUID
    conversation_id: UUID
    sender_id: UUID
    action: str
