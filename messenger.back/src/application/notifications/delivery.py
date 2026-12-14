from dataclasses import dataclass
from datetime import datetime, timedelta
from http import HTTPStatus

from src.domain.notifications.types import DeliveryStatus

MAX_ATTEMPTS = 6


@dataclass(frozen=True, slots=True)
class PushResult:
    status: int | None
    retry_after: int = 0

    @property
    def invalid(self) -> bool:
        return self.status in {HTTPStatus.NOT_FOUND, HTTPStatus.GONE}

    def outcome(
        self, *, attempts: int, now: datetime, expires_at: datetime
    ) -> tuple[DeliveryStatus, datetime]:
        if self.status is not None and HTTPStatus.OK <= self.status < HTTPStatus.MULTIPLE_CHOICES:
            return DeliveryStatus.ACCEPTED, now
        transient = (
            self.status is None
            or self.status in {HTTPStatus.REQUEST_TIMEOUT, HTTPStatus.TOO_MANY_REQUESTS}
            or self.status >= HTTPStatus.INTERNAL_SERVER_ERROR
        )
        if not transient or attempts >= MAX_ATTEMPTS:
            return DeliveryStatus.FAILED, now
        delay = min(max(self.retry_after, 2**attempts), 86400)
        due = now + timedelta(seconds=delay)
        if due >= expires_at:
            return DeliveryStatus.EXPIRED, now
        return DeliveryStatus.RETRY, due
