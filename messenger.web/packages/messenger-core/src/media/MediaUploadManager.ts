import {
  HttpError,
  xhrRequest,
  type HttpClient,
} from "../transport/httpClient.js";
import type { LocalMediaMeta, MediaPresentation } from "../content/blocks.js";

export type MediaUploadStatus =
  "pending" | "uploading" | "completing" | "scanning" | "ready" | "failed";

export interface ReadyMediaAsset {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  status: "ready";
  meta?:
    | { type: "image" | "video"; width: number; height: number }
    | { type: "audio"; durationMs: number; waveform: number[] };
}

export interface MediaUploadJob {
  id: string;
  file: File;
  conversationId: string;
  status: MediaUploadStatus;
  progress: number;
  uploadId?: string;
  assetId?: string;
  error?: string;
  retryable?: boolean;
  uploaded?: boolean;
  /** Желаемое представление media block (голосовое сообщение и т.п.). */
  presentation?: MediaPresentation;
  /** Ссылка на запись в IndexedDB для offline-возобновления голосовой записи. */
  voiceUploadId?: string;
  /** Предварительная загрузка в открытом диалоге вложений (ещё не привязана к сообщению/черновику). */
  staged?: boolean;
  sendAsMessage?: boolean;
  clientMessageId?: string;
  localMeta?: LocalMediaMeta;
  threadId?: string;
}

export interface MediaUploadEnqueueOptions {
  id?: string;
  presentation?: MediaPresentation;
  voiceUploadId?: string;
  staged?: boolean;
  sendAsMessage?: boolean;
  clientMessageId?: string;
  localMeta?: LocalMediaMeta;
  threadId?: string;
}

interface CreateUploadSessionResponse {
  uploadId: string;
  uploadUrl: string;
  asset: { id: string; status: string };
  expiresIn: number;
}

interface CompleteUploadResponse {
  id: string;
  status: string;
  filename?: string;
  contentType?: string;
  size?: number;
  meta?: ReadyMediaAsset["meta"] | null;
}

const inlineTypes = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "application/pdf",
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "audio/mpeg",
  "audio/ogg",
  "audio/webm",
  "audio/wav",
]);

export function getInlineMediaPresentation(
  contentType: string,
): "image" | "video" | undefined {
  const type = contentType.split(";", 1)[0] ?? "";
  if (!inlineTypes.has(type)) return undefined;
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  return undefined;
}

const uploadTimeoutMs = 180_000;
const readyPollIntervalMs = 200;
const readyPollTimeoutMs = 60_000;

export class MediaUploadManager {
  private jobs = new Map<string, MediaUploadJob>();
  private controllers = new Map<string, AbortController>();
  private previewUrls = new Map<string, string>();
  private readyAssets = new Map<string, ReadyMediaAsset>();
  private listeners = new Set<() => void>();

