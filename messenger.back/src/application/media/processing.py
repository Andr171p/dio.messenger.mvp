"""Scan / validate uploaded media assets (invoked from infra worker)."""

import asyncio
import json
import logging
import os
import tempfile
from contextlib import suppress
from io import BytesIO
from uuid import uuid4

from ddf.infra.s3 import S3Client

from src.application.media.audio import extract_audio_meta, run_media_tool
from src.application.media.config import MediaConfig
from src.application.media.metadata import build_audio_meta, build_video_meta
from src.application.media.repositories import MediaRepository
from src.application.media.validation import (
    build_ready_meta,
    sniff_content_type,
    stub_antivirus_scan,
    validate_declared_vs_sniffed,
)
from src.domain.media import MediaAsset, MediaObject, MediaObjectRole
from src.infra.observability.metrics import inc_upload_scan_failure


async def read_object_prefix(storage: S3Client, *, key: str, limit: int = 4096) -> bytes:
    chunks: list[bytes] = []
    total = 0
    async for chunk in storage.download_stream(key, chunk_size=min(limit, 1024)):
        need = limit - total
        if need <= 0:
            break
        piece = chunk[:need]
        chunks.append(piece)
        total += len(piece)
    return b"".join(chunks)


_AUDIO_EXTENSION = {
    "audio/mpeg": ".mp3",
    "audio/ogg": ".ogg",
    "audio/webm": ".webm",
    "audio/wav": ".wav",
    "audio/mp4": ".m4a",
}


async def _download_to_tempfile(
    storage: S3Client,
    *,
    key: str,
    suffix: str,
    timeout_seconds: float,
) -> str:
    fd, path = tempfile.mkstemp(suffix=suffix)
    try:
        async with asyncio.timeout(timeout_seconds):
            with os.fdopen(fd, "wb") as handle:
                async for chunk in storage.download_stream(key):
                    handle.write(chunk)
        return path
    except BaseException:
        os.unlink(path)
        raise


async def _build_audio_meta(
    key: str,
    *,
    content_type: str,
    storage: S3Client,
    settings: MediaConfig,
) -> dict:
    suffix = _AUDIO_EXTENSION.get(content_type, ".bin")
    path = await _download_to_tempfile(
        storage, key=key, suffix=suffix, timeout_seconds=settings.download_timeout_seconds
    )
    try:
        ffprobe = settings.ffprobe_path or "ffprobe"
        ffmpeg = settings.ffmpeg_path or "ffmpeg"
        duration_ms, waveform = await extract_audio_meta(
            path,
            ffmpeg_path=ffmpeg,
            ffprobe_path=ffprobe,
            sample_rate=settings.waveform_sample_rate,
            bar_count=settings.waveform_bars,
            timeout_seconds=settings.ffmpeg_timeout_seconds,
        )
        return build_audio_meta(duration_ms=duration_ms, waveform=waveform)
    finally:
        os.unlink(path)


_MAX_FRAME_PIXELS = 64_000_000
_THUMBNAIL_FORMATS = {
    "image/jpeg": "jpeg_pipe",
    "image/png": "png_pipe",
    "image/webp": "webp_pipe",
    "image/gif": "gif",
    "video/mp4": "mov",
    "video/quicktime": "mov",
    "video/webm": "matroska",
}
_TRANSPOSED_EXIF_ORIENTATIONS = frozenset(
    {
        "5",
        "6",
        "7",
        "8",
        "left-top",
        "right-top",
        "right-bottom",
        "left-bottom",
        "90",
        "-90",
        "270",
        "-270",
    }
)


_QUARTER_TURN_DEGREES = 90
_HALF_TURN_DEGREES = 180


def _is_quarter_turn_rotation(value: object) -> bool:
    try:
        return round(float(value)) % _HALF_TURN_DEGREES != 0  # type: ignore[arg-type]
    except TypeError, ValueError:
        return False


def _is_transposed_exif_orientation(value: object) -> bool:
    if value is None:
        return False
    text = str(value).strip().casefold()
    if not text:
        return False
    if text in _TRANSPOSED_EXIF_ORIENTATIONS:
        return True
    if any(token in {"90", "-90", "270", "-270"} for token in text.split()):
        return True
    try:
        return round(float(text)) % _HALF_TURN_DEGREES == _QUARTER_TURN_DEGREES
    except ValueError:
        return False


