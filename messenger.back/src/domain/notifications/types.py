from enum import StrEnum


class DeliveryStatus(StrEnum):
    PENDING = "pending"
    SENDING = "sending"
    RETRY = "retry"
    CANCELLED = "cancelled"
    EXPIRED = "expired"
    ACCEPTED = "accepted"
    FAILED = "failed"


class ConversationMode(StrEnum):
    ALL = "all"
    MENTIONS = "mentions"
    MUTED = "muted"