  constructor(
    private readonly http: HttpClient,
    private readonly saveReady?: (job: MediaUploadJob) => Promise<void>,
    private readonly signal?: AbortSignal,
    private readonly onJobFailed?: (job: MediaUploadJob) => Promise<void>,
  ) {
    this.signal?.addEventListener(
      "abort",
      () => {
        for (const controller of this.controllers.values()) {
          controller.abort(this.signal?.reason);
        }
        this.controllers.clear();
        const uniqueUrls = new Set(this.previewUrls.values());
        this.previewUrls.clear();
        for (const url of uniqueUrls) {
          revokeObjectUrlSafe(url);
        }
      },
      { once: true },
    );
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getJobs(): MediaUploadJob[] {
    return [...this.jobs.values()];
  }

  getJob(id: string): MediaUploadJob | undefined {
    return this.jobs.get(id);
  }

  getPreviewUrl(idOrAssetId: string): string | undefined {
    const cached = this.previewUrls.get(idOrAssetId);
    if (cached) return cached;
    const job = this.jobs.get(idOrAssetId);
    if (!job) return undefined;
    const created = createObjectUrlSafe(job.file);
    if (created) {
      this.previewUrls.set(job.id, created);
      if (job.assetId) this.previewUrls.set(job.assetId, created);
    }
    return created;
  }

  getReadyAsset(assetId: string): ReadyMediaAsset | undefined {
    return this.readyAssets.get(assetId);
  }

  dismiss(id: string): void {
    this.controllers.delete(id);
    this.jobs.delete(id);
    this.notify();
  }

  cancel(id: string): void {
    const job = this.jobs.get(id);
    const controller = this.controllers.get(id);
    this.controllers.delete(id);
    this.jobs.delete(id);
    controller?.abort();

    const preview = this.previewUrls.get(id);
    this.previewUrls.delete(id);
    if (preview) {
      if (job?.assetId && !this.readyAssets.has(job.assetId)) {
        this.previewUrls.delete(job.assetId);
      }
      const stillReferenced = [...this.previewUrls.values()].includes(preview);
      if (!stillReferenced) {
        revokeObjectUrlSafe(preview);
      }
    }

    if (
      job?.uploadId &&
      job.status !== "ready" &&
      job.status !== "scanning" &&
      !this.signal?.aborted
    ) {
      void this.http
        .request<void>(`/v1/media/uploads/${job.uploadId}`, { method: "DELETE" })
        .catch(() => undefined);
    }
    this.notify();
  }

  retry(id: string): void {
    const job = this.jobs.get(id);
    if (job?.status !== "failed" || !job.retryable) return;
    job.error = undefined;
    void this.runUpload(id);
  }

  attachToMessage(
    id: string,
    input: {
      clientMessageId: string;
      presentation?: MediaPresentation;
      localMeta?: LocalMediaMeta;
    },
  ): MediaUploadJob | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    job.staged = false;
    job.sendAsMessage = true;
    job.clientMessageId = input.clientMessageId;
    job.presentation = input.presentation;
    if (input.localMeta) job.localMeta = input.localMeta;
    if (job.assetId && this.readyAssets.has(job.assetId) && input.localMeta) {
      const existing = this.readyAssets.get(job.assetId)!;
      this.readyAssets.set(job.assetId, {
        ...existing,
        meta: existing.meta ?? buildAssetMetaFromLocal(input.localMeta),
      });
    }
    if (job.status === "ready" && job.assetId) {
      void this.saveReady?.(job).finally(() => this.notify());
    } else if (job.status === "failed") {
      if (job.retryable) {
        this.retry(id);
      } else {
        void this.onJobFailed?.(job).finally(() => this.notify());
      }
    } else {
      this.notify();
    }
    return job;
  }

