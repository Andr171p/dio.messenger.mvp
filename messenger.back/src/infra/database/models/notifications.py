from typing import Any

from datetime import datetime
from uuid import UUID, uuid4

from ddf.infra.database.sqlalchemy import Base
from sqlalchemy import DateTime, ForeignKey, Index, UniqueConstraint
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column


class PushSubscriptionOrm(Base):
    __tablename__ = "push_subscriptions"
    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    organization_id: Mapped[UUID]
    user_id: Mapped[UUID]
    device_id: Mapped[UUID]
    endpoint_hash: Mapped[str] = mapped_column(unique=True)
    endpoint: Mapped[str]
    p256dh: Mapped[str]
    auth: Mapped[str]
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_seen_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    disabled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    __table_args__ = (Index("ix_push_subscriptions_owner", "organization_id", "user_id", "device_id"),)


class NotificationPreferencesOrm(Base):
    __tablename__ = "notification_preferences"
    organization_id: Mapped[UUID] = mapped_column(primary_key=True)
    user_id: Mapped[UUID] = mapped_column(primary_key=True)
    settings: Mapped[dict[str, Any]] = mapped_column(JSONB)


class NotificationDeliveryOrm(Base):
    __tablename__ = "notification_deliveries"
    id: Mapped[UUID] = mapped_column(primary_key=True, default=uuid4)
    event_id: Mapped[UUID]
    organization_id: Mapped[UUID]
    conversation_id: Mapped[UUID]
    message_id: Mapped[UUID | None]
    recipient_id: Mapped[UUID]
    subscription_id: Mapped[UUID] = mapped_column(ForeignKey("push_subscriptions.id", ondelete="CASCADE"))
    status: Mapped[str]
    attempts: Mapped[int] = mapped_column(default=0)
    occurred_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    scheduled_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_error_code: Mapped[str | None]
    __table_args__ = (
        UniqueConstraint("event_id", "subscription_id", name="uq_notification_deliveries_event_subscription"),
        Index("ix_notification_deliveries_due", "status", "scheduled_at"),
        Index("ix_notification_deliveries_expiry", "expires_at"),
    )
