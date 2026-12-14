import {
  hasPendingMediaBlocks,
  readMessageBlocks,
  toWireBlocks,
  type ContentBlock,
  type LocalMediaMeta,
  type MediaPresentation,
} from "../content/blocks.js";
import type { MediaUploadManager } from "../media/MediaUploadManager.js";
import type { AccountKey, PendingMediaUpload } from "../models/types.js";
import type { MessengerDatabase } from "../storage/database.js";

/** Лимит размера одного файла для offline-сохранения Blob в IndexedDB (100 МБ). */
export const MAX_PERSISTED_MEDIA_BYTES = 100 * 1024 * 1024;

export async function savePendingMediaUpload(
  db: MessengerDatabase,
  accountKey: AccountKey,
  input: {
    id: string;
    conversationId: string;
    threadId?: string;
    clientMessageId: string;
    blob: Blob;
    contentType: string;
    filename: string;
    presentation?: MediaPresentation;
    localMeta?: LocalMediaMeta;
  },
): Promise<boolean> {
  if (input.blob.size > MAX_PERSISTED_MEDIA_BYTES) {
    return false;
  }
  const row: PendingMediaUpload = {
    id: input.id,
    accountKey,
    conversationId: input.conversationId,
    threadId: input.threadId,
    clientMessageId: input.clientMessageId,
    blob: input.blob,
    contentType: input.contentType,
    filename: input.filename,
    ...(input.presentation ? { presentation: input.presentation } : {}),
    ...(input.localMeta ? { localMeta: input.localMeta } : {}),
    createdAt: Date.now(),
  };
  try {
    await db.mediaUploads.put(row);
    return true;
  } catch {
    // Превышение квоты диска не должно блокировать отправку в активной вкладке.
    return false;
  }
}

export async function getPendingMediaBlob(
  db: MessengerDatabase,
  accountKey: AccountKey,
  localUploadId: string,
): Promise<Blob | undefined> {
  const row = await db.mediaUploads.get(localUploadId);
  if (!row || row.accountKey !== accountKey) return undefined;
  return row.blob;
}

/**
 * Привязывает готовый `assetId` к локальному сообщению и записи outbox.
 * Возвращает `true`, если все вложения сообщения готовы и можно запускать `requestFlush()`.
 */
export async function resolvePendingMediaUpload(
  db: MessengerDatabase,
  accountKey: AccountKey,
  input: {
    localUploadId: string;
    assetId: string;
    clientMessageId?: string;
  },
): Promise<boolean> {
  let readyToFlush = false;

  await db.transaction(
    "rw",
    [db.messages, db.outbox, db.mediaUploads],
    async () => {
      const persisted = await db.mediaUploads.get(input.localUploadId);
      const clientMessageId =
        input.clientMessageId ??
        (persisted?.accountKey === accountKey ? persisted.clientMessageId : undefined);
      if (persisted?.accountKey === accountKey) {
        await db.mediaUploads.delete(input.localUploadId);
      }
      if (!clientMessageId) return;

      const message = await db.messages
        .where("[accountKey+clientMessageId]")
        .equals([accountKey, clientMessageId])
        .first();
      if (!message || message.deletedAt || message.serverId) return;

      const currentBlocks = readMessageBlocks(message);
      let changed = false;
      const updatedBlocks: ContentBlock[] = currentBlocks.map((block) => {
        if (block.type === "media" && block.localUploadId === input.localUploadId) {
          changed = true;
          const next = { ...block, assetId: input.assetId };
          delete next.localUploadId;
          return next;
        }
        return block;
      });
      if (!changed) return;

      const stillPending = hasPendingMediaBlocks(updatedBlocks);
      await db.messages.put({
        ...message,
        contentBlocks: JSON.stringify(updatedBlocks),
        sendStatus: stillPending
          ? message.sendStatus === "failed"
            ? "failed"
            : "uploading"
          : "queued",
        ...(stillPending ? {} : { sendError: undefined }),
      });

      const outboxItems = await db.outbox
        .where("accountKey")
        .equals(accountKey)
        .filter(
          (item) =>
            item.command.type === "message.send" &&
            item.command.payload.clientMessageId === clientMessageId,
        )
        .toArray();

      for (const item of outboxItems) {
        if (item.command.type !== "message.send") continue;
        await db.outbox.put({
          ...item,
          status: stillPending ? item.status : "pending",
          nextAttemptAt: stillPending ? item.nextAttemptAt : Date.now(),
          ...(stillPending ? {} : { lastError: undefined, leaseUntil: undefined }),
          command: {
            type: "message.send",
            payload: {
              ...item.command.payload,
              blocksJson: JSON.stringify(
                stillPending ? updatedBlocks : toWireBlocks(updatedBlocks),
              ),
            },
          },
        });
      }

      readyToFlush = !stillPending;
    },
  );

  return readyToFlush;
}

