from faststream.rabbit import RabbitQueue

from src.domain.memberships.events import MemberJoined
from src.domain.messages.events import MessageCreated
from src.domain.notifications.events import GroupInvitation

NOTIFICATIONS_QUEUE = RabbitQueue("messenger.notifications", durable=True)
type NotificationEvent = MessageCreated | MemberJoined | GroupInvitation
NOTIFICATION_EVENTS = (MessageCreated, MemberJoined, GroupInvitation)