def _is_transposed_visual(stream: dict, frames: list[dict]) -> bool:
    containers = (stream, *frames)
    for item in containers:
        if any(
            _is_quarter_turn_rotation(side.get("rotation", 0))
            for side in item.get("side_data_list", [])
            if isinstance(side, dict)
        ):
            return True
        tags = item.get("tags")
        if not isinstance(tags, dict):
            continue
        if "rotate" in tags and _is_quarter_turn_rotation(tags.get("rotate")):
            return True
        for key in ("Orientation", "orientation"):
            if key in tags and _is_transposed_exif_orientation(tags.get(key)):
                return True
    return False


async def _build_thumbnail(
    original: MediaObject, content_type: str, storage: S3Client, settings: MediaConfig
) -> tuple[MediaObject, dict]:
    path = await _download_to_tempfile(
        storage, key=original.key, suffix=".bin", timeout_seconds=settings.download_timeout_seconds
    )
    try:
        source = ("-protocol_whitelist", "file", "-f", _THUMBNAIL_FORMATS[content_type], "-i", path)
        probe, truncated = await run_media_tool(
            settings.ffprobe_path or "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-read_intervals",
            "%+#1",
            "-show_entries",
            "stream=width,height"
            ":stream_tags=rotate,orientation,Orientation"
            ":stream_side_data=rotation"
            ":frame_tags=Orientation,orientation"
            ":frame_side_data=rotation"
            ":format=duration",
            "-of",
            "json",
            *source,
            timeout_seconds=settings.ffmpeg_timeout_seconds,
            max_bytes=16384,
        )
        if truncated:
            raise ValueError("Invalid media metadata.")
        data = json.loads(probe)
        stream = data["streams"][0]
        width, height = int(stream["width"]), int(stream["height"])
        if min(width, height) < 1 or width * height > _MAX_FRAME_PIXELS:
            raise ValueError("Unsupported frame dimensions.")
        frames = [item for item in data.get("frames", []) if isinstance(item, dict)]
        if _is_transposed_visual(stream, frames):
            width, height = height, width
        if content_type.startswith("video/"):
            duration = float(data.get("format", {}).get("duration", 0))
            meta = build_video_meta(width=width, height=height, duration_ms=max(0, round(duration * 1000)))
        else:
            meta = {"type": "image", "width": width, "height": height}
        payload, truncated = await run_media_tool(
            settings.ffmpeg_path or "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-threads",
            "2",
            *source,
            "-map",
            "0:v:0",
            "-frames:v",
            "1",
            "-map_metadata",
            "-1",
            "-vf",
            "scale=w='min(640,iw)':h='min(640,ih)':force_original_aspect_ratio=decrease",
            "-c:v",
            "libwebp",
            "-quality",
            "80",
            "-f",
            "webp",
            "pipe:1",
            timeout_seconds=settings.ffmpeg_timeout_seconds,
            max_bytes=2 * 1024 * 1024,
        )
        if not payload or truncated:
            raise ValueError("Thumbnail unavailable.")
        key = f"{original.key}.thumb.webp"
        await storage.upload(BytesIO(payload), key, "image/webp")
        return MediaObject(
            id=uuid4(),
            asset_id=original.asset_id,
            role=MediaObjectRole.THUMBNAIL,
            key=key,
            content_type="image/webp",
            size=len(payload),
        ), meta
    finally:
        os.unlink(path)