  async enqueue(
    file: File,
    conversationId: string,
    options: MediaUploadEnqueueOptions = {},
  ): Promise<string> {
    if (options.id) {
      const existingById = this.jobs.get(options.id);
      if (existingById) {
        if (options.clientMessageId) {
          existingById.clientMessageId = options.clientMessageId;
          existingById.sendAsMessage = true;
          existingById.staged = false;
        }
        if (options.localMeta) existingById.localMeta = options.localMeta;
        if (existingById.status === "failed" && existingById.retryable) {
          this.retry(existingById.id);
        }
        return existingById.id;
      }
    }
    if (options.voiceUploadId) {
      const existing = [...this.jobs.values()].find(
        (job) => job.voiceUploadId === options.voiceUploadId,
      );
      if (existing) {
        if (existing.status === "failed" && existing.retryable) this.retry(existing.id);
        return existing.id;
      }
    }
    const id = options.id ?? crypto.randomUUID();
    const job: MediaUploadJob = {
      id,
      file,
      conversationId,
      status: "pending",
      progress: 0,
      threadId: options.threadId,
      ...(options.presentation ? { presentation: options.presentation } : {}),
      ...(options.voiceUploadId ? { voiceUploadId: options.voiceUploadId } : {}),
      ...(options.staged ? { staged: true } : {}),
      ...(options.sendAsMessage ? { sendAsMessage: true } : {}),
      ...(options.clientMessageId ? { clientMessageId: options.clientMessageId } : {}),
      ...(options.localMeta ? { localMeta: options.localMeta } : {}),
    };
    this.jobs.set(id, job);
    const preview = createObjectUrlSafe(file);
    if (preview) {
      this.previewUrls.set(id, preview);
    }
    this.notify();
    void this.runUpload(id);
    return id;
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private async runUpload(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;

    this.controllers.get(id)?.abort();
    const controller = new AbortController();
    this.controllers.set(id, controller);
    const jobSignal = this.signal
      ? AbortSignal.any([this.signal, controller.signal])
      : controller.signal;

    job.status = job.uploaded ? "completing" : "uploading";
    if (!job.uploaded) job.progress = Math.max(job.progress, 2);
    this.notify();

    const reportBytes = (loaded: number, total: number) => {
      if (this.jobs.get(id) !== job || jobSignal.aborted) return;
      const denom = total > 0 ? total : job.file.size;
      const fraction = denom > 0 ? Math.min(1, loaded / denom) : 0;
      const next = Math.max(2, Math.min(88, Math.round(fraction * 88)));
      if (next !== job.progress) {
        job.progress = next;
        this.notify();
      }
    };

    try {
      const declaredType = job.file.type.split(";", 1)[0] ?? "";
      const contentType =
        inlineTypes.has(declaredType) ||
        (job.presentation === "voice" && declaredType === "audio/mp4")
          ? declaredType
          : "application/octet-stream";

      if (!job.uploaded) {
        const payload = {
          filename: job.file.name,
          contentType,
          size: job.file.size,
          target: {
            type: "message",
            conversationId: job.conversationId,
          },
        };
        const session =
          typeof this.http.request === "function"
            ? await this.http.request<CreateUploadSessionResponse>(
                `/v1/media/uploads`,
                {
                  method: "POST",
                  signal: jobSignal,
                  json: payload,
                },
              )
            : await this.http.post<CreateUploadSessionResponse>(
                `/v1/media/uploads`,
                payload,
              );

        job.uploadId = session.uploadId;
        job.assetId = session.asset.id;
        const preview = this.previewUrls.get(job.id);
        if (preview) this.previewUrls.set(session.asset.id, preview);
        this.notify();

        let uploaded = false;
        try {
          const timeout = AbortSignal.timeout(uploadTimeoutMs);
          const signal = AbortSignal.any([jobSignal, timeout]);
          if (typeof XMLHttpRequest !== "undefined") {
            const res = await xhrRequest(session.uploadUrl, {
              method: "PUT",
              headers: { "Content-Type": contentType },
              body: job.file,
              signal,
              onUploadProgress: reportBytes,
            });
            uploaded = res.status >= 200 && res.status < 300;
          } else {
            uploaded = (
              await fetch(session.uploadUrl, {
                method: "PUT",
                body: job.file,
                signal,
                headers: { "Content-Type": contentType },
              })
            ).ok;
          }
        } catch {
          jobSignal.throwIfAborted();
        }
        if (!uploaded) {
          job.progress = 2;
          this.notify();
          await this.http.request<void>(
            `/v1/media/uploads/${session.uploadId}/content`,
            {
              method: "PUT",
              body: job.file,
              signal: jobSignal,
              headers: { "Content-Type": contentType },
              timeoutMs: uploadTimeoutMs,
              onUploadProgress: reportBytes,
            },
          );
        }
        job.uploaded = true;
      }

      job.status = "completing";
      job.progress = 90;
      this.notify();

      let completed =
        typeof this.http.request === "function"
          ? await this.http.request<CompleteUploadResponse>(
              `/v1/media/uploads/${job.uploadId}/complete`,
              { method: "POST", signal: jobSignal },
            )
          : await this.http.post<CompleteUploadResponse>(
              `/v1/media/uploads/${job.uploadId}/complete`,
            );
      if (["uploaded", "scanning"].includes(completed.status)) {
        job.status = "scanning";
        job.progress = 95;
        this.notify();
      }
      const readyPollStarted = Date.now();
      while (
        ["uploaded", "scanning"].includes(completed.status) &&
        Date.now() - readyPollStarted < readyPollTimeoutMs
      ) {
        await new Promise((resolve) => setTimeout(resolve, readyPollIntervalMs));
        jobSignal.throwIfAborted();
        completed =
          typeof this.http.request === "function"
            ? await this.http.request<CompleteUploadResponse>(
                `/v1/media/${completed.id}`,
                { method: "GET", signal: jobSignal },
              )
            : await this.http.get<CompleteUploadResponse>(
                `/v1/media/${completed.id}`,
              );
      }
      if (completed.status === "rejected" || completed.status === "deleted") {
        job.status = "failed";
        job.retryable = false;
        job.error =
          completed.status === "rejected"
            ? "Файл отклонён при проверке"
            : "Файл недоступен";
        if (!job.staged) {
          await this.onJobFailed?.(job);
        }
        this.notify();
        return;
      }
      if (completed.status !== "ready")
        throw new Error("Не удалось дождаться проверки файла");
      jobSignal.throwIfAborted();

      const preview = this.previewUrls.get(job.id);
      if (preview) {
        this.previewUrls.set(completed.id, preview);
      }
      this.readyAssets.set(completed.id, {
        id: completed.id,
        filename: completed.filename ?? job.localMeta?.filename ?? job.file.name,
        contentType:
          completed.contentType ??
          (contentType !== "application/octet-stream"
            ? contentType
            : job.localMeta?.contentType || job.file.type || contentType),
        size: completed.size ?? job.localMeta?.size ?? job.file.size,
        status: "ready",
        meta:
          completed.meta ??
          (job.localMeta ? buildAssetMetaFromLocal(job.localMeta) : undefined),
      });

      job.progress = 100;
      job.assetId = completed.id;
      job.status = "ready";

      if (!job.staged) {
        await this.saveReady?.(job);
      }
    } catch (error) {
      if (jobSignal.aborted || this.jobs.get(id) !== job) return;
      job.status = "failed";
      const status = error instanceof HttpError ? error.status : null;
      const details = error instanceof HttpError ? error.body : undefined;
      const unsupportedRecording =
        job.presentation === "voice" &&
        status === 422 &&
        details !== null &&
        typeof details === "object" &&
        "errorCode" in details &&
        details.errorCode === "media_policy_violation" &&
        "message" in details &&
        typeof details.message === "string" &&
        details.message.startsWith("Content type ");
      job.retryable =
        unsupportedRecording || !status || status === 429 || status >= 500;
      job.error = unsupportedRecording
        ? "Сервер пока не поддерживает формат этой записи"
        : status === 403 || status === 404
          ? "Файл или беседа недоступны"
          : status === 413
            ? "Размер файла превышает лимит"
            : job.uploaded
              ? "Не удалось завершить проверку файла"
              : "Не удалось загрузить файл";
      if (!job.staged) {
        await this.onJobFailed?.(job);
      }
    } finally {
      if (this.controllers.get(id) === controller) {
        this.controllers.delete(id);
      }
    }

    if (this.jobs.get(id) === job && !jobSignal.aborted) {
      this.notify();
    }
  }
}

function buildAssetMetaFromLocal(
  local: LocalMediaMeta,
): ReadyMediaAsset["meta"] | undefined {
  if (local.durationMs !== undefined || local.waveform) {
    return {
      type: "audio",
      durationMs: local.durationMs ?? 0,
      waveform: local.waveform ?? [],
    };
  }
  if (local.width && local.height) {
    return {
      type: local.contentType.startsWith("video/") ? "video" : "image",
      width: local.width,
      height: local.height,
    };
  }
  return undefined;
}

function createObjectUrlSafe(blob: Blob): string | undefined {
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    try {
      return URL.createObjectURL(blob);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function revokeObjectUrlSafe(url: string): void {
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore invalid object URLs.
    }
  }
}
