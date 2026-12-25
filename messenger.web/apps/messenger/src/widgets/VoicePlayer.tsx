import type { LocalMediaMeta } from "@dio/messenger-core";
import { Icon } from "@dio/messenger-ui";
import { useEffect, useRef, useState } from "react";
import { useRuntime } from "../app/providers/RuntimeProvider.js";
import { AudioWaveform } from "./AudioWaveform.js";
import { formatVoiceTime } from "./formatVoiceTime.js";
import { useMediaSource } from "./useMediaSource.js";
import styles from "./VoicePlayer.module.css";

const RATES = [1, 1.5, 2] as const;

export interface VoiceUploadUiState {
  uploading: boolean;
  progress: number;
  failed?: boolean;
  retryable?: boolean;
  localUrl?: string;
  onCancel?: () => void;
  onRetry?: () => void;
}

export function VoicePlayer({
  assetId,
  localMeta,
  uploadState,
}: {
  assetId: string;
  localMeta?: LocalMediaMeta;
  uploadState?: VoiceUploadUiState;
}) {
  const { http, media } = useRuntime();
  const { metadata } = useMediaSource(assetId);
  const asset = metadata.data;
  const meta = asset?.meta && asset.meta.type === "audio" ? asset.meta : null;
  const durationMs = meta?.durationMs ?? localMeta?.durationMs ?? 0;
  const waveform = meta?.waveform?.length ? meta.waveform : (localMeta?.waveform ?? []);

  const [playing, setPlaying] = useState(false);
  const [timeMs, setTimeMs] = useState(0);
  const [rate, setRate] = useState<(typeof RATES)[number]>(1);
  const [loadError, setLoadError] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const ownedObjectUrl = useRef<string | null>(null);
  const assignedSrc = useRef<string | null>(null);
  const loading = useRef<AbortController | null>(null);
  const pendingSeek = useRef(0);

  useEffect(
    () => () => {
      loading.current?.abort();
      const audio = audioRef.current;
      if (audio) {
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
      }
      if (ownedObjectUrl.current) URL.revokeObjectURL(ownedObjectUrl.current);
      ownedObjectUrl.current = null;
      assignedSrc.current = null;
    },
    [],
  );

  async function loadSource(audio: HTMLAudioElement): Promise<boolean> {
    if (assignedSrc.current) return true;
    const cachedUrl =
      uploadState?.localUrl ?? (assetId ? media?.getPreviewUrl(assetId) : undefined);
    if (cachedUrl) {
      assignedSrc.current = cachedUrl;
      audio.src = cachedUrl;
      audio.currentTime = pendingSeek.current;
      return true;
    }
    if (!http || !assetId || loading.current) return false;
    const controller = new AbortController();
    loading.current = controller;
    try {
      const blob = await http.request<Blob>(`/v1/media/${assetId}/content`, {
        responseType: "blob",
        timeoutMs: 90_000,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return false;
      ownedObjectUrl.current = URL.createObjectURL(blob);
      assignedSrc.current = ownedObjectUrl.current;
      audio.src = ownedObjectUrl.current;
      audio.currentTime = pendingSeek.current;
      return true;
    } catch {
      if (!controller.signal.aborted) setLoadError(true);
      return false;
    } finally {
      loading.current = null;
    }
  }

  async function togglePlay(): Promise<void> {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      audio.pause();
      return;
    }
    if (!(await loadSource(audio))) return;
    audio.playbackRate = rate;
    try {
      await audio.play();
    } catch {
      setPlaying(false);
    }
  }

  function cycleRate(): void {
    const index = RATES.indexOf(rate);
    const next = RATES[(index + 1) % RATES.length]!;
    setRate(next);
    if (audioRef.current) audioRef.current.playbackRate = next;
  }

  function seek(fraction: number): void {
    const audio = audioRef.current;
    if (!audio || !durationMs || uploadState?.uploading) return;
    pendingSeek.current = fraction * (durationMs / 1000);
    if (assignedSrc.current) audio.currentTime = pendingSeek.current;
    setTimeMs(fraction * durationMs);
  }

  const isUploading = !!uploadState?.uploading;
  const isFailed = !!uploadState?.failed;
  const circumference = 2 * Math.PI * 14;
  const progressFraction = Math.max(0.08, Math.min(0.95, (uploadState?.progress ?? 0) / 100));

  return (
    <div className={styles.player}>
      <audio
        ref={audioRef}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(event) => setTimeMs(event.currentTarget.currentTime * 1000)}
        preload="none"
      />
      {isUploading ? (
        <button
          type="button"
          className={styles.playButton}
          aria-label="Отменить отправку"
          title={`Загрузка ${uploadState?.progress ?? 0}% · Отменить`}
          onClick={() => uploadState?.onCancel?.()}
        >
          <svg className={styles.progressRing} viewBox="0 0 34 34" aria-hidden="true">
            <circle
              cx="17"
              cy="17"
              r="14"
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.2"
              strokeWidth="2.2"
            />
            <circle
              cx="17"
              cy="17"
              r="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={circumference * (1 - progressFraction)}
            />
          </svg>
          <Icon name="close" size={14} />
        </button>
      ) : isFailed ? (
        <button
          type="button"
          className={styles.playButton}
          aria-label={uploadState?.retryable ? "Повторить отправку" : "Удалить сообщение"}
          title={uploadState?.retryable ? "Повторить отправку" : "Удалить сообщение"}
          onClick={() =>
            uploadState?.retryable
              ? uploadState.onRetry?.()
              : uploadState?.onCancel?.()
          }
        >
          <Icon name={uploadState?.retryable ? "clock" : "close"} size={16} />
        </button>
      ) : (
        <button
          type="button"
          className={styles.playButton}
          aria-label={playing ? "Пауза" : "Воспроизвести"}
          onClick={() => void togglePlay()}
          disabled={loadError}
        >
          <Icon name={playing ? "pause" : "play"} size={18} />
        </button>
      )}
      <AudioWaveform
        samples={waveform}
        progress={
          isUploading
            ? (uploadState?.progress ?? 0) / 100
            : durationMs
              ? timeMs / durationMs
              : 0
        }
        interactive={!isUploading && !isFailed}
        onSeek={seek}
      />
      <span className={styles.time}>
        {isUploading
          ? formatVoiceTime(Math.round(durationMs / 1000))
          : `${formatVoiceTime(timeMs / 1000)} / ${formatVoiceTime(Math.round(durationMs / 1000))}`}
      </span>
      {!isUploading && !isFailed ? (
        <button
          type="button"
          className={styles.rate}
          onClick={cycleRate}
          aria-label="Скорость"
        >
          {rate}×
        </button>
      ) : null}
    </div>
  );
}
