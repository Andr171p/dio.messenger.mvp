import asyncio
import shutil
import subprocess
from datetime import UTC, datetime
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from src.application.auth import Auth, AuthType, AuthUser
from src.application.media.config import MediaConfig
from src.application.media.dtos import MediaAssetDTO
from src.application.media.metadata import VideoMeta
from src.application.media.processing import process_uploaded_asset
from src.application.media.queries import get_media_asset
from src.application.media.validation import sniff_content_type, validate_declared_vs_sniffed
from src.domain.conversations import Conversation, ConversationType
from src.domain.media import MediaAsset, MediaObject, MediaObjectRole, MediaStatus, UploadTargetType
from src.domain.memberships import ConversationMembership, MemberRole


async def _query_asset_dto(asset: MediaAsset) -> MediaAssetDTO:
    conv = Conversation(
        id=asset.conversation_id,
        organization_id=asset.organization_id,
        type=ConversationType.GROUP,
        title="Video",
        created_by=asset.owner_id,
    )
    membership = ConversationMembership(
        conversation_id=asset.conversation_id,
        organization_id=asset.organization_id,
        principal_id=asset.owner_id,
        role=MemberRole.OWNER,
        joined_at=datetime.now(UTC),
    )

    class _MediaRepo:
        async def read(self, asset_id):
            return asset if asset_id == asset.id else None

        async def is_deleted_message_media(self, _asset_id) -> bool:
            return False

    class _ConvRepo:
        async def read(self, cid, with_lock: bool = False):  # noqa: ARG002
            return conv if cid == conv.id else None

    class _MemberRepo:
        async def get_active(self, *, conversation_id, principal_id):
            if conversation_id == conv.id and principal_id == asset.owner_id:
                return membership
            return None

    actor = AuthUser(
        id=asset.owner_id,
        type=AuthType.USER,
        user=Auth.User(id=asset.owner_id, email="owner@example.org", organization_id=asset.organization_id),
    )
    return await get_media_asset(
        asset.id,
        actor=actor,
        media_repository=_MediaRepo(),  # type: ignore[arg-type]
        conversation_repository=_ConvRepo(),  # type: ignore[arg-type]
        membership_repository=_MemberRepo(),  # type: ignore[arg-type]
    )


def _assert_uploaded_variant(key: str, content_type: str, data: bytes) -> None:
    assert len(data) > 0
    detected = sniff_content_type(data).detected_content_type
    expected = "image/webp" if key.endswith(".thumb.webp") else "video/mp4"
    assert key.endswith((".thumb.webp", ".preview.mp4"))
    assert detected == content_type == expected


def test_quicktime_signature() -> None:
    sniffed = sniff_content_type(b"\x00\x00\x00\x14ftypqt  ")
    assert sniffed.detected_content_type == "video/quicktime"
    for declared in ("application/octet-stream", "video/quicktime"):
        assert validate_declared_vs_sniffed(declared_content_type=declared, sniffed=sniffed) is None
    assert validate_declared_vs_sniffed(declared_content_type="image/jpeg", sniffed=sniffed)


@pytest.mark.asyncio
@pytest.mark.parametrize("available", [False, True])
async def test_mov_preserves_original_with_or_without_preview(tmp_path, available):
    payload = b"\x00\x00\x00\x14ftypqt  "
    if available:
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            pytest.skip("FFmpeg/ffprobe unavailable")
        path = tmp_path / "clip.mov"
        await asyncio.to_thread(
            subprocess.run,
            ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=size=64x64:duration=0.1", str(path)],
            check=True,
        )
        payload = path.read_bytes()
    uid = uuid4()
    original = MediaObject(
        uuid4(), uid, MediaObjectRole.ORIGINAL, "original", "application/octet-stream", len(payload)
    )
    asset = MediaAsset(
        id=uid,
        organization_id=uuid4(),
        owner_id=uuid4(),
        conversation_id=uuid4(),
        filename="видео.mov",
        content_type=original.content_type,
        size=len(payload),
        status=MediaStatus.SCANNING,
        target_type=UploadTargetType.MESSAGE,
        objects=[original],
    )
    uploaded: dict[str, str] = {}

    class Storage:
        async def download_stream(self, key, **_kwargs):
            assert key == original.key
            yield payload

        async def upload(self, handle, key, content_type):
            assert key != original.key
            _assert_uploaded_variant(key, content_type, handle.read())
            uploaded[key] = content_type

    config = MediaConfig(
        ffmpeg_path="ffmpeg" if available else str(tmp_path / "missing-ffmpeg"),
        ffprobe_path="ffprobe" if available else str(tmp_path / "missing-ffprobe"),
    )
    await process_uploaded_asset(asset, storage=Storage(), media_repository=AsyncMock(), config=config)
    assert asset.status == MediaStatus.READY
    assert asset.content_type == "video/quicktime"
    assert asset.primary_object() == original
    assert bool(asset.object_for(MediaObjectRole.THUMBNAIL)) == available
    assert bool(asset.object_for(MediaObjectRole.PREVIEW)) == available

    expected_uploads = (
        {f"{original.key}.thumb.webp": "image/webp", f"{original.key}.preview.mp4": "video/mp4"}
        if available
        else {}
    )
    assert uploaded == expected_uploads

    dto = await _query_asset_dto(asset)
    assert dto.has_thumbnail is available
    if available:
        assert isinstance(dto.meta, VideoMeta)
        assert (dto.meta.width, dto.meta.height) == (64, 64)
        assert dto.meta.duration_ms >= 50
    else:
        assert dto.meta is None