async def _build_video_preview(
    original: MediaObject,
    storage: S3Client,
    settings: MediaConfig,
) -> MediaObject:
    """Keep the original MOV intact and provide a browser-compatible copy."""
    path = await _download_to_tempfile(
        storage, key=original.key, suffix=".mov", timeout_seconds=settings.download_timeout_seconds
    )
    output = path + ".mp4"
    try:
        proc = await asyncio.create_subprocess_exec(
            settings.ffmpeg_path or "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "mov",
            "-threads",
            "2",
            "-i",
            path,
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-map_metadata",
            "-1",
            "-vf",
            "scale=w='min(1280,iw)':h='min(1280,ih)'"
            ":force_original_aspect_ratio=decrease:force_divisible_by=2",
            "-c:v",
            "libx264",
            "-threads",
            "2",
            "-preset",
            "veryfast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-ac",
            "2",
            "-movflags",
            "+faststart",
            "-fs",
            str(settings.max_upload_bytes),
            output,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            async with asyncio.timeout(settings.ffmpeg_timeout_seconds):
                await proc.wait()
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
        size = await asyncio.to_thread(os.path.getsize, output)
        if proc.returncode or not 0 < size < settings.max_upload_bytes:
            raise RuntimeError("Video preview unavailable or too large.")
        key = f"{original.key}.preview.mp4"
        with await asyncio.to_thread(open, output, "rb") as handle:
            await storage.upload(handle, key, "video/mp4")
        return MediaObject(
            id=uuid4(),
            asset_id=original.asset_id,
            role=MediaObjectRole.PREVIEW,
            key=key,
            content_type="video/mp4",
            size=size,
        )
    finally:
        os.unlink(path)
        with suppress(FileNotFoundError):
            os.unlink(output)


async def _prepare_visual_variants(
    asset: MediaAsset,
    original: MediaObject,
    effective_type: str,
    storage: S3Client,
    settings: MediaConfig,
) -> dict | None:
    objects = [obj for obj in asset.objects if obj.role is not MediaObjectRole.THUMBNAIL]
    meta = build_ready_meta(content_type=effective_type)
    if effective_type in _THUMBNAIL_FORMATS:
        try:
            thumbnail, meta = await _build_thumbnail(original, effective_type, storage, settings)
            objects.append(thumbnail)
        except Exception:
            logging.getLogger(__name__).warning("Thumbnail unavailable for %s", asset.id, exc_info=True)
    if effective_type == "video/quicktime" and not asset.object_for(MediaObjectRole.PREVIEW):
        try:
            objects.append(await _build_video_preview(original, storage, settings))
        except Exception:
            logging.getLogger(__name__).warning(
                "Failed to create video preview for %s", asset.id, exc_info=True
            )
    asset.objects = objects
    return meta


async def process_uploaded_asset(
    asset: MediaAsset,
    *,
    storage: S3Client,
    media_repository: MediaRepository,
    config: MediaConfig | None = None,
) -> MediaAsset:
    """Validate bytes in object storage; mark asset ready or rejected."""
    settings = config or MediaConfig()
    original = asset.object_for(MediaObjectRole.ORIGINAL) or asset.primary_object()
    if original is None:
        asset.mark_rejected(reason="Original object not found.", code="missing_object")
        inc_upload_scan_failure()
        await media_repository.update(asset)
        return asset

    try:
        async with asyncio.timeout(settings.download_timeout_seconds):
            payload = await read_object_prefix(storage, key=original.key)
    except Exception:
        asset.mark_rejected(reason="Unable to read uploaded object.", code="storage_read_failed")
        inc_upload_scan_failure()
        await media_repository.update(asset)
        return asset

    malware = stub_antivirus_scan(payload)
    if malware is not None:
        asset.mark_rejected(reason=malware, code="malware_detected")
        inc_upload_scan_failure()
        await media_repository.update(asset)
        return asset

    sniffed = sniff_content_type(payload)
    mismatch = validate_declared_vs_sniffed(
        declared_content_type=asset.content_type,
        sniffed=sniffed,
        config=settings,
    )
    if mismatch is not None:
        asset.mark_rejected(reason=mismatch, code="content_type_mismatch")
        inc_upload_scan_failure()
        await media_repository.update(asset)
        return asset

    effective_type = (
        sniffed.detected_content_type
        if asset.content_type == "application/octet-stream" and sniffed.detected_content_type
        else asset.content_type
    )
    asset.content_type = effective_type

    meta = await _prepare_visual_variants(asset, original, effective_type, storage, settings)

    if effective_type.startswith("audio/"):
        try:
            meta = await _build_audio_meta(
                original.key,
                content_type=effective_type,
                storage=storage,
                settings=settings,
            )
        except Exception:
            asset.mark_rejected(reason="Unable to process audio metadata.", code="audio_processing_failed")
            inc_upload_scan_failure()
            await media_repository.update(asset)
            return asset

    asset.mark_ready(meta=meta)
    await media_repository.update(asset)
    return asset
