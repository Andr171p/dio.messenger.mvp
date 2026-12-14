from datetime import UTC, datetime
from hashlib import sha256
from uuid import UUID

from sqlalchemy import update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from src.application.auth import AuthUser
from src.application.notifications.dtos import Preferences, RegisterSubscription
from src.application.notifications.subscriptions import SubscriptionConflictError
from src.infra.database.models.notifications import (
    NotificationPreferencesOrm as Settings,
)
from src.infra.database.models.notifications import (
    PushSubscriptionOrm as Device,
)


class SqlNotificationRepository:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def register(self, actor: AuthUser, dto: RegisterSubscription) -> UUID:
        now = datetime.now(UTC)
        user = actor.user
        statement = insert(Device).values(
            organization_id=user.organization_id,
            user_id=user.id,
            device_id=dto.device_id,
            endpoint_hash=sha256(dto.endpoint.encode()).hexdigest(),
            endpoint=dto.endpoint,
            auth=dto.keys.auth,
            p256dh=dto.keys.p256dh,
            created_at=now,
            last_seen_at=now,
        )
        async with self.session.begin():
            subscription_id = await self.session.scalar(
                statement.on_conflict_do_update(
                    index_elements=[Device.endpoint_hash],
                    set_={"last_seen_at": now, "device_id": dto.device_id},
                    where=(Device.organization_id == user.organization_id)
                    & (Device.user_id == user.id)
                    & (Device.auth == dto.keys.auth)
                    & (Device.p256dh == dto.keys.p256dh)
                    & Device.disabled_at.is_(None),
                ).returning(Device.id)
            )
            if subscription_id is None:
                raise SubscriptionConflictError("Create a fresh browser subscription.")
            await self.session.execute(
                update(Device)
                .where(
                    Device.organization_id == user.organization_id,
                    Device.user_id == user.id,
                    Device.device_id == dto.device_id,
                    Device.id != subscription_id,
                    Device.disabled_at.is_(None),
                )
                .values(disabled_at=now)
            )
            return subscription_id

    async def disable(self, actor: AuthUser, subscription_id: UUID) -> None:
        async with self.session.begin():
            await self.session.execute(
                update(Device)
                .where(
                    Device.organization_id == actor.user.organization_id,
                    Device.user_id == actor.user.id,
                    Device.id == subscription_id,
                    Device.disabled_at.is_(None),
                )
                .values(disabled_at=datetime.now(UTC))
            )

    async def preferences(self, actor: AuthUser, patch: Preferences | None = None) -> Preferences:
        key = (actor.user.organization_id, actor.user.id)
        if patch is None:
            row = await self.session.get(Settings, key)
            return Preferences.model_validate(row.settings) if row else Preferences()
        values = patch.model_dump(mode="json", exclude_unset=True)
        statement = insert(Settings).values(organization_id=key[0], user_id=key[1], settings=values)
        async with self.session.begin():
            result = await self.session.scalar(
                statement.on_conflict_do_update(
                    index_elements=[Settings.organization_id, Settings.user_id],
                    set_={"settings": Settings.settings.op("||")(statement.excluded.settings)},
                ).returning(Settings.settings)
            )
            return Preferences.model_validate(result)
