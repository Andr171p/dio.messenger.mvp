import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteMessage } from "../commands/deleteMessage.js";
import {
  failPendingMediaUpload,
  resolvePendingMediaUpload,
  resumePendingMediaUploads,
  retryMessageMediaUploads,
  savePendingMediaUpload,
} from "../commands/mediaUploads.js";
import { sendMessage } from "../commands/sendMessage.js";
import { readMessageBlocks } from "../content/blocks.js";
import { getInlineMediaPresentation, MediaUploadManager } from "../media/MediaUploadManager.js";
import { OutboxProcessor } from "../outbox/outboxProcessor.js";
import { openMessengerDatabase } from "../storage/database.js";
import { HttpClient } from "../transport/httpClient.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Telegram-style optimistic media upload pipeline", () => {
  it.each(["video/quicktime", "video/webm", "video/mp4"])("previews %s inline", (type) => {
    expect(getInlineMediaPresentation(type)).toBe("video");
  });

  it("creates message in 'uploading' state, lets text messages bypass it in outbox, and flushes clean wire blocks once ready", async () => {
    const accountKey = `media-pipeline-${crypto.randomUUID()}`;
    const conversationId = "conv-video";
    const db = openMessengerDatabase(accountKey);
    await db.conversations.put({
      accountKey,
      id: conversationId,
      title: "Видеочат",
      unreadCount: 0,
      isGuest: false,
      isPinned: false,
      updatedAt: 1,
    });

    const uploadId = crypto.randomUUID();
    const videoMsgId = await sendMessage(db, accountKey, {
      conversationId,
      content: "Видео с пробежки",
      authorId: accountKey,
      extraBlocks: [
        {
          type: "media",
          assetId: "",
          localUploadId: uploadId,
          presentation: "video",
          localMeta: {
            filename: "run.mp4",
            contentType: "video/mp4",
            size: 14_000_000,
            width: 1280,
            height: 720,
          },
        },
      ],
    });

    await savePendingMediaUpload(db, accountKey, {
      id: uploadId,
      conversationId,
      clientMessageId: videoMsgId,
      blob: new Blob(["video-bytes"], { type: "video/mp4" }),
      contentType: "video/mp4",
      filename: "run.mp4",
      presentation: "video",
    });

    // Отправляем следом текстовое сообщение, пока видео ещё грузится.
    const textMsgId = await sendMessage(db, accountKey, {
      conversationId,
      content: "Текстовое сообщение вдогонку",
      authorId: accountKey,
    });

    expect((await db.messages.get(videoMsgId))?.sendStatus).toBe("uploading");
    expect((await db.messages.get(textMsgId))?.sendStatus).toBe("queued");

    const sentPayloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        sentPayloads.push(body);
        return Response.json({
          id: crypto.randomUUID(),
          clientMessageId: body.clientMessageId,
          createdSeq: sentPayloads.length,
          eventSeq: sentPayloads.length,
          revision: 1,
        });
      }),
    );

    const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
    const outbox = new OutboxProcessor({ db, accountKey, http });

    // Первый flush отправляет только текстовое сообщение, не блокируясь на видео.
    await outbox.flush();
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]?.clientMessageId).toBe(textMsgId);
    expect((await db.messages.get(videoMsgId))?.sendStatus).toBe("uploading");

    // Завершаем загрузку видео.
    const assetId = "12345678-1234-4000-8000-123456789012";
    const readyToFlush = await resolvePendingMediaUpload(db, accountKey, {
      localUploadId: uploadId,
      assetId,
      clientMessageId: videoMsgId,
    });
    expect(readyToFlush).toBe(true);
    expect(await db.mediaUploads.get(uploadId)).toBeUndefined();
    expect((await db.messages.get(videoMsgId))?.sendStatus).toBe("queued");

    // Второй flush отправляет видео с чистым wire-блоком (без localUploadId и localMeta).
    await outbox.flush();
    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[1]).toMatchObject({
      clientMessageId: videoMsgId,
      blocks: [
        { type: "text", text: "Видео с пробежки" },
        { type: "media", assetId, presentation: "video" },
      ],
    });
    expect((await db.messages.get(videoMsgId))?.sendStatus).toBe("sent");
    // Локальные размеры в LocalMessage сохраняются до прихода серверной проекции, чтобы не дёргалась вёрстка.
    expect(readMessageBlocks((await db.messages.get(videoMsgId))!)[1]).toMatchObject({
      type: "media",
      assetId,
      presentation: "video",
      localMeta: { width: 1280, height: 720 },
    });
  });

  it("cancels active upload and removes unsent message on deleteMessage", async () => {
    const accountKey = `media-cancel-${crypto.randomUUID()}`;
    const conversationId = "conv-cancel";
    const db = openMessengerDatabase(accountKey);
    const uploadId = crypto.randomUUID();
    const cancelled: string[] = [];

    const msgId = await sendMessage(db, accountKey, {
      conversationId,
      content: "",
      authorId: accountKey,
      extraBlocks: [
        {
          type: "media",
          assetId: "",
          localUploadId: uploadId,
          presentation: "video",
        },
      ],
    });
    await savePendingMediaUpload(db, accountKey, {
      id: uploadId,
      conversationId,
      clientMessageId: msgId,
      blob: new Blob(["bytes"], { type: "video/mp4" }),
      contentType: "video/mp4",
      filename: "clip.mp4",
      presentation: "video",
    });

    await deleteMessage(db, accountKey, {
      conversationId,
      localId: msgId,
      authorId: accountKey,
      media: { cancel: (id) => cancelled.push(id) },
    });

    expect(cancelled).toEqual([uploadId]);
    expect(await db.messages.get(msgId)).toBeUndefined();
    expect(await db.outbox.count()).toBe(0);
    expect(await db.mediaUploads.get(uploadId)).toBeUndefined();
  });

  it("resumes persisted uploads after reload and marks non-persisted uploads failed", async () => {
    const accountKey = `media-resume-${crypto.randomUUID()}`;
    const conversationId = "conv-resume";
    const db = openMessengerDatabase(accountKey);

    const persistedUploadId = crypto.randomUUID();
    const persistedMsgId = await sendMessage(db, accountKey, {
      conversationId,
      content: "",
      authorId: accountKey,
      extraBlocks: [
        {
          type: "media",
          assetId: "",
          localUploadId: persistedUploadId,
          presentation: "voice",
        },
      ],
    });
    await savePendingMediaUpload(db, accountKey, {
      id: persistedUploadId,
      conversationId,
      clientMessageId: persistedMsgId,
      blob: new Blob(["voice-data"], { type: "audio/webm" }),
      contentType: "audio/webm",
      filename: "voice.webm",
      presentation: "voice",
    });

    const missingBlobUploadId = crypto.randomUUID();
    const hugeMsgId = await sendMessage(db, accountKey, {
      conversationId,
      content: "",
      authorId: accountKey,
      extraBlocks: [
        {
          type: "media",
          assetId: "",
          localUploadId: missingBlobUploadId,
          presentation: "video",
        },
      ],
    });

    const enqueued: string[] = [];
    const fakeMedia = {
      getJob: () => undefined,
      enqueue: vi.fn(async (_file: File, _conv: string, opts?: { id?: string }) => {
        if (opts?.id) enqueued.push(opts.id);
        return opts?.id ?? "job";
      }),
    } as unknown as MediaUploadManager;

    await resumePendingMediaUploads(db, accountKey, fakeMedia);

    expect(enqueued).toEqual([persistedUploadId]);
    expect((await db.messages.get(hugeMsgId))?.sendStatus).toBe("failed");

    await failPendingMediaUpload(db, accountKey, {
      localUploadId: persistedUploadId,
      clientMessageId: persistedMsgId,
      error: "Сеть недоступна",
      retryable: true,
    });
    expect((await db.messages.get(persistedMsgId))?.sendStatus).toBe("failed");

    const retryState = await retryMessageMediaUploads(
      db,
      accountKey,
      fakeMedia,
      persistedMsgId,
    );
    expect(retryState).toBe("uploading");
    expect((await db.messages.get(persistedMsgId))?.sendStatus).toBe("uploading");
  });
});
