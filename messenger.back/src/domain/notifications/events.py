from typing import ClassVar

from dataclasses import dataclass
from uuid import UUID

from ddf.domain.events import Event


@dataclass(kw_only=True, frozen=True)
class GroupInvitation(Event):
    event_type: ClassVar[str] = "group.invited"
    organization_id: UUID
    conversation_id: UUID
    principal_id: UUID
