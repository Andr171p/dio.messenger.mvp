from base64 import urlsafe_b64encode
from secrets import token_bytes
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from pydantic import SecretStr

from src.application.notifications.dtos import PushKeys, RegisterSubscription
from src.application.notifications.policy import PushPayload
from src.application.notifications.subscriptions import validate_subscription
from src.infra.database.models.notifications import PushSubscriptionOrm
from src.infra.notifications.config import WorkerConfig, generate_keys
from src.infra.notifications.webpush import WebPushSender


@pytest.mark.parametrize("status", [201, 404, 410, 429, 503])
async def test_real_encryption_and_provider_response(status: int) -> None:
    public, private = generate_keys()
    config = WorkerConfig(
        public_key=public, private_key=SecretStr(private), subject="mailto:test@example.com"
    )
    config.validate_keys()
    client_key, _ = generate_keys()
    endpoint = "https://fcm.googleapis.com/fcm/send/demo"
    keys = PushKeys(p256dh=client_key, auth=urlsafe_b64encode(token_bytes(16)).decode().rstrip("="))
    validate_subscription(RegisterSubscription(device_id=uuid4(), endpoint=endpoint, keys=keys))
    device = PushSubscriptionOrm(id=uuid4(), endpoint=endpoint, p256dh=keys.p256dh, auth=keys.auth)
    payload = PushPayload(
        subscription_id=device.id,
        event_id=uuid4(),
        conversation_id=uuid4(),
        message_id=uuid4(),
        created_seq=3,
        title="DIO Messenger",
        body="Confidential text",
    )
    response = Mock(status=status, headers={"Retry-After": "60"}, text=AsyncMock(return_value=""))
    http = Mock(post=AsyncMock(return_value=response))
    result = await WebPushSender(config, http).send(device, payload, ttl=123)
    assert result.status == status
    assert result.invalid == (status in {404, 410})
    assert result.retry_after == 60
    request = http.post.await_args.kwargs
    assert b"Confidential text" not in request["data"]
    assert request["headers"]["Topic"] == payload.message_id.hex
    assert request["headers"]["TTL"] == "123"
    assert request["headers"]["Authorization"].startswith("vapid ")
    response.release.assert_called_once()