export async function failPendingMediaUpload(
  db: MessengerDatabase,
  accountKey: AccountKey,
  input: {
    localUploadId: string;
    clientMessageId?: string;
    error: string;
    retryable: boolean;
  },
): Promise<void> {
  await db.transaction(
    "rw",
    [db.messages, db.outbox, db.mediaUploads],
    async () => {
      const persisted = await db.mediaUploads.get(input.localUploadId);
      const clientMessageId =
        input.clientMessageId ??
        (persisted?.accountKey === accountKey ? persisted.clientMessageId : undefined);
      if (!clientMessageId) return;

      const message = await db.messages
        .where("[accountKey+clientMessageId]")
        .equals([accountKey, clientMessageId])
        .first();
      if (!message || message.deletedAt || message.serverId) return;

      await db.messages.put({
        ...message,
        sendStatus: "failed",
        sendError: input.error,
      });

      if (!input.retryable) {
        const outboxItems = await db.outbox
          .where("accountKey")
          .equals(accountKey)
          .filter(
            (item) =>
              item.command.type === "message.send" &&
              item.command.payload.clientMessageId === clientMessageId,
          )
          .toArray();
        for (const item of outboxItems) {
          await db.outbox.update(item.id, {
            status: "failed",
            lastError: input.error,
            leaseUntil: undefined,
          });
        }
      }
    },
  );
}

/**
 * Повторяет загрузку вложений (или отправку сообщения из outbox, если все assetId уже получены).
 * Возвращает `"flush"`, если загрузки уже завершены и нужно сразу запустить OutboxProcessor.
 */
export async function retryMessageMediaUploads(
  db: MessengerDatabase,
  accountKey: AccountKey,
  media: MediaUploadManager,
  localId: string,
): Promise<"uploading" | "flush" | "unavailable"> {
  const message = await db.messages.get(localId);
  if (!message || message.accountKey !== accountKey || message.serverId) {
    return "unavailable";
  }

  const blocks = readMessageBlocks(message);
  const pendingBlocks = blocks.filter(
    (block): block is Extract<ContentBlock, { type: "media" }> =>
      block.type === "media" && (!block.assetId || !!block.localUploadId),
  );

  if (!pendingBlocks.length) {
    await db.transaction("rw", [db.messages, db.outbox], async () => {
      await db.messages.update(localId, {
        sendStatus: "queued",
        sendError: undefined,
      });
      const outboxItems = await db.outbox
        .where("accountKey")
        .equals(accountKey)
        .filter(
          (item) =>
            item.command.type === "message.send" &&
            item.command.payload.clientMessageId === message.clientMessageId,
        )
        .toArray();
      for (const item of outboxItems) {
        await db.outbox.update(item.id, {
          status: "pending",
          attempts: 0,
          nextAttemptAt: Date.now(),
          lastError: undefined,
          leaseUntil: undefined,
        });
      }
    });
    return "flush";
  }

  const toEnqueue: Array<{
    id: string;
    file: File;
    presentation?: MediaPresentation;
    localMeta?: LocalMediaMeta;
  }> = [];

  for (const block of pendingBlocks) {
    const uploadId = block.localUploadId;
    if (!uploadId) return "unavailable";
    const activeJob = media.getJob(uploadId);
    if (activeJob) {
      if (activeJob.status === "failed" && !activeJob.retryable) {
        return "unavailable";
      }
      continue;
    }
    const persisted = await db.mediaUploads.get(uploadId);
    if (!persisted || persisted.accountKey !== accountKey) {
      await db.messages.update(localId, {
        sendStatus: "failed",
        sendError: "Файл недоступен после перезагрузки. Удалите и отправьте заново.",
      });
      return "unavailable";
    }
    toEnqueue.push({
      id: uploadId,
      file: new File([persisted.blob], persisted.filename, {
        type: persisted.contentType,
      }),
      presentation: persisted.presentation ?? block.presentation,
      localMeta: persisted.localMeta ?? block.localMeta,
    });
  }

  await db.transaction("rw", [db.messages, db.outbox], async () => {
    await db.messages.update(localId, {
      sendStatus: "uploading",
      sendError: undefined,
    });
    const outboxItems = await db.outbox
      .where("accountKey")
      .equals(accountKey)
      .filter(
        (item) =>
          item.command.type === "message.send" &&
          item.command.payload.clientMessageId === message.clientMessageId,
      )
      .toArray();
    for (const item of outboxItems) {
      await db.outbox.update(item.id, {
        status: "pending",
        nextAttemptAt: Date.now(),
        lastError: undefined,
        leaseUntil: undefined,
      });
    }
  });

  for (const block of pendingBlocks) {
    if (block.localUploadId && media.getJob(block.localUploadId)) {
      media.retry(block.localUploadId);
    }
  }
  for (const item of toEnqueue) {
    await media.enqueue(item.file, message.conversationId, {
      id: item.id,
      clientMessageId: message.clientMessageId,
      sendAsMessage: true,
      threadId: message.threadId,
      presentation: item.presentation,
      localMeta: item.localMeta,
    });
  }

  return "uploading";
}

