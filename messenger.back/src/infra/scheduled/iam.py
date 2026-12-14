"""Live author availability via Desk's legacy directory. Credentials stay in this worker."""

from http import HTTPStatus
from uuid import UUID

import aiohttp

from src.infra.scheduled.config import ScheduledWorkerConfig
from src.infra.services.iam.config import SrvIamConfig


class AuthorDirectory:
    def __init__(self, config: ScheduledWorkerConfig, iam: SrvIamConfig) -> None:
        self._config = config
        self._token: str | None = None
        self._client = aiohttp.ClientSession(
            base_url=str(iam.base_url),
            timeout=aiohttp.ClientTimeout(total=min(iam.timeout, 5)),
            cookie_jar=aiohttp.DummyCookieJar(),
        )

    async def close(self) -> None:
        await self._client.close()

    async def _login(self) -> str:
        async with self._client.post(
            "/api/v1/auth/login",
            data={
                "username": self._config.iam_username,
                "password": self._config.iam_password.get_secret_value(),
            },
            allow_redirects=False,
        ) as response:
            if response.status != HTTPStatus.OK:
                raise RuntimeError("Scheduled IAM authentication failed")
            token = (await response.json()).get("access_token")
            if not isinstance(token, str) or not token:
                raise RuntimeError("Invalid scheduled IAM response")
            return token

    async def is_active(self, sender_id: UUID) -> bool:
        for _ in range(2):
            self._token = self._token or await self._login()
            async with self._client.get(
                f"/api/v1/users/{sender_id}",
                headers={"Authorization": f"Bearer {self._token}"},
                allow_redirects=False,
            ) as response:
                if response.status == HTTPStatus.UNAUTHORIZED:
                    self._token = None
                    continue
                if response.status == HTTPStatus.NOT_FOUND:
                    return False
                if response.status != HTTPStatus.OK:
                    raise RuntimeError("Scheduled IAM lookup failed")
                profile = await response.json()
                if profile.get("id") != str(sender_id) or not isinstance(profile.get("is_active"), bool):
                    raise RuntimeError("Invalid scheduled IAM profile")
                return bool(profile["is_active"])
        raise RuntimeError("Scheduled IAM access denied")
