from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI

from src.api.dependencies.auth import get_current_user
from src.api.dependencies.db import get_db
from src.api.dependencies.notifications import settings
from src.api.exception_handlers import register_exception_handlers
from src.api.routers.user.notifications import router
from src.infra.notifications.config import PushConfig, generate_keys

from .test_notifications import actor

pytestmark = pytest.mark.integration


async def test_subscription_contract(db_session) -> None:
    app = FastAPI()
    app.include_router(router)
    register_exception_handlers(app)
    user = actor()
    public, _ = generate_keys()
    app.dependency_overrides[get_current_user] = lambda: user
    app.dependency_overrides[get_db] = lambda: db_session
    app.dependency_overrides[settings] = lambda: PushConfig(public_key=public)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test/v1/notifications/"
    ) as client:
        response = await client.get("config")
        assert response.json() == {"publicKey": public, "allowPreview": False}
        body = {
            "deviceId": str(uuid4()),
            "endpoint": f"https://web.push.apple.com/{uuid4()}",
            "keys": {"auth": "A" * 22, "p256dh": generate_keys()[0]},
        }
        assert (await client.post("subscriptions", json={**body, "userId": str(uuid4())})).status_code == 422
        assert (
            await client.post("subscriptions", json={**body, "endpoint": "https://localhost/a"})
        ).status_code == 400
        created = await client.post("subscriptions", json=body)
        assert created.status_code == 200 and set(created.json()) == {"id"}
        assert (await client.delete("subscriptions/" + created.json()["id"])).status_code == 204
        assert (
            await client.patch(
                "preferences", json={"quietHours": {"start": "23:00", "end": "08:00", "timezone": "UTC"}}
            )
        ).status_code == 200
        assert (await client.get("preferences")).json()["quietHours"]["start"] == "23:00:00"
