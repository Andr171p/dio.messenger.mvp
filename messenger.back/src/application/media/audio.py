"""Извлечение аудио-метаданных: ffmpeg (PCM → длительность + waveform).

Длительность считается из декодированного PCM (без второго подпроцесса).
ffprobe подключается только если PCM был обрезан потолком — очень длинные
записи, где контейнерный заголовок даёт точную длительность без полного декода.
"""

import array
import asyncio
from contextlib import suppress
from math import sqrt

# Потолок декодированного PCM для waveform (~17.5 мин при 8 kHz mono s16le).
# Длиннее — waveform обрезается, а длительность досчитывается через ffprobe.
_MAX_WAVEFORM_PCM_BYTES = 16 * 1024 * 1024

_CHUNK = 64 * 1024


async def _read_limited(stream: asyncio.StreamReader, limit: int) -> tuple[bytes, bool]:
    """Drain the pipe even after reaching the in-memory limit."""
    data = bytearray()
    truncated = False
    while chunk := await stream.read(_CHUNK):
        remaining = limit - len(data)
        if len(chunk) > remaining:
            truncated = True
        data.extend(chunk[:remaining])
    return bytes(data), truncated


async def _run_audio_tool(*args: str, timeout_seconds: float, max_bytes: int) -> tuple[bytes, bool]:
    proc = await asyncio.create_subprocess_exec(
        *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    assert proc.stdout is not None and proc.stderr is not None
    try:
        async with asyncio.timeout(timeout_seconds):
            async with asyncio.TaskGroup() as group:
                output = group.create_task(_read_limited(proc.stdout, max_bytes))
                errors = group.create_task(_read_limited(proc.stderr, 4096))
            code = await proc.wait()
    except BaseException:
        # Cancellation stops the readers, not the child. Drain both pipes before reaping it.
        if proc.returncode is None:
            with suppress(ProcessLookupError):
                proc.kill()
        await proc.communicate()
        raise
    if code != 0:
        detail = errors.result()[0].decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"{args[0]} failed: {detail}")
    return output.result()


async def probe_duration_ms(path: str, *, ffprobe_path: str, timeout_seconds: float) -> int:
    """Длительность файла в миллисекундах (ffprobe). Raises on failure."""
    out, _ = await _run_audio_tool(
        ffprobe_path,
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        path,
        timeout_seconds=timeout_seconds,
        max_bytes=4096,
    )
    lines = out.decode("ascii", errors="ignore").strip().splitlines()
    if not lines:
        raise RuntimeError("ffprobe returned no duration.")
    return round(float(lines[0]) * 1000)


async def decode_mono_pcm(
    path: str,
    *,
    ffmpeg_path: str,
    timeout_seconds: float,
    sample_rate: int,
    max_bytes: int = _MAX_WAVEFORM_PCM_BYTES,
) -> tuple[bytes, bool]:
    """Декодирует аудио в mono s16le PCM (little-endian), не более ``max_bytes``.

    Возвращает ``(pcm, truncated)``, где ``truncated`` означает, что вход был
    длиннее ``max_bytes`` и PCM обрезан.
    """
    return await _run_audio_tool(
        ffmpeg_path,
        "-v",
        "error",
        "-nostdin",
        "-i",
        path,
        "-vn",
        "-f",
        "s16le",
        "-ac",
        "1",
        "-ar",
        str(sample_rate),
        "pipe:1",
        timeout_seconds=timeout_seconds,
        max_bytes=max_bytes,
    )


def pcm_duration_ms(pcm: bytes, sample_rate: int) -> int:
    """Длительность mono s16le PCM в миллисекундах."""
    return (len(pcm) // 2) * 1000 // sample_rate


def rms_envelope_from_pcm(pcm: bytes, bar_count: int) -> list[int]:
    """RMS-огибающая mono s16le PCM → ``bar_count`` значений, нормализованных 0–100.

    Массив ``array('h')`` интерпретирует s16le как little-endian на LE-хостах
    (x86-64/ARM64), что соответствует выводу ffmpeg. Собирает sum-of-squares и
    счётчик по барам за один проход без материализации списка всех сэмплов.
    """
    sample_count = len(pcm) // 2
    if sample_count == 0 or bar_count <= 0:
        return []
    bar_count = min(bar_count, sample_count)
    sums = [0] * bar_count
    counts = [0] * bar_count

    samples = array.array("h")
    samples.frombytes(pcm[: sample_count * 2])
    for index, value in enumerate(samples):
        bar = (index * bar_count) // sample_count
        if bar >= bar_count:
            bar = bar_count - 1
        sums[bar] += value * value
        counts[bar] += 1

    rms = [int(sqrt(sums[i] / counts[i])) if counts[i] else 0 for i in range(bar_count)]
    peak = max(rms)
    if peak <= 0:
        return [0] * bar_count
    return [round(value * 100 / peak) for value in rms]


async def extract_audio_meta(
    path: str,
    *,
    ffmpeg_path: str,
    ffprobe_path: str,
    timeout_seconds: float,
    sample_rate: int,
    bar_count: int,
) -> tuple[int, list[int] | None]:
    """Длительность (мс) и waveform из одного ffmpeg-декода.

    Длительность считается из PCM; ffprobe — только как fallback, если PCM был
    обрезан потолком (очень длинные записи). Waveform — ``None`` при пустом PCM.
    """
    pcm, truncated = await decode_mono_pcm(
        path,
        ffmpeg_path=ffmpeg_path,
        sample_rate=sample_rate,
        timeout_seconds=timeout_seconds,
    )
    if truncated:
        duration_ms = await probe_duration_ms(
            path, ffprobe_path=ffprobe_path, timeout_seconds=timeout_seconds
        )
    else:
        duration_ms = pcm_duration_ms(pcm, sample_rate)
    waveform = rms_envelope_from_pcm(pcm, bar_count) if pcm else None
    return duration_ms, waveform
