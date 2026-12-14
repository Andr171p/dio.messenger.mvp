from uuid import UUID

from fastapi import APIRouter, status

from src.api.dependencies.auth import CurrentUser
from src.api.dependencies.notifications import ActivityDep, NotificationsDep, PushConfigDep
from src.application.notifications.dtos import (
    Activity,
    Preferences,
    PushConfiguration,
    RegisterSubscription,
    Subscription,
)
from src.application.notifications.subscriptions import register_subscription

router = APIRouter(prefix="/v1/notifications", tags=["notifications"])


@router.get("/config")
async def configuration(auth: CurrentUser, config: PushConfigDep) -> PushConfiguration:
    return PushConfiguration(public_key=config.public_key, allow_preview=config.allow_preview)


@router.post("/subscriptions")
async def register(
    dto: RegisterSubscription, auth: CurrentUser, repo: NotificationsDep, config: PushConfigDep
) -> Subscription:
    return await register_subscription(dto, actor=auth, repository=repo, enabled=bool(config.public_key))


@router.delete("/subscriptions/{subscription_id}", status_code=status.HTTP_204_NO_CONTENT)
async def disable(subscription_id: UUID, auth: CurrentUser, repo: NotificationsDep) -> None:
    await repo.disable(auth, subscription_id)


@router.get("/preferences")
async def preferences(auth: CurrentUser, repo: NotificationsDep) -> Preferences:
    return await repo.preferences(auth)


@router.patch("/preferences")
async def update_preferences(dto: Preferences, auth: CurrentUser, repo: NotificationsDep) -> Preferences:
    return await repo.preferences(auth, dto)


@router.put("/activity", status_code=status.HTTP_204_NO_CONTENT)
async def activity(dto: Activity, auth: CurrentUser, store: ActivityDep) -> None:
    await store.heartbeat(auth.user.organization_id, auth.user.id, dto.tab_id, dto.conversation_id)
