import {
  getInlineMediaPresentation,
  type Draft,
  type MediaUploadManager,
} from "@dio/messenger-core";
import { Button, Icon, IconButton } from "@dio/messenger-ui";
import { type ClipboardEventHandler, useEffect, useId, useRef, useState } from "react";
import { ScheduleButton, type ScheduleRequest } from "./ScheduleDialog.js";
import styles from "./AttachmentDialog.module.css";

type Attachment = NonNullable<Draft["attachments"]>[number];
export type FileDimensions = { width: number; height: number };

export function AttachmentDialog({
  media,
  files,
  stagedUploadIds,
  saved,
  caption,
  selectionError,
  onCaptionChange,
  onFileSelection,
  onPaste,
  onRemoveFile,
  onRemoveSaved,
  onCancel,
  onSend,
  onSchedule,
}: {
  media: MediaUploadManager;
  files: File[];
  stagedUploadIds: ReadonlyMap<File, string>;
  saved: Attachment[];
  caption: string;
  selectionError: string | null;
  onCaptionChange: (caption: string) => void;
  onFileSelection: (input: HTMLInputElement) => void;
  onPaste: ClipboardEventHandler<HTMLTextAreaElement>;
  onRemoveFile: (file: File) => void;
  onRemoveSaved: (attachment: Attachment) => void;
  onCancel: () => void;
  onSchedule: (asDocument: boolean, request: ScheduleRequest) => Promise<boolean>;
  onSend: (options: {
    asDocument: boolean;
    dimensions: ReadonlyMap<File, FileDimensions>;
  }) => Promise<boolean>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const captionInput = useRef<HTMLTextAreaElement>(null);
  const dimensions = useRef(new Map<File, FileDimensions>());
  const [source, setSource] = useState<{ file: File; url: string }>();
  const [asDocument, setAsDocument] = useState(false);
  const [error, setError] = useState<string>();
  const [blockedError, setBlockedError] = useState<string>();
  const sendLock = useRef(false);
  const [scheduleNotice, setScheduleNotice] = useState<string>();
  const titleId = useId();
  const captionId = useId();
  const visualFiles = files.filter((file) => getInlineMediaPresentation(file.type));
  const onlyFile = files.length === 1 && !saved.length ? files[0] : undefined;
  const preview =
    !asDocument && onlyFile && getInlineMediaPresentation(onlyFile.type)
      ? onlyFile
      : undefined;
  const title =
    onlyFile && visualFiles.length
      ? getInlineMediaPresentation(onlyFile.type) === "video"
        ? "Отправить видео"
        : "Отправить изображение"
      : "Отправить вложения";

  useEffect(() => {
    dialog.current?.showModal();
    captionInput.current?.focus();
    captionInput.current?.setSelectionRange(
      captionInput.current.value.length,
      captionInput.current.value.length,
    );
  }, []);

  useEffect(() => {
    if (!preview) return;
    const url = URL.createObjectURL(preview);
    setSource({ file: preview, url });
    return () => URL.revokeObjectURL(url);
  }, [preview]);

  useEffect(() => {
    const checkStaged = () => {
      let nextBlocked: string | undefined;
      let notice: string | undefined;
      for (const file of files) {
        const jobId = stagedUploadIds.get(file);
        const job = jobId ? media.getJob(jobId) : undefined;
        if (job?.status === "failed") {
          notice = `${file.name} · ${job.error ?? "Ошибка загрузки"}. Удалите файл и добавьте его заново.`;
          if (!job.retryable) {
            nextBlocked = notice;
            break;
          }
        } else if (job?.status !== "ready") {
          notice ??= "Загрузка и проверка вложений…";
        }
      }
      setScheduleNotice(notice);
      setBlockedError(nextBlocked);
    };
    checkStaged();
    return media.subscribe(checkStaged);
  }, [files, stagedUploadIds, media]);

  function recordDimensions(file: File, width: number, height: number) {
    if (width > 0 && height > 0) {
      dimensions.current.set(file, { width, height });
    }
  }

  function remove(file: File) {
    dimensions.current.delete(file);
    setError(undefined);
    onRemoveFile(file);
  }

  function cancel() {
    if (sendLock.current) return;
    onCancel();
  }

  async function send(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sendLock.current || blockedError || (!files.length && !saved.length)) {
      return;
    }
    sendLock.current = true;
    setError(undefined);
    try {
      const ok = await onSend({
        asDocument,
        dimensions: new Map(dimensions.current),
      });
      if (!ok) {
        setError("Не удалось сохранить сообщение для отправки. Повторите отправку.");
      }
    } catch {
      setError("Не удалось подготовить вложения. Повторите отправку.");
    } finally {
      sendLock.current = false;
    }
  }

  const alertMessage = blockedError ?? error ?? selectionError;

  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        cancel();
      }}
    >
      <form className={styles.form} onSubmit={(event) => void send(event)}>
        <input
          ref={fileInput}
          type="file"
          hidden
          multiple
          onChange={(event) => onFileSelection(event.currentTarget)}
        />
        <header className={styles.header}>
          <h2 id={titleId}>{title}</h2>
          <IconButton icon="close" label="Закрыть" size="sm" onClick={cancel} />
        </header>
        {preview ? (
          <div className={styles.preview}>
            {source?.file === preview ? (
              getInlineMediaPresentation(preview.type) === "video" ? (
                <video
                  controls
                  playsInline
                  preload="metadata"
                  src={source.url}
                  onLoadedMetadata={(event) =>
                    recordDimensions(
                      preview,
                      event.currentTarget.videoWidth,
                      event.currentTarget.videoHeight,
                    )
                  }
                />
              ) : (
                <img
                  src={source.url}
                  alt={preview.name}
                  data-png={preview.type === "image/png" || undefined}
                  onLoad={(event) =>
                    recordDimensions(
                      preview,
                      event.currentTarget.naturalWidth,
                      event.currentTarget.naturalHeight,
                    )
                  }
                />
              )
            ) : null}
          </div>
        ) : null}
        {!preview ? (
          <ul className={styles.files}>
            {files.map((file, index) => (
              <li key={index} className={styles.file}>
                <FileThumbnail
                  file={file}
                  onDimensions={(w, h) => recordDimensions(file, w, h)}
                />
                <span className={styles.fileName}>
                  <strong>{file.name}</strong>
                  <small>{formatSize(file.size)}</small>
                </span>
                <IconButton
                  icon="close"
                  label={`Убрать ${file.name}`}
                  size="sm"
                  onClick={() => remove(file)}
                />
              </li>
            ))}
            {saved.map((attachment, index) => (
              <li key={`saved-${index}`} className={styles.file}>
                <span className={styles.fileIcon}>
                  <Icon name="file" size={21} />
                </span>
                <strong className={styles.fileName}>{attachment.label}</strong>
                <IconButton
                  icon="close"
                  label={`Убрать ${attachment.label}`}
                  size="sm"
                  onClick={() => onRemoveSaved(attachment)}
                />
              </li>
            ))}
          </ul>
        ) : null}
        {preview ? (
          <div className={styles.previewName}>
            <span>
              {preview.name} · {formatSize(preview.size)}
            </span>
            <IconButton
              icon="close"
              label={`Убрать ${preview.name}`}
              size="sm"
              onClick={() => remove(preview)}
            />
          </div>
        ) : null}
        {visualFiles.length ? (
          <label className={styles.option}>
            <input
              type="checkbox"
              checked={asDocument}
              onChange={(event) => setAsDocument(event.target.checked)}
            />
            Отправить как {visualFiles.length > 1 ? "файлы" : "файл"}
          </label>
        ) : null}
        <div className={styles.caption}>
          <label htmlFor={captionId}>Подпись</label>
          <textarea
            id={captionId}
            ref={captionInput}
            value={caption}
            placeholder="Добавить подпись…"
            rows={2}
            onChange={(event) => onCaptionChange(event.target.value)}
            onPaste={onPaste}
            onKeyDown={(event) => {
              if (
                event.key !== "Enter" ||
                event.shiftKey ||
                event.nativeEvent.isComposing
              )
                return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }}
          />
        </div>
        {alertMessage ? (
          <p className={styles.note} role="alert">
            {alertMessage}
          </p>
        ) : null}
        <footer className={styles.actions}>
          <Button variant="ghost" onClick={() => fileInput.current?.click()}>
            <Icon name="attach" size={16} /> Добавить
          </Button>
          <Button variant="secondary" onClick={cancel}>
            Отмена
          </Button>
          <ScheduleButton
            disabled={!!blockedError || !(files.length || saved.length)}
            notice={scheduleNotice}
            onSchedule={(request) => onSchedule(asDocument, request)}
          />
          <Button
            type="submit"
            disabled={!!blockedError || !(files.length || saved.length)}
          >
            Отправить
          </Button>
        </footer>
      </form>
    </dialog>
  );
}

function FileThumbnail({
  file,
  onDimensions,
}: {
  file: File;
  onDimensions: (width: number, height: number) => void;
}) {
  const [source, setSource] = useState<string>();
  useEffect(() => {
    if (getInlineMediaPresentation(file.type) !== "image") return;
    const url = URL.createObjectURL(file);
    setSource(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  return (
    <span className={styles.fileIcon}>
      {source && getInlineMediaPresentation(file.type) === "image" ? (
        <img
          src={source}
          alt=""
          data-png={file.type === "image/png" || undefined}
          onLoad={(event) =>
            onDimensions(
              event.currentTarget.naturalWidth,
              event.currentTarget.naturalHeight,
            )
          }
        />
      ) : (
        <Icon name="file" size={21} />
      )}
    </span>
  );
}

function formatSize(bytes: number): string {
  const divisor = bytes >= 1024 * 1024 ? 1024 * 1024 : bytes >= 1024 ? 1024 : 1;
  const unit = divisor === 1 ? "Б" : divisor === 1024 ? "КБ" : "МБ";
  return `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 }).format(bytes / divisor)} ${unit}`;
}
