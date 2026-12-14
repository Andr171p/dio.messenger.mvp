import { Icon } from "@dio/messenger-ui";
import { useRuntime } from "../app/providers/RuntimeProvider.js";
import {
  getPendingMediaBlob,
  HttpError,
  type LocalMediaMeta,
  type MediaPresentation,
  type MediaUploadJob,
  type components,
} from "@dio/messenger-core";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
} from "react";
import { requiresMediaProxy, useMediaSource } from "./useMediaSource.js";
import { VoicePlayer } from "./VoicePlayer.js";
import styles from "./MessageTimeline.module.css";

type PreviewFile = Pick<
  components["schemas"]["MediaAssetDTO"],
  "filename" | "contentType"
>;
type MediaDimensions = { width: number; height: number };

export function MessageMedia({
  assetId,
  presentation,
  localUploadId,
  localMeta,
  messageFailed,
  messageError,
  onCancelUpload,
  onRetryUpload,
  onPreview,
}: {
  assetId: string;
  presentation?: MediaPresentation;
  localUploadId?: string;
  localMeta?: LocalMediaMeta;
  messageFailed?: boolean;
  messageError?: string;
  onCancelUpload?: () => void;
  onRetryUpload?: () => void;
  onPreview: (asset: PreviewFile) => void;
}) {
  const { http, media, db, accountKey } = useRuntime();
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState("");
  const [failedSource, setFailedSource] = useState<string>();
  const [naturalSize, setNaturalSize] = useState<MediaDimensions>();
  const [persistedPreview, setPersistedPreview] = useState<string>();
  const [uploadJob, setUploadJob] = useState<MediaUploadJob | undefined>(() =>
    localUploadId ? media?.getJob(localUploadId) : undefined,
  );
  const downloadObjectUrl = useRef<string | undefined>(undefined);
  const downloadRequest = useRef<AbortController | null>(null);
  const [download, setDownload] = useState<
    components["schemas"]["MediaAccessDTO"] | null
  >(null);

  const isPendingUpload = !assetId || !!localUploadId;

  useEffect(() => {
    if (!localUploadId || !media) {
      setUploadJob(undefined);
      return;
    }
    const syncJob = () => {
      const current = media.getJob(localUploadId);
      setUploadJob(current ? { ...current } : undefined);
    };
    syncJob();
    return media.subscribe(syncJob);
  }, [localUploadId, media]);

  const inMemoryPreview = localUploadId
    ? media?.getPreviewUrl(localUploadId)
    : assetId
      ? media?.getPreviewUrl(assetId)
      : undefined;

  useEffect(() => {
    if (!localUploadId || inMemoryPreview || !db || !accountKey) {
      setPersistedPreview(undefined);
      return;
    }
    let cancelled = false;
    let url: string | undefined;
    void getPendingMediaBlob(db, accountKey, localUploadId).then((blob) => {
      if (cancelled || !blob) return;
      url = URL.createObjectURL(blob);
      setPersistedPreview(url);
    });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [localUploadId, inMemoryPreview, db, accountKey]);

  const { metadata, source, sourceError } = useMediaSource(
    isPendingUpload ? "" : assetId,
    presentation === "file" || presentation === "voice" ? "metadata" : "visual",
  );
  const asset = metadata.data;

  useEffect(
    () => () => {
      downloadRequest.current?.abort();
      if (downloadObjectUrl.current) URL.revokeObjectURL(downloadObjectUrl.current);
    },
    [],
  );

  const localPreviewUrl = inMemoryPreview ?? persistedPreview;
  const uploadProgress = uploadJob?.progress ?? 0;
  const uploadFailed = uploadJob?.status === "failed" || (isPendingUpload && !!messageFailed);
  const uploadRetryable =
    uploadJob !== undefined ? !!uploadJob.retryable : !!localUploadId && !!persistedPreview;
  const uploadStatusText =
    uploadJob?.status === "scanning" || uploadJob?.status === "completing"
      ? "Проверка…"
      : formatUploadBytes(
          uploadProgress,
          localMeta?.size ?? uploadJob?.file.size ?? 0,
        );

  if (presentation === "voice") {
    return (
      <VoicePlayer
        assetId={isPendingUpload ? "" : assetId}
        localMeta={localMeta}
        uploadState={
          isPendingUpload
            ? {
                uploading: !uploadFailed,
                progress: uploadProgress,
                failed: uploadFailed,
                retryable: uploadRetryable,
                localUrl: localPreviewUrl,
                onCancel: onCancelUpload,
                onRetry: onRetryUpload,
              }
            : undefined
        }
      />
    );
  }

  if (isPendingUpload) {
    const filename = localMeta?.filename ?? uploadJob?.file.name ?? "Вложение";
    const contentType = localMeta?.contentType ?? uploadJob?.file.type ?? "";
    const totalBytes = localMeta?.size ?? uploadJob?.file.size ?? 0;
    const isVideo = contentType.startsWith("video/") || presentation === "video";
    const isImage = contentType.startsWith("image/") || presentation === "image";
    const isVisualPending = presentation !== "file" && (isVideo || isImage);

    if (isVisualPending) {
      const dimensions =
        localMeta?.width && localMeta?.height
          ? { width: localMeta.width, height: localMeta.height }
          : naturalSize;
      const ratio = dimensions ? dimensions.width / dimensions.height : 16 / 10;
      const frameStyle = {
        "--visual-width": dimensions
          ? `clamp(120px, min(${dimensions.width}px, calc(min(480px, 55dvh) * ${ratio})), 460px)`
          : "320px",
        aspectRatio: ratio,
      } as CSSProperties;
      const ringRadius = 20;
      const circumference = 2 * Math.PI * ringRadius;
      const arcFraction = Math.max(0.08, Math.min(0.95, uploadProgress / 100));

      return (
        <div className={styles.visualMedia} style={frameStyle}>
          <div
            className={styles.visualLink}
            data-png={contentType === "image/png" || undefined}
            role="status"
            aria-label={
              uploadFailed
                ? `${filename} · Ошибка отправки`
                : `${filename} · Загрузка ${uploadProgress}%`
            }
          >
            {localPreviewUrl ? (
              isVideo ? (
                <video
                  src={localPreviewUrl}
                  preload="metadata"
                  muted
                  playsInline
                  aria-hidden="true"
                  onLoadedMetadata={(event) => {
                    const { videoWidth, videoHeight } = event.currentTarget;
                    if (!dimensions && videoWidth && videoHeight) {
                      setNaturalSize({ width: videoWidth, height: videoHeight });
                    }
                  }}
                />
              ) : (
                <img
                  src={localPreviewUrl}
                  alt={filename}
                  width={dimensions?.width}
                  height={dimensions?.height}
                  onLoad={(event) => {
                    const { naturalWidth, naturalHeight } = event.currentTarget;
                    if (!dimensions && naturalWidth && naturalHeight) {
                      setNaturalSize({ width: naturalWidth, height: naturalHeight });
                    }
                  }}
                />
              )
            ) : (
              <span className={styles.visualPlaceholder}>{filename}</span>
            )}
            <span className={styles.uploadSizeBadge}>
              {uploadFailed
                ? (uploadJob?.error ?? messageError ?? "Ошибка загрузки")
                : uploadStatusText}
            </span>
            {uploadFailed ? (
              <div className={styles.uploadFailedOverlay}>
                {uploadRetryable && onRetryUpload ? (
                  <button
                    type="button"
                    className={styles.uploadFailedAction}
                    onClick={onRetryUpload}
                  >
                    Повторить
                  </button>
                ) : null}
                {onCancelUpload ? (
                  <button
                    type="button"
                    className={styles.uploadFailedAction}
                    aria-label="Отменить отправку"
                    onClick={onCancelUpload}
                  >
                    Удалить
                  </button>
                ) : null}
              </div>
            ) : (
              <button
                type="button"
                className={styles.uploadSpinnerButton}
                aria-label="Отменить отправку"
                title={`Загрузка ${uploadProgress}% · Отменить`}
                onClick={onCancelUpload}
              >
                <svg
                  className={styles.uploadProgressSvg}
                  viewBox="0 0 48 48"
                  aria-hidden="true"
                >
                  <circle
                    cx="24"
                    cy="24"
                    r={ringRadius}
                    fill="none"
                    stroke="currentColor"
                    strokeOpacity="0.24"
                    strokeWidth="2.5"
                  />
                  <circle
                    className={styles.uploadProgressArc}
                    cx="24"
                    cy="24"
                    r={ringRadius}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeDasharray={circumference}
                    strokeDashoffset={circumference * (1 - arcFraction)}
                  />
                </svg>
                <Icon name="close" size={18} />
              </button>
            )}
          </div>
        </div>
      );
    }

    const fileRingRadius = 18;
    const fileCircumference = 2 * Math.PI * fileRingRadius;
    const fileArcFraction = Math.max(0.08, Math.min(0.95, uploadProgress / 100));

    return (
      <div className={styles.fileUploadCard} role="status">
        {uploadFailed ? (
          <button
            type="button"
            className={styles.fileBadgeUpload}
            aria-label={uploadRetryable ? "Повторить отправку" : "Отменить отправку"}
            title={uploadRetryable ? "Повторить отправку" : "Удалить"}
            onClick={uploadRetryable ? onRetryUpload : onCancelUpload}
          >
            <Icon name={uploadRetryable ? "clock" : "close"} size={18} />
          </button>
        ) : (
          <button
            type="button"
            className={styles.fileBadgeUpload}
            aria-label="Отменить отправку"
            title={`Загрузка ${uploadProgress}% · Отменить`}
            onClick={onCancelUpload}
          >
            <svg
              className={styles.uploadProgressSvg}
              viewBox="0 0 42 42"
              aria-hidden="true"
            >
              <circle
                cx="21"
                cy="21"
                r={fileRingRadius}
                fill="none"
                stroke="currentColor"
                strokeOpacity="0.2"
                strokeWidth="2.2"
              />
              <circle
                className={styles.uploadProgressArc}
                cx="21"
                cy="21"
                r={fileRingRadius}
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeDasharray={fileCircumference}
                strokeDashoffset={fileCircumference * (1 - fileArcFraction)}
              />
            </svg>
            <Icon name="close" size={16} />
          </button>
        )}
        <span className={styles.fileDetails}>
          <strong>{filename}</strong>
          <small>
            {uploadFailed
              ? (uploadJob?.error ?? messageError ?? formatBytes(totalBytes))
              : uploadStatusText}
          </small>
        </span>
      </div>
    );
  }

  const canPreview =
    presentation !== "file" &&
    !!asset &&
    /^(image|audio|video)\//.test(asset.contentType);

  async function openFile(event: MouseEvent<HTMLButtonElement>) {
    if (!http || opening) return;
    const opener = event.currentTarget;
    const target = window.open("about:blank", "_blank");
    if (target) target.opener = null;
    const controller = new AbortController();
    downloadRequest.current = controller;
    setOpening(true);
    setOpenError("");
    setDownload(null);
    try {
      const signed = await http.request<components["schemas"]["MediaAccessDTO"]>(
        "/v1/media/" + assetId + "/access",
        {
          method: "POST",
          json: { role: "original" },
          signal: controller.signal,
        },
      );
      const url = new URL(signed.url);
      if (requiresMediaProxy(url)) {
        target?.close();
        const blob = await http.request<Blob>("/v1/media/" + assetId + "/content", {
          responseType: "blob",
          timeoutMs: 90_000,
          signal: controller.signal,
        });
        controller.signal.throwIfAborted();
        if (downloadObjectUrl.current) URL.revokeObjectURL(downloadObjectUrl.current);
        downloadObjectUrl.current = URL.createObjectURL(blob);
        setDownload({ ...signed, url: downloadObjectUrl.current });
        return;
      }
      if (
        url.protocol !== "https:" &&
        !(import.meta.env.DEV && url.protocol === "http:")
      ) {
        throw new Error("Invalid download URL");
      }
      if (target) target.location.replace(url.href);
      else setDownload(signed);
    } catch (error) {
      target?.close();
      if (controller.signal.aborted) return;
      setOpenError(
        error instanceof HttpError && [403, 404, 410].includes(error.status)
          ? "Нет доступа к файлу"
          : "Не удалось открыть файл. Повторите попытку.",
      );
      opener.focus({ preventScroll: true });
    } finally {
      downloadRequest.current = null;
      setOpening(false);
    }
  }

  if (metadata.isError || asset?.status === "rejected" || asset?.status === "deleted") {
    return <div className={styles.mediaPlaceholder}>Вложение недоступно</div>;
  }
  if (!asset || asset.status !== "ready") {
    return (
      <div className={styles.mediaPlaceholder} role="status">
        {asset?.filename ?? localMeta?.filename ?? "Вложение"} ·{" "}
        {asset ? "Проверяется" : "Загрузка…"}
      </div>
    );
  }

  const video = asset.contentType.startsWith("video/");
  const visual =
    canPreview &&
    (video || asset.contentType.startsWith("image/")) &&
    !sourceError &&
    (!source || failedSource !== source);
  if (visual) {
    const meta = asset.meta;
    // Early uploads reported 1 × 1 as a placeholder for every image.
    const dimensions =
      meta && "width" in meta && (meta.width > 1 || meta.height > 1)
        ? meta
        : localMeta?.width && localMeta?.height
          ? { width: localMeta.width, height: localMeta.height }
          : naturalSize;
    const ratio = dimensions ? dimensions.width / dimensions.height : 16 / 10;
    const frameStyle = {
      "--visual-width": dimensions
        ? `clamp(120px, min(${dimensions.width}px, calc(min(480px, 55dvh) * ${ratio})), 460px)`
        : "320px",
      aspectRatio: ratio,
    } as CSSProperties;
    const effectiveSource = source ?? localPreviewUrl;
    return (
      <div className={styles.visualMedia} style={frameStyle}>
        <button
          type="button"
          className={styles.visualLink}
          data-png={asset.contentType === "image/png" || undefined}
          aria-label={asset.filename}
          aria-haspopup="dialog"
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            onPreview(asset);
          }}
        >
          {effectiveSource ? (
            video ? (
              <video
                src={effectiveSource}
                preload="metadata"
                muted
                playsInline
                aria-hidden="true"
                onLoadedMetadata={(event) => {
                  const { videoWidth, videoHeight } = event.currentTarget;
                  if (!dimensions && videoWidth && videoHeight)
                    setNaturalSize({ width: videoWidth, height: videoHeight });
                }}
                onError={() => setFailedSource(effectiveSource)}
              />
            ) : (
              <img
                src={effectiveSource}
                alt={asset.filename}
                loading="lazy"
                width={dimensions?.width}
                height={dimensions?.height}
                onLoad={(event) => {
                  const { naturalWidth, naturalHeight } = event.currentTarget;
                  if (!dimensions && naturalWidth && naturalHeight)
                    setNaturalSize({ width: naturalWidth, height: naturalHeight });
                }}
                onError={() => setFailedSource(effectiveSource)}
              />
            )
          ) : (
            <span className={styles.visualPlaceholder}>{asset.filename}</span>
          )}
          {video ? (
            <span className={styles.videoPlay}>
              <Icon name="play" size={24} filled />
            </span>
          ) : null}
        </button>
      </div>
    );
  }

  return (
    <div>
      <button
        type="button"
        className={styles.mediaLink}
        disabled={opening}
        aria-haspopup={canPreview ? "dialog" : undefined}
        onClick={(event) => {
          if (canPreview) {
            event.currentTarget.focus({ preventScroll: true });
            onPreview(asset);
          } else void openFile(event);
        }}
      >
        <span className={styles.fileBadge}>
          <Icon name="file" size={22} />
        </span>
        <span className={styles.fileDetails}>
          <strong>{asset.filename}</strong>
          <small>{formatBytes(asset.size)}</small>
        </span>
      </button>
      {openError ? <p role="alert">{openError}</p> : null}
      {download && Date.parse(download.expiresAt) > Date.now() ? (
        <a
          href={download.url}
          target="_blank"
          rel="noopener noreferrer"
          download={download.url.startsWith("blob:") ? asset.filename : undefined}
        >
          {download.url.startsWith("blob:") ? "Скачать файл" : "Открыть файл"}
        </a>
      ) : null}
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  const divisor = bytes >= 1024 * 1024 ? 1024 * 1024 : 1024;
  const unit = divisor === 1024 ? "КБ" : "МБ";
  return `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 }).format(bytes / divisor)} ${unit}`;
}

function formatUploadBytes(progress: number, totalBytes: number): string {
  if (!totalBytes) return `Загрузка ${progress}%`;
  const loaded = Math.min(totalBytes, Math.round((totalBytes * progress) / 100));
  const divisor = totalBytes >= 1024 * 1024 ? 1024 * 1024 : totalBytes >= 1024 ? 1024 : 1;
  const unit = divisor === 1 ? "Б" : divisor === 1024 ? "КБ" : "МБ";
  const fmt = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });
  return `${fmt.format(loaded / divisor)} / ${fmt.format(totalBytes / divisor)} ${unit}`;
}
