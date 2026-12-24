from typing import Any

from dataclasses import replace
from uuid import UUID, uuid4

from src.application.auth import AuthUser
from src.application.auth.exceptions import PermissionDeniedError
from src.application.conversations.commands import require_active_membership
from src.application.conversations.repositories import ConversationRepository, MembershipRepository
from src.application.media.exceptions import MediaNotFoundError, MediaPolicyViolationError
from src.application.media.repositories import MediaRepository
from src.application.messaging.dtos import ForwardedFromRefDTO, SendMessageDTO
from src.application.messaging.enrich import snapshot_text_from_content
from src.application.messaging.exceptions import MessageContentInvalidError, MessageNotFoundError
from src.application.messaging.repositories import MessageRepository
from src.application.policies.helpers import (
    assert_attachments_allowed,
    assert_forwarding_allowed,
    effective_policy,
    is_guest_membership,
)
from src.application.policies.repositories import ConversationPolicyRepository
from src.domain.media import MediaAsset, MediaObjectRole, MediaStatus, UploadTargetType
from src.domain.memberships import ConversationMembership, MemberRole
from src.domain.policies import ConversationPolicy


async def validate_mentions(
    command: SendMessageDTO,
    *,
    conversation_id: UUID,
    membership: ConversationMembership,
    membership_repository: MembershipRepository,
) -> None:
    if command.mention_all:
        if is_guest_membership(membership):
            raise PermissionDeniedError("Guests cannot mention all.")
        if membership.role not in {MemberRole.OWNER, MemberRole.ADMIN}:
            raise PermissionDeniedError("Only owners and admins can mention all.")

    unique_mentions = list(dict.fromkeys(command.mentions))
    if not unique_mentions:
        return

    active = await membership_repository.list_active(conversation_id)
    active_ids = {item.principal_id for item in active}
    for principal_id in unique_mentions:
        if principal_id not in active_ids:
            raise MessageContentInvalidError("Mentioned principal is not an active member.")


async def _forward_asset(
    asset_id: UUID,
    *,
    source_id: UUID,
    destination: ConversationPolicy,
    sender_id: UUID,
    media_repository: MediaRepository,
) -> UUID:
    assert_attachments_allowed(destination)
    asset = await media_repository.read(asset_id)
    if (
        asset is None
        or asset.organization_id != destination.organization_id
        or asset.conversation_id != source_id
        or asset.status is not MediaStatus.READY
        or asset.deleted_at is not None
        or asset.target_type is not UploadTargetType.MESSAGE
        or asset.object_for(MediaObjectRole.ORIGINAL) is None
    ):
        raise MediaNotFoundError("Forwarded media not found.")
    if asset.size > destination.max_attachment_bytes:
        raise MediaPolicyViolationError("Forwarded media exceeds the destination attachment limit.")

    # Immutable storage objects can be shared. Permissions and message links are
    # always scoped to the new asset. Never copy mutable upload/staging keys.
    new_id = uuid4()
    await media_repository.create(
        MediaAsset(
            id=new_id,
            organization_id=destination.organization_id,
            conversation_id=destination.conversation_id,
            owner_id=sender_id,
            filename=asset.filename,
            content_type=asset.content_type,
            size=asset.size,
            status=MediaStatus.READY,
            target_type=UploadTargetType.MESSAGE,
            meta=asset.meta,
            objects=[
                replace(obj, id=uuid4(), asset_id=new_id)
                for obj in asset.objects
                if obj.role is not MediaObjectRole.STAGING
            ],
        )
    )
    return new_id


async def resolve_forward_snapshot(
    ref: ForwardedFromRefDTO,
    *,
    dest_conversation_id: UUID,
    dest_organization_id: UUID,
    actor: AuthUser,
    actor_membership: ConversationMembership,
    conversation_repository: ConversationRepository,
    membership_repository: MembershipRepository,
    message_repository: MessageRepository,
    media_repository: MediaRepository,
    policy_repository: ConversationPolicyRepository,
) -> tuple[dict[str, Any], dict[str, Any]]:
    if is_guest_membership(actor_membership):
        raise PermissionDeniedError("Guests cannot forward messages.")

    stored = await policy_repository.get_for_conversation(dest_conversation_id)
    policy = effective_policy(
        stored,
        conversation_id=dest_conversation_id,
        organization_id=dest_organization_id,
    )
    assert_forwarding_allowed(policy)

    source_conversation, source_membership = await require_active_membership(
        conversation_id=ref.conversation_id,
        actor=actor,
        conversation_repository=conversation_repository,
        membership_repository=membership_repository,
    )
    if is_guest_membership(source_membership):
        raise PermissionDeniedError("Guests cannot forward messages.")
    assert_forwarding_allowed(
        effective_policy(
            await policy_repository.get_for_conversation(source_conversation.id),
            conversation_id=source_conversation.id,
            organization_id=source_conversation.organization_id,
        )
    )

    source_message = await message_repository.read(ref.message_id)
    if (
        source_message is None
        or source_message.conversation_id != ref.conversation_id
        or source_message.is_tombstone
    ):
        raise MessageNotFoundError("Forwarded message not found.")
    if source_message.created_seq < source_membership.history_from_seq:
        raise PermissionDeniedError("Forwarded message is outside your visible history.")

    # Only the server's stored blocks are authoritative. Do not propagate reply,
    # mention, poll or other state belonging to the source conversation.
    blocks = [dict(item) for item in source_message.content.get("blocks", [])]
    if not blocks:
        raise MessageContentInvalidError("The source message has no forwardable content.")
    for block in blocks:
        if block.get("type") == "media":
            new_id = await _forward_asset(
                UUID(block["assetId"]),
                source_id=source_conversation.id,
                destination=policy,
                sender_id=actor.user.id,
                media_repository=media_repository,
            )
            block["assetId"] = str(new_id)
    prior = source_message.content.get("forwardedFrom")
    author_id = (prior.get("authorId") if isinstance(prior, dict) else None) or str(source_message.sender_id)
    return {"blocks": blocks}, {
        "conversationId": str(ref.conversation_id),
        "messageId": str(ref.message_id),
        "authorId": author_id,
        "text": snapshot_text_from_content(source_message.content),
    }
