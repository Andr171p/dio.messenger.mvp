"""Exercise media worker timeouts with real subprocesses, pipes and temp files."""

import asyncio
import sys
import tempfile
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest

from src.application.media.audio import decode_mono_pcm, probe_duration_ms
from src.application.media.config import MediaConfig
from src.application.media.processing import process_uploaded_asset
from src.domain.media import MediaAsset, MediaObject, MediaObjectRole, MediaStatus, UploadTargetType


@pytest.fixture
def children(monkeypatch):
    spawn = asyncio.create_subprocess_exec
    processes = []

    async def start(program, *_args, **kwargs):
        scripts = {
            "hang": "import time; time.sleep(30)",
            "pcm": "import sys; sys.stderr.buffer.write(b'x'*300000); sys.stdout.buffer.write(b'a'*200000)",
            "duration": "print(1.25)",
        }
        proc = await spawn(sys.executable, "-c", scripts[program], **kwargs)
        processes.append(proc)
        return proc

    monkeypatch.setattr(asyncio, "create_subprocess_exec", start)
    return processes


async def test_audio_drains_both_pipes_and_limits_pcm(children):
    pcm, truncated = await decode_mono_pcm(
        "clip", ffmpeg_path="pcm", sample_rate=8000, max_bytes=32, timeout_seconds=5
    )
    assert (pcm, truncated) == (b"a" * 32, True)
    assert await probe_duration_ms("clip", ffprobe_path="duration", timeout_seconds=5) == 1250
    assert [proc.returncode for proc in children] == [0, 0]


async def test_ffprobe_timeout_reaps_child(children):
    async with asyncio.timeout(5):
        with pytest.raises(TimeoutError):
            await probe_duration_ms("clip", ffprobe_path="hang", timeout_seconds=0.1)
    assert len(children) == 1
    assert children[0].returncode not in (None, 0)


@pytest.mark.parametrize("stall", ["download", "ffmpeg"])
async def test_worker_rejects_audio_and_cleans_up(stall, children, tmp_path, monkeypatch):
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    payload = b"ID3"

    class Storage:
        async def download_stream(self, _key, **kwargs):
            yield payload
            if stall == "download" and "chunk_size" not in kwargs:
                await asyncio.sleep(30)

    uid = uuid4()
    original = MediaObject(uuid4(), uid, MediaObjectRole.ORIGINAL, "clip", "audio/mpeg", len(payload))
    asset = MediaAsset(
        id=uid,
        organization_id=uuid4(),
        owner_id=uuid4(),
        conversation_id=uuid4(),
        filename="clip.mp3",
        content_type=original.content_type,
        size=len(payload),
        status=MediaStatus.SCANNING,
        target_type=UploadTargetType.MESSAGE,
        objects=[original],
    )
    config = MediaConfig(ffmpeg_path="hang", ffmpeg_timeout_seconds=0.1, download_timeout_seconds=0.1)
    repository = AsyncMock()
    async with asyncio.timeout(5):
        await process_uploaded_asset(asset, storage=Storage(), media_repository=repository, config=config)
    assert asset.status == MediaStatus.REJECTED
    assert asset.meta["rejection"]["code"] == "audio_processing_failed"
    repository.update.assert_awaited_once_with(asset)
    assert not list(tmp_path.iterdir())
    if stall == "ffmpeg":
        assert len(children) == 1
        assert children[0].returncode not in (None, 0)
    else:
        assert not children
