import asyncio
import shutil
import subprocess
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from src.application.media.config import MediaConfig
from src.application.media.processing import process_uploaded_asset
from src.application.media.validation import sniff_content_type, validate_declared_vs_sniffed
from src.domain.media import MediaAsset, MediaObject, MediaObjectRole, MediaStatus, UploadTargetType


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
        if not shutil.which("ffmpeg"):
            pytest.skip("FFmpeg unavailable")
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

    class Storage:
        async def download_stream(self, key, **_kwargs):
            assert key == original.key
            yield payload

        async def upload(self, handle, key, content_type):
            assert key != original.key
            assert sniff_content_type(handle.read()).detected_content_type == content_type == "video/mp4"

    config = MediaConfig(ffmpeg_path="ffmpeg" if available else str(tmp_path / "missing"))
    await process_uploaded_asset(asset, storage=Storage(), media_repository=AsyncMock(), config=config)
    assert asset.status == MediaStatus.READY
    assert asset.content_type == "video/quicktime"
    assert asset.primary_object() == original
    assert bool(asset.object_for(MediaObjectRole.PREVIEW)) == available
