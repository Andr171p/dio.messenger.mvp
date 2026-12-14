from typing import Annotated

from fastapi import Depends

from src.api.dependencies.db import DBSession
from src.api.realtime_runtime import redis
from src.application.notifications.subscriptions import NotificationRepository
from src.infra.database.repositories.notifications import SqlNotificationRepository
from src.infra.notifications.activity import ActivityStore
from src.infra.notifications.config import PushConfig


def repository(session: DBSession) -> NotificationRepository:
    return SqlNotificationRepository(session)


def activity_store() -> ActivityStore:
    return ActivityStore(redis)


def settings() -> PushConfig:
    return PushConfig()


NotificationsDep = Annotated[NotificationRepository, Depends(repository)]
ActivityDep = Annotated[ActivityStore, Depends(activity_store)]
PushConfigDep = Annotated[PushConfig, Depends(settings)]
