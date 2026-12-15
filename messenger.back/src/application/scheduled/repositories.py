from typing import Protocol

from datetime import datetime
from uuid import UUID

from src.domain.scheduled import ScheduledMessage


class ScheduledMessageRepository(Protocol):
    async def create(self, entity: ScheduledMessage, *, media_ids: list[UUID]) -> ScheduledMessage: ...

    async def read(self, scheduled_id: UUID) -> ScheduledMessage | None: ...

    async def find_by_client_id(
        self,
        *,
        conversation_id: UUID,
        sender_id: UUID,
        client_message_id: UUID,
    ) -> ScheduledMessage | None: ...

    async def list_for_author(
        self,
        *,
        organization_id: UUID,
        sender_id: UUID,
        conversation_id: UUID | None = None,
    ) -> list[ScheduledMessage]: ...

    async def update(self, entity: ScheduledMessage, *, media_ids: list[UUID] | None = None) -> None: ...

    async def cancel_for_member(self, *, conversation_id: UUID, sender_id: UUID) -> bool: ...

    async def claim_due(self, *, limit: int, now: datetime | None = None) -> list[ScheduledMessage]: ...
