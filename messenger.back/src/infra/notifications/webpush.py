from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from http import HTTPStatus

from aiohttp import ClientError, ClientResponse, ClientSession, TraceConfig
from pywebpush import WebPushException, webpush_async

from src.application.notifications.delivery import PushResult
from src.application.notifications.policy import PushPayload
from src.application.notifications.subscriptions import allowed_endpoint
from src.infra.database.models.notifications import PushSubscriptionOrm
from src.infra.notifications.config import WorkerConfig


class RedirectDeniedError(Exception):
    pass


async def _reject_redirect(*args: object) -> None:
    raise RedirectDeniedError


def push_session() -> ClientSession:
    trace = TraceConfig()
    trace.on_request_redirect.append(_reject_redirect)
    return ClientSession(trace_configs=[trace])


def retry_after(value: str | None) -> int:
    if not value:
        return 0
    try:
        if value.isdecimal():
            return int(value)
        return max(0, int((parsedate_to_datetime(value) - datetime.now(UTC)).total_seconds()) + 1)
    except ValueError, TypeError, OverflowError:
        return 0


def _result(response: ClientResponse) -> PushResult:
    response.release()
    return PushResult(response.status, retry_after(response.headers.get("Retry-After")))


class WebPushSender:
    def __init__(self, config: WorkerConfig, session: ClientSession) -> None:
        self.config = config
        self.session = session

    async def send(self, device: PushSubscriptionOrm, payload: PushPayload, *, ttl: int) -> PushResult:
        if not allowed_endpoint(device.endpoint):
            return PushResult(HTTPStatus.BAD_REQUEST)
        try:
            response = await webpush_async(
                subscription_info={
                    "endpoint": device.endpoint,
                    "keys": {"auth": device.auth, "p256dh": device.p256dh},
                },
                data=payload.model_dump_json(by_alias=True),
                vapid_private_key=self.config.private_key.get_secret_value(),
                vapid_claims={"sub": self.config.subject},
                ttl=ttl,
                timeout=10,
                aiohttp_session=self.session,
                headers={"Topic": (payload.message_id or payload.event_id).hex, "Urgency": "normal"},
            )
        except WebPushException as exc:
            if exc.response is not None:
                return _result(exc.response)
            return PushResult(HTTPStatus.BAD_REQUEST)
        except RedirectDeniedError, ValueError:
            return PushResult(HTTPStatus.BAD_REQUEST)
        except ClientError, TimeoutError:
            return PushResult(None)
        return _result(response)
