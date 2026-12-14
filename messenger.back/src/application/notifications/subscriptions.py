from typing import Protocol

import re
from base64 import urlsafe_b64decode
from http import HTTPStatus
from uuid import UUID

from cryptography.hazmat.primitives.asymmetric.ec import SECP256R1, EllipticCurvePublicKey
from ddf.application.exceptions import ApplicationError

from src.application.auth import AuthUser
from src.application.notifications.dtos import Preferences, RegisterSubscription, Subscription

# Exact HTTPS authority. No custom ports, credentials, fragments or URL ambiguity.
_ENDPOINT = re.compile(
    r"https://(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com"
    r"|[a-z0-9-]+\.notify\.windows\.com)/[A-Za-z0-9_=./?&%:+~-]+"
)


class InvalidSubscriptionError(ApplicationError):
    status_code = HTTPStatus.BAD_REQUEST
    error_code = "invalid_push_subscription"


class NotificationsUnavailableError(ApplicationError):
    status_code = HTTPStatus.SERVICE_UNAVAILABLE
    error_code = "notifications_unavailable"


class SubscriptionConflictError(ApplicationError):
    status_code = HTTPStatus.CONFLICT
    error_code = "subscription_conflict"


class NotificationRepository(Protocol):
    async def register(self, actor: AuthUser, dto: RegisterSubscription) -> UUID: ...
    async def disable(self, actor: AuthUser, subscription_id: UUID) -> None: ...
    async def preferences(self, actor: AuthUser, patch: Preferences | None = None) -> Preferences: ...


def allowed_endpoint(endpoint: str) -> bool:
    return bool(_ENDPOINT.fullmatch(endpoint))


def validate_subscription(dto: RegisterSubscription) -> None:
    try:
        if not allowed_endpoint(dto.endpoint):
            raise ValueError
        point = urlsafe_b64decode(dto.keys.p256dh + "=")
        EllipticCurvePublicKey.from_encoded_point(SECP256R1(), point)
        urlsafe_b64decode(dto.keys.auth + "==")
    except ValueError:
        raise InvalidSubscriptionError("Invalid endpoint or browser keys.") from None


async def register_subscription(
    dto: RegisterSubscription, *, actor: AuthUser, repository: NotificationRepository, enabled: bool
) -> Subscription:
    if not enabled:
        raise NotificationsUnavailableError("Web Push is not configured.")
    validate_subscription(dto)
    return Subscription(id=await repository.register(actor, dto))
