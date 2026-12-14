from typing import Any

from datetime import datetime
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from src.application.messaging.dtos import SendMessageDTO


class CreateScheduledMessageDTO(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, frozen=True)

    send_at: AwareDatetime
    message: SendMessageDTO


class UpdateScheduledMessageDTO(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, frozen=True)

    revision: int = Field(ge=1)
    send_at: AwareDatetime
    message: SendMessageDTO


class ScheduledMessageDTO(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, frozen=True)

    id: UUID
    conversation_id: UUID
    sender_id: UUID
    send_at: datetime
    status: str
    revision: int
    error_code: str | None = None
    message_id: UUID | None = None
    client_message_id: UUID
    payload: dict[str, Any] = Field(default_factory=dict)