/**
 * Возобновляет сохранённые в IndexedDB медиа-загрузки после перезагрузки вкладки или восстановления сети.
 * Сообщения с крупными файлами (>100 МБ), чей Blob не был сохранён в IndexedDB, помечает прерванными.
 */
export async function resumePendingMediaUploads(
  db: MessengerDatabase,
  accountKey: AccountKey,
  media: MediaUploadManager,
): Promise<void> {
  const rows = await db.mediaUploads.where("accountKey").equals(accountKey).toArray();
  const persistedIds = new Set<string>();

  for (const row of rows) {
    const message = await db.messages
      .where("[accountKey+clientMessageId]")
      .equals([accountKey, row.clientMessageId])
      .first();
    if (!message || message.deletedAt || message.serverId) {
      await db.mediaUploads.delete(row.id);
      continue;
    }
    const blocks = readMessageBlocks(message);
    const stillReferenced = blocks.some(
      (b) => b.type === "media" && b.localUploadId === row.id,
    );
    if (!stillReferenced) {
      await db.mediaUploads.delete(row.id);
      continue;
    }
    persistedIds.add(row.id);
    if (message.sendStatus === "failed") {
      // Не перезапускаем автоматически загрузку, уже отклонённую сервером (например 413/rejected).
      const existing = media.getJob(row.id);
      if (existing && !existing.retryable) continue;
    }
    const file = new File([row.blob], row.filename, { type: row.contentType });
    await media.enqueue(file, row.conversationId, {
      id: row.id,
      clientMessageId: row.clientMessageId,
      sendAsMessage: true,
      threadId: row.threadId,
      presentation: row.presentation,
      localMeta: row.localMeta,
    });
  }

  // Проверяем сообщения со статусом "uploading", для которых Blob не сохранился (например >100 МБ после F5).
  const outboxSends = await db.outbox
    .where("accountKey")
    .equals(accountKey)
    .filter((item) => item.command.type === "message.send")
    .toArray();

  for (const item of outboxSends) {
    if (item.command.type !== "message.send") continue;
    const msg = await db.messages
      .where("[accountKey+clientMessageId]")
      .equals([accountKey, item.command.payload.clientMessageId])
      .first();
    if (!msg || msg.serverId || msg.deletedAt || msg.sendStatus !== "uploading") continue;
    const blocks = readMessageBlocks(msg);
    const missingBlob = blocks.some(
      (b) =>
        b.type === "media" &&
        (!b.assetId || !!b.localUploadId) &&
        (!b.localUploadId ||
          (!persistedIds.has(b.localUploadId) && !media.getJob(b.localUploadId))),
    );
    if (missingBlob) {
      await db.messages.update(msg.localId, {
        sendStatus: "failed",
        sendError: "Загрузка прервана при перезагрузке",
      });
    }
  }
}
