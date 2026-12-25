import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyEvent,
  createSyncEngine,
  deleteMessage,
  editMessage,
  HttpClient,
  MessengerDatabase,
  OutboxProcessor,
  readMessageBlocks,
  resolvePendingMediaUpload,
  savePendingMediaUpload,
  sendMessage,
} from "../index.js";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.OPEN;
  sent: string[] = [];
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => this.emit("open", {}));
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  emit(type: string, event: unknown) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

afterEach(() => {
  FakeWebSocket.instances = [];
  vi.unstubAllGlobals();
});

describe("Message editing & revisions", () => {
  it("sends PATCH with expectedRevision: 1, strips localMeta/localUploadId on wire while keeping local blocks, clears pendingEditId, and updates preview only for latest message", async () => {
    const accountKey = `edit-wire-${crypto.randomUUID()}`;
    const conversationId = "conv-edit-1";
    const db = new MessengerDatabase(accountKey);

    try {
      await db.conversations.put({
        accountKey,
        id: conversationId,
        title: "Design Chat",
        unreadCount: 3,
        isGuest: false,
        isPinned: false,
        updatedAt: 1_000,
      });

      // Older message (createdSeq = 1)
      const olderClientId = await sendMessage(db, accountKey, {
        conversationId,
        content: "Старое сообщение",
        authorId: accountKey,
      });

      // Latest message with media + localMeta (createdSeq = 2)
      const uploadId = crypto.randomUUID();
      const latestClientId = await sendMessage(db, accountKey, {
        conversationId,
        content: "Исходная подпись",
        authorId: accountKey,
        extraBlocks: [
          {
            type: "media",
            assetId: "",
            localUploadId: uploadId,
            presentation: "image",
            localMeta: {
              filename: "mockup.png",
              contentType: "image/png",
              size: 512_000,
              width: 1920,
              height: 1080,
            },
          },
        ],
      });
      await savePendingMediaUpload(db, accountKey, {
        id: uploadId,
        conversationId,
        clientMessageId: latestClientId,
        blob: new Blob(["png"], { type: "image/png" }),
        contentType: "image/png",
        filename: "mockup.png",
        presentation: "image",
      });
      const assetId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      await resolvePendingMediaUpload(db, accountKey, {
        localUploadId: uploadId,
        assetId,
        clientMessageId: latestClientId,
      });

      const patchRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
      let patchSeq = 0;

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          const body = init?.body
            ? (JSON.parse(String(init.body)) as Record<string, unknown>)
            : {};

          if (method === "POST" && url.pathname.endsWith("/messages")) {
            const isLatest = body.clientMessageId === latestClientId;
            return Response.json({
              id: isLatest ? "srv-msg-2" : "srv-msg-1",
              clientMessageId: body.clientMessageId,
              createdSeq: isLatest ? 2 : 1,
              eventSeq: isLatest ? 2 : 1,
              revision: 1,
            });
          }

          if (method === "PATCH") {
            patchRequests.push({ path: url.pathname, body });
            patchSeq += 1;
            const isLatest = url.pathname.endsWith("/srv-msg-2");
            return Response.json({
              id: url.pathname.split("/").pop(),
              clientMessageId: isLatest ? latestClientId : olderClientId,
              createdSeq: isLatest ? 2 : 1,
              eventSeq: 2 + patchSeq,
              revision: 2,
            });
          }

          return Response.json({});
        }),
      );

      const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
      const outbox = new OutboxProcessor({ db, accountKey, http });

      // Flush initial sends so both messages are at revision 1 with serverId
      await outbox.flush();

      // Inject residual localUploadId alongside localMeta on the sent row to verify both are stripped from wire PATCH
      const sentLatest = (await db.messages.get(latestClientId))!;
      const blocksWithLocalFields = [
        { type: "text" as const, text: "Исходная подпись" },
        {
          type: "media" as const,
          assetId,
          presentation: "image" as const,
          localUploadId: "stale-local-upload-id",
          localMeta: {
            filename: "mockup.png",
            contentType: "image/png",
            size: 512_000,
            width: 1920,
            height: 1080,
          },
        },
      ];
      await db.messages.put({
        ...sentLatest,
        contentBlocks: JSON.stringify(blocksWithLocalFields),
      });
      await db.conversations.update(conversationId, {
        lastMessagePreview: sentLatest.content,
        lastMessageAt: sentLatest.createdAt,
        updatedAt: sentLatest.createdAt,
        unreadCount: 3,
      });

      // 1) Edit the latest message
      await editMessage(db, accountKey, {
        conversationId,
        localId: latestClientId,
        content: "Обновлённая подпись",
      });

      const optimisticLatest = (await db.messages.get(latestClientId))!;
      expect(optimisticLatest.pendingEditId).toBeDefined();
      expect(optimisticLatest.revision).toBe(2);
      expect(readMessageBlocks(optimisticLatest)[1]).toMatchObject({
        type: "media",
        assetId,
        presentation: "image",
        localMeta: { width: 1920, height: 1080 },
      });
      expect((await db.conversations.get(conversationId))?.lastMessagePreview).toBe(
        "Обновлённая подпись 🖼 Изображение",
      );

      await outbox.flush();

      expect(patchRequests).toHaveLength(1);
      expect(patchRequests[0]).toEqual({
        path: `/v1/conversations/${conversationId}/messages/srv-msg-2`,
        body: {
          expectedRevision: 1,
          blocks: [
            { type: "text", text: "Обновлённая подпись" },
            { type: "media", assetId, presentation: "image" },
          ],
        },
      });
      // Wire block must not leak localMeta or localUploadId
      const wireMediaBlock = (
        patchRequests[0]!.body.blocks as Array<Record<string, unknown>>
      )[1]!;
      expect(wireMediaBlock).not.toHaveProperty("localMeta");
      expect(wireMediaBlock).not.toHaveProperty("localUploadId");

      const confirmedLatest = (await db.messages.get(latestClientId))!;
      expect(confirmedLatest.pendingEditId).toBeUndefined();
      expect(confirmedLatest.revision).toBe(2);
      // Local blocks in db.messages remain preserved when ACK omits server content projection
      expect(readMessageBlocks(confirmedLatest)[1]).toMatchObject({
        type: "media",
        assetId,
        presentation: "image",
        localMeta: { width: 1920, height: 1080 },
      });

      const convBeforeOlderEdit = (await db.conversations.get(conversationId))!;
      expect(convBeforeOlderEdit.lastMessagePreview).toBe(
        "Обновлённая подпись 🖼 Изображение",
      );

      // 2) Edit the older message -> preview, updatedAt, and unreadCount stay unchanged
      await editMessage(db, accountKey, {
        conversationId,
        localId: olderClientId,
        content: "Исправленное старое сообщение",
      });
      await outbox.flush();

      expect(patchRequests).toHaveLength(2);
      expect(patchRequests[1]?.body.expectedRevision).toBe(1);
      expect((await db.messages.get(olderClientId))?.pendingEditId).toBeUndefined();

      const convAfterOlderEdit = (await db.conversations.get(conversationId))!;
      expect(convAfterOlderEdit.lastMessagePreview).toBe(
        convBeforeOlderEdit.lastMessagePreview,
      );
      expect(convAfterOlderEdit.updatedAt).toBe(convBeforeOlderEdit.updatedAt);
      expect(convAfterOlderEdit.unreadCount).toBe(3);
    } finally {
      await db.delete();
    }
  });

  it("coalesces two rapid offline editMessage calls into one outbox entry keeping expectedRevision: 1 and initial previous snapshot", async () => {
    const accountKey = `edit-coalesce-${crypto.randomUUID()}`;
    const conversationId = "conv-coalesce";
    const db = new MessengerDatabase(accountKey);

    try {
      await db.conversations.put({
        accountKey,
        id: conversationId,
        title: "Offline Edit",
        unreadCount: 0,
        isGuest: false,
        isPinned: false,
        updatedAt: 1_000,
      });

      const localId = "msg-coalesce-1";
      await db.messages.put({
        accountKey,
        localId,
        clientMessageId: localId,
        serverId: "srv-coalesce-1",
        conversationId,
        content: "Первоначальный текст",
        contentBlocks: JSON.stringify([{ type: "text", text: "Первоначальный текст" }]),
        createdAt: 1_000,
        createdSeq: 1,
        revision: 1,
        sendStatus: "sent",
        isOutgoing: true,
        authorId: accountKey,
      });

      await editMessage(db, accountKey, {
        conversationId,
        localId,
        content: "Промежуточная правка",
      });
      await editMessage(db, accountKey, {
        conversationId,
        localId,
        content: "Финальная правка",
      });

      const queuedEdits = await db.outbox.toArray();
      expect(queuedEdits).toHaveLength(1);
      expect(queuedEdits[0]?.command.type).toBe("message.edit");
      if (queuedEdits[0]?.command.type === "message.edit") {
        expect(queuedEdits[0].command.payload.expectedRevision).toBe(1);
        expect(queuedEdits[0].command.payload.previous).toMatchObject({
          content: "Первоначальный текст",
          revision: 1,
        });
      }

      const patchBodies: Array<Record<string, unknown>> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          patchBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return Response.json({
            id: "srv-coalesce-1",
            clientMessageId: localId,
            createdSeq: 1,
            eventSeq: 2,
            revision: 2,
          });
        }),
      );

      const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
      await new OutboxProcessor({ db, accountKey, http }).flush();

      expect(patchBodies).toHaveLength(1);
      expect(patchBodies[0]).toEqual({
        expectedRevision: 1,
        blocks: [{ type: "text", text: "Финальная правка" }],
      });
      expect(await db.outbox.count()).toBe(0);
      expect((await db.messages.get(localId))?.content).toBe("Финальная правка");
      expect((await db.messages.get(localId))?.pendingEditId).toBeUndefined();
    } finally {
      await db.delete();
    }
  });

  it("rolls back on terminal 409/422 PATCH rejection to canonical server message (or previous snapshot on fetch failure), drops chained edits, and restores preview", async () => {
    const accountKey = `edit-reject-${crypto.randomUUID()}`;
    const conversationId = "conv-edit-reject";
    const db = new MessengerDatabase(accountKey);

    try {
      await db.conversations.put({
        accountKey,
        id: conversationId,
        title: "Conflict Chat",
        lastMessagePreview: "Исходный текст",
        lastMessageAt: 1_000,
        unreadCount: 0,
        isGuest: false,
        isPinned: false,
        updatedAt: 1_000,
      });

      const localId = "msg-conflict-1";
      await db.messages.put({
        accountKey,
        localId,
        clientMessageId: localId,
        serverId: "srv-conflict-1",
        conversationId,
        content: "Исходный текст",
        contentBlocks: JSON.stringify([{ type: "text", text: "Исходный текст" }]),
        createdAt: 1_000,
        createdSeq: 1,
        revision: 1,
        sendStatus: "sent",
        isOutgoing: true,
        authorId: accountKey,
      });

      // Scenario A: 409 Conflict while a second chained edit (expectedRevision: 2) is queued,
      // and canonical server fetch returns revision 4 from another device.
      await editMessage(db, accountKey, {
        conversationId,
        localId,
        content: "Правка #1 (устарела)",
      });

      const firstPatchStarted = createDeferred<void>();
      const releaseFirstPatch = createDeferred<void>();
      let patchCount = 0;

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (method === "PATCH") {
            patchCount += 1;
            firstPatchStarted.resolve();
            await releaseFirstPatch.promise;
            return new Response(JSON.stringify({ error: "revision_conflict" }), {
              status: 409,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (method === "GET" && url.searchParams.get("aroundMessageId") === "srv-conflict-1") {
            return Response.json([
              {
                id: "srv-conflict-1",
                clientMessageId: localId,
                senderId: accountKey,
                createdSeq: 1,
                revision: 4,
                content: {
                  blocks: [{ type: "text", text: "Каноническая версия с другого устройства" }],
                },
              },
            ]);
          }
          return Response.json({});
        }),
      );

      const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
      const outbox = new OutboxProcessor({ db, accountKey, http });
      const flushPromise = outbox.flush();

      await firstPatchStarted.promise;
      // Enqueue a dependent chained edit while PATCH #1 is in-flight ("processing")
      await editMessage(db, accountKey, {
        conversationId,
        localId,
        content: "Зависимая правка #2",
      });
      expect(await db.outbox.count()).toBe(2);

      releaseFirstPatch.resolve();
      await flushPromise;

      expect(patchCount).toBe(1);
      expect(await db.outbox.count()).toBe(0);

      const afterCanonicalRollback = (await db.messages.get(localId))!;
      expect(afterCanonicalRollback.content).toBe(
        "Каноническая версия с другого устройства",
      );
      expect(afterCanonicalRollback.revision).toBe(4);
      expect(afterCanonicalRollback.pendingEditId).toBeUndefined();
      expect(afterCanonicalRollback.sendError).toBe("Не удалось изменить сообщение");
      expect((await db.conversations.get(conversationId))?.lastMessagePreview).toBe(
        "Каноническая версия с другого устройства",
      );

      // Scenario B: 422 rejection when canonical server fetch ALSO fails -> rolls back to `previous` snapshot
      await editMessage(db, accountKey, {
        conversationId,
        localId,
        content: "Невалидная правка",
      });
      expect((await db.conversations.get(conversationId))?.lastMessagePreview).toBe(
        "Невалидная правка",
      );

      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const method = init?.method ?? "GET";
          if (method === "PATCH") {
            return new Response(JSON.stringify({ error: "unprocessable" }), {
              status: 422,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response("Offline", { status: 503 });
        }),
      );

      await outbox.flush();

      expect(await db.outbox.count()).toBe(0);
      const afterSnapshotRollback = (await db.messages.get(localId))!;
      expect(afterSnapshotRollback.content).toBe(
        "Каноническая версия с другого устройства",
      );
      expect(afterSnapshotRollback.revision).toBe(4);
      expect(afterSnapshotRollback.pendingEditId).toBeUndefined();
      expect(afterSnapshotRollback.sendError).toBe("Не удалось изменить сообщение");
      expect((await db.conversations.get(conversationId))?.lastMessagePreview).toBe(
        "Каноническая версия с другого устройства",
      );
    } finally {
      await db.delete();
    }
  });
});

describe("SyncEngine loadHistory & applySnapshot edit/delete consistency", () => {
  it("loadHistory({ refreshReactions: true }) upgrades higher revision and deletedAt tombstones, recomputes preview, and preserves pendingEditId/pendingDeleteId/cancelPending rows", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const accountKey = `history-consistency-${crypto.randomUUID()}`;
    const conversationId = "conv-history";
    const db = new MessengerDatabase(accountKey);

    try {
      await db.conversations.put({
        accountKey,
        id: conversationId,
        title: "History Sync",
        historyFromSeq: 1,
        lastMessagePreview: "Последнее сообщение до удаления",
        lastMessageAt: 5_000,
        unreadCount: 0,
        isGuest: false,
        isPinned: false,
        updatedAt: 5_000,
      });
      await db.syncCursors.put({ accountKey, conversationId, eventSeq: 5 });

      // 1. Local pending edit (must not be clobbered by stale revision 1)
      await db.messages.put({
        accountKey,
        localId: "c-pending-edit",
        clientMessageId: "c-pending-edit",
        serverId: "srv-1",
        conversationId,
        content: "Локальная неотправленная правка",
        contentBlocks: JSON.stringify([
          { type: "text", text: "Локальная неотправленная правка" },
        ]),
        createdAt: 1_000,
        createdSeq: 1,
        revision: 2,
        pendingEditId: "outbox-edit-1",
        sendStatus: "sent",
        isOutgoing: true,
        authorId: accountKey,
      });

      // 2. Local pending delete (must remain tombstoned even if server still returns undeleted)
      await db.messages.put({
        accountKey,
        localId: "c-pending-del",
        clientMessageId: "c-pending-del",
        serverId: "srv-2",
        conversationId,
        content: "",
        createdAt: 2_000,
        createdSeq: 2,
        revision: 1,
        deletedAt: 2_500,
        pendingDeleteId: "outbox-del-2",
        sendStatus: "sent",
        isOutgoing: true,
        authorId: accountKey,
      });

      // 3. Local cancelPending (in-flight send cancelled locally)
      await db.messages.put({
        accountKey,
        localId: "c-cancel-pending",
        clientMessageId: "c-cancel-pending",
        conversationId,
        content: "Отменённая отправка",
        createdAt: 3_000,
        revision: 1,
        deletedAt: 3_100,
        cancelPending: true,
        sendStatus: "sending",
        isOutgoing: true,
        authorId: accountKey,
      });

      // 4. Clean cached message that was edited on server (revision 1 -> 3)
      await db.messages.put({
        accountKey,
        localId: "c-edited",
        clientMessageId: "c-edited",
        serverId: "srv-4",
        conversationId,
        content: "Старая версия 4",
        createdAt: 4_000,
        createdSeq: 4,
        revision: 1,
        sendStatus: "sent",
        isOutgoing: false,
        authorId: "peer-1",
      });

      // 5. Latest cached message that was deleted on server
      await db.messages.put({
        accountKey,
        localId: "c-deleted",
        clientMessageId: "c-deleted",
        serverId: "srv-5",
        conversationId,
        content: "Последнее сообщение до удаления",
        createdAt: 5_000,
        createdSeq: 5,
        revision: 1,
        sendStatus: "sent",
        isOutgoing: false,
        authorId: "peer-1",
      });

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = new URL(String(input));
          if (url.pathname === `/v1/conversations/${conversationId}/messages`) {
            return Response.json([
              {
                id: "srv-1",
                clientMessageId: "c-pending-edit",
                senderId: accountKey,
                createdSeq: 1,
                revision: 1,
                content: { blocks: [{ type: "text", text: "Устаревший текст сервера" }] },
              },
              {
                id: "srv-2",
                clientMessageId: "c-pending-del",
                senderId: accountKey,
                createdSeq: 2,
                revision: 1,
                deletedAt: null,
                content: { blocks: [{ type: "text", text: "Ещё не удалено на сервере" }] },
              },
              {
                id: "srv-3",
                clientMessageId: "c-cancel-pending",
                senderId: accountKey,
                createdSeq: 3,
                revision: 1,
                content: { blocks: [{ type: "text", text: "Отменённая отправка" }] },
              },
              {
                id: "srv-4",
                clientMessageId: "c-edited",
                senderId: "peer-1",
                createdSeq: 4,
                createdAt: 4_000,
                revision: 3,
                content: { blocks: [{ type: "text", text: "Отредактировано на сервере" }] },
                reactions: { "👍": ["peer-1"] },
              },
              {
                id: "srv-5",
                clientMessageId: "c-deleted",
                senderId: "peer-1",
                createdSeq: 5,
                createdAt: 5_000,
                revision: 2,
                deletedAt: "2026-06-01T12:00:00.000Z",
                content: { blocks: [] },
              },
            ]);
          }
          return Response.json({});
        }),
      );

      const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
      const sync = createSyncEngine({
        db,
        accountKey,
        userId: accountKey,
        http,
        wsBaseUrl: "wss://api.example.invalid/v1/ws",
      });

      await sync.loadHistory(conversationId, { refreshReactions: true });

      // Upgraded server edit + tombstone
      const upgradedEdit = (await db.messages.get("c-edited"))!;
      expect(upgradedEdit.revision).toBe(3);
      expect(upgradedEdit.content).toBe("Отредактировано на сервере");
      expect(upgradedEdit.reactions).toEqual({ "👍": ["peer-1"] });

      const tombstonedLatest = (await db.messages.get("c-deleted"))!;
      expect(tombstonedLatest.deletedAt).toBeDefined();
      expect(tombstonedLatest.content).toBe("");

      // Preview recomputed to message #4 since #5 was tombstoned
      expect((await db.conversations.get(conversationId))?.lastMessagePreview).toBe(
        "Отредактировано на сервере",
      );

      // Pending optimistic mutations untouched
      const preservedEdit = (await db.messages.get("c-pending-edit"))!;
      expect(preservedEdit.content).toBe("Локальная неотправленная правка");
      expect(preservedEdit.revision).toBe(2);
      expect(preservedEdit.pendingEditId).toBe("outbox-edit-1");

      const preservedDelete = (await db.messages.get("c-pending-del"))!;
      expect(preservedDelete.deletedAt).toBe(2_500);
      expect(preservedDelete.content).toBe("");
      expect(preservedDelete.pendingDeleteId).toBe("outbox-del-2");

      const preservedCancel = (await db.messages.get("c-cancel-pending"))!;
      expect(preservedCancel.cancelPending).toBe(true);
      expect(preservedCancel.deletedAt).toBe(3_100);
    } finally {
      await db.delete();
    }
  });

  it("applySnapshot during gap sync preserves pendingEditId, pendingDeleteId, and cancelPending mutations", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const accountKey = `snapshot-preserve-${crypto.randomUUID()}`;
    const conversationId = "conv-snap";
    const db = new MessengerDatabase(accountKey);

    try {
      await db.conversations.put({
        accountKey,
        id: conversationId,
        title: "Snapshot Gap Chat",
        historyFromSeq: 1,
        unreadCount: 0,
        isGuest: false,
        isPinned: false,
        updatedAt: 1_000,
      });
      await db.syncCursors.put({ accountKey, conversationId, eventSeq: 2 });

      // Seed sent messages + optimistic mutations before gap sync
      await db.messages.bulkPut([
        {
          accountKey,
          localId: "m-edit",
          clientMessageId: "m-edit",
          serverId: "srv-snap-1",
          conversationId,
          content: "Исходный 1",
          contentBlocks: JSON.stringify([{ type: "text", text: "Исходный 1" }]),
          createdAt: 1_000,
          createdSeq: 1,
          revision: 1,
          sendStatus: "sent",
          isOutgoing: true,
          authorId: accountKey,
        },
        {
          accountKey,
          localId: "m-delete",
          clientMessageId: "m-delete",
          serverId: "srv-snap-2",
          conversationId,
          content: "Исходный 2",
          contentBlocks: JSON.stringify([{ type: "text", text: "Исходный 2" }]),
          createdAt: 2_000,
          createdSeq: 2,
          revision: 1,
          sendStatus: "sent",
          isOutgoing: true,
          authorId: accountKey,
        },
        {
          accountKey,
          localId: "m-cancel",
          clientMessageId: "m-cancel",
          conversationId,
          content: "Отменённый в полёте",
          createdAt: 3_000,
          revision: 1,
          deletedAt: 3_100,
          cancelPending: true,
          sendStatus: "sending",
          isOutgoing: true,
          authorId: accountKey,
        },
      ]);

      await editMessage(db, accountKey, {
        conversationId,
        localId: "m-edit",
        content: "Оптимистичная правка в офлайне",
      });
      await deleteMessage(db, accountKey, {
        conversationId,
        localId: "m-delete",
        authorId: accountKey,
      });

      let eventsCalls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";

          if (url.pathname === "/v1/sync/manifest") {
            return Response.json({
              conversations: [{ conversationId, lastEventSeq: 10, historyFromSeq: 1 }],
            });
          }
          if (url.pathname === "/v1/conversations") {
            return Response.json([
              { id: conversationId, type: "GROUP", title: "Snapshot Gap Chat", historyFromSeq: 1 },
            ]);
          }
          if (url.pathname === `/v1/conversations/${conversationId}/events`) {
            eventsCalls += 1;
            if (eventsCalls === 1) {
              // Trigger SnapshotRequiredError -> applySnapshot
              return Response.json({ events: [], snapshotRequired: true });
            }
            return Response.json([]);
          }
          if (url.pathname === `/v1/conversations/${conversationId}/snapshot`) {
            return Response.json({
              conversation: {
                id: conversationId,
                type: "GROUP",
                title: "Snapshot Gap Chat",
                lastEventSeq: 10,
              },
              membership: {
                historyFromSeq: 1,
                lastReadMessageSeq: 10,
                lastDeliveredMessageSeq: 10,
              },
              snapshotEventSeq: 10,
              messages: [
                {
                  id: "srv-snap-1",
                  clientMessageId: "m-edit",
                  senderId: accountKey,
                  createdSeq: 1,
                  createdAt: 1_000,
                  revision: 1,
                  content: { blocks: [{ type: "text", text: "Старый серверный текст 1" }] },
                },
                {
                  id: "srv-snap-2",
                  clientMessageId: "m-delete",
                  senderId: accountKey,
                  createdSeq: 2,
                  createdAt: 2_000,
                  revision: 1,
                  deletedAt: null,
                  content: { blocks: [{ type: "text", text: "Старый серверный текст 2" }] },
                },
              ],
            });
          }
          // Block outbox mutations temporarily with 401 so we can inspect post-snapshot DB state before flush completes
          if (method === "PATCH" || method === "DELETE") {
            return new Response(null, { status: 401 });
          }
          return Response.json({});
        }),
      );

      const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
      const sync = createSyncEngine({
        db,
        accountKey,
        userId: accountKey,
        http,
        wsBaseUrl: "wss://api.example.invalid/v1/ws",
      });

      try {
        await sync.synchronize();

        expect((await db.syncCursors.get([accountKey, conversationId]))?.eventSeq).toBe(10);

        const editedRow = (await db.messages.get("m-edit"))!;
        expect(editedRow.content).toBe("Оптимистичная правка в офлайне");
        expect(editedRow.revision).toBe(2);
        expect(editedRow.pendingEditId).toBeDefined();

        const deletedRow = (await db.messages.get("m-delete"))!;
        expect(deletedRow.deletedAt).toBeDefined();
        expect(deletedRow.content).toBe("");
        expect(deletedRow.pendingDeleteId).toBeDefined();

        const cancelledRow = (await db.messages.get("m-cancel"))!;
        expect(cancelledRow.cancelPending).toBe(true);
        expect(cancelledRow.deletedAt).toBeDefined();

        expect((await db.conversations.get(conversationId))?.lastMessagePreview).toBe(
          "Оптимистичная правка в офлайне",
        );
      } finally {
        await sync.stop();
      }
    } finally {
      await db.delete();
    }
  });
});

describe("Media message deletion, rollback & send-vs-delete races", () => {
  it("tombstones rich media+quote+forwarded message on DELETE and restores full contentBlocks, quoteText, forwardedFrom, mentions, and preview on 403 rejection", async () => {
    const accountKey = `del-media-${crypto.randomUUID()}`;
    const conversationId = "conv-del-media";
    const db = new MessengerDatabase(accountKey);

    try {
      await db.conversations.put({
        accountKey,
        id: conversationId,
        title: "Media Delete",
        lastMessagePreview: "Макет 🖼 Изображение",
        lastMessageAt: 2_000,
        unreadCount: 0,
        isGuest: false,
        isPinned: false,
        updatedAt: 2_000,
      });

      await db.messages.bulkPut([
        {
          accountKey,
          localId: "m-older",
          clientMessageId: "m-older",
          serverId: "srv-older",
          conversationId,
          content: "Предыдущее сообщение",
          createdAt: 1_000,
          createdSeq: 1,
          revision: 1,
          sendStatus: "sent",
          isOutgoing: false,
          authorId: "peer-1",
        },
        {
          accountKey,
          localId: "m-rich-ok",
          clientMessageId: "m-rich-ok",
          serverId: "srv-rich-ok",
          conversationId,
          content: "Подтверждённое удаление 🖼 Изображение",
          contentBlocks: JSON.stringify([
            { type: "text", text: "Подтверждённое удаление" },
            { type: "media", assetId: "asset-ok", presentation: "image" },
          ]),
          quoteText: "Цитата 1",
          forwardedFrom: {
            conversationId: "src-1",
            messageId: "orig-1",
            authorId: "author-1",
          },
          mentions: ["colleague-1"],
          createdAt: 1_500,
          createdSeq: 2,
          revision: 1,
          sendStatus: "sent",
          isOutgoing: true,
          authorId: accountKey,
        },
        {
          accountKey,
          localId: "m-rich-403",
          clientMessageId: "m-rich-403",
          serverId: "srv-rich-403",
          conversationId,
          content: "Макет 🖼 Изображение",
          contentBlocks: JSON.stringify([
            { type: "text", text: "Макет" },
            { type: "media", assetId: "asset-403", presentation: "image" },
          ]),
          quoteText: "Важная цитата",
          forwardedFrom: {
            conversationId: "src-conv",
            messageId: "src-msg",
            authorId: "orig-author",
            text: "Исходный макет",
          },
          mentions: ["user-1", "user-2"],
          createdAt: 2_000,
          createdSeq: 3,
          revision: 1,
          sendStatus: "sent",
          isOutgoing: true,
          authorId: accountKey,
        },
      ]);

      // 1) Successful delete of m-rich-ok
      await deleteMessage(db, accountKey, {
        conversationId,
        localId: "m-rich-ok",
        authorId: accountKey,
      });
      expect((await db.messages.get("m-rich-ok"))?.pendingDeleteId).toBeDefined();
      expect((await db.messages.get("m-rich-ok"))?.deletedAt).toBeDefined();

      const deletePaths: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (method === "DELETE" && url.pathname.endsWith("/srv-rich-ok")) {
            deletePaths.push(url.pathname);
            return new Response(null, { status: 204 });
          }
          if (method === "DELETE" && url.pathname.endsWith("/srv-rich-403")) {
            deletePaths.push(url.pathname);
            return new Response(JSON.stringify({ error: "forbidden" }), {
              status: 403,
              headers: { "Content-Type": "application/json" },
            });
          }
          // Simulate offline/forbidden history lookup so rollback relies on stored `previous` snapshot
          return new Response(null, { status: 403 });
        }),
      );

      const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
      const outbox = new OutboxProcessor({ db, accountKey, http });
      await outbox.flush();

      expect(deletePaths).toEqual([
        `/v1/conversations/${conversationId}/messages/srv-rich-ok`,
      ]);
      const confirmedTombstone = (await db.messages.get("m-rich-ok"))!;
      expect(confirmedTombstone.pendingDeleteId).toBeUndefined();
      expect(confirmedTombstone.deletedAt).toBeDefined();
      expect(confirmedTombstone.contentBlocks).toBeUndefined();

      // 2) Delete latest rich message -> rejected with 403 -> full rollback!
      await deleteMessage(db, accountKey, {
        conversationId,
        localId: "m-rich-403",
        authorId: accountKey,
      });

      const optimisticTombstone = (await db.messages.get("m-rich-403"))!;
      expect(optimisticTombstone.deletedAt).toBeDefined();
      expect(optimisticTombstone.contentBlocks).toBeUndefined();
      expect(optimisticTombstone.pendingDeleteId).toBeDefined();
      expect((await db.conversations.get(conversationId))?.lastMessagePreview).toBe(
        "Предыдущее сообщение",
      );

      await outbox.flush();

      expect(deletePaths).toContain(
        `/v1/conversations/${conversationId}/messages/srv-rich-403`,
      );
      expect(await db.outbox.count()).toBe(0);

      const restored = (await db.messages.get("m-rich-403"))!;
      expect(restored.deletedAt).toBeUndefined();
      expect(restored.pendingDeleteId).toBeUndefined();
      expect(restored.sendError).toBe("Не удалось удалить сообщение");
      expect(restored.content).toBe("Макет 🖼 Изображение");
      expect(readMessageBlocks(restored)).toEqual([
        { type: "text", text: "Макет" },
        { type: "media", assetId: "asset-403", presentation: "image" },
      ]);
      expect(restored.quoteText).toBe("Важная цитата");
      expect(restored.forwardedFrom).toEqual({
        conversationId: "src-conv",
        messageId: "src-msg",
        authorId: "orig-author",
        text: "Исходный макет",
      });
      expect(restored.mentions).toEqual(["user-1", "user-2"]);
      expect((await db.conversations.get(conversationId))?.lastMessagePreview).toBe(
        "Макет 🖼 Изображение",
      );
    } finally {
      await db.delete();
    }
  });

  it("Race 1: deleting a message while OutboxProcessor is mid-flight resolving replyToId aborts before POST /messages", async () => {
    const accountKey = `race-before-post-${crypto.randomUUID()}`;
    const conversationId = "conv-race-1";
    const db = new MessengerDatabase(accountKey);

    try {
      await db.conversations.put({
        accountKey,
        id: conversationId,
        title: "Race 1",
        lastMessagePreview: "Родительское сообщение",
        lastMessageAt: 1_000,
        unreadCount: 0,
        isGuest: false,
        isPinned: false,
        updatedAt: 1_000,
      });

      // Seed parent message without serverId so sendMessage keeps only replyToLocalId
      // on the outbox command; then mark parent sent before flush so resolveReplyServerId
      // hits db.messages.get(parentClientId) and yields a valid serverId.
      const parentClientId = "parent-msg-race-1";
      await db.messages.put({
        accountKey,
        localId: parentClientId,
        clientMessageId: parentClientId,
        conversationId,
        content: "Родительское сообщение",
        createdAt: 1_000,
        revision: 1,
        sendStatus: "queued",
        isOutgoing: true,
        authorId: accountKey,
      });
      const replyClientId = await sendMessage(db, accountKey, {
        conversationId,
        content: "Ответ, который удалят до POST",
        replyToLocalId: parentClientId,
        authorId: accountKey,
      });
      await db.messages.update(parentClientId, {
        serverId: "11111111-1111-4111-8111-111111111111",
        sendStatus: "sent",
        createdSeq: 1,
      });

      const replyLookupReached = createDeferred<void>();
      const releaseReplyLookup = createDeferred<void>();
      let paused = false;

      // Wrap Dexie table.get so the underlying readonly IDB transaction commits
      // before we pause, avoiding any IDB deadlock with deleteMessage's rw tx.
      const origGet = db.messages.get.bind(db.messages);
      vi.spyOn(db.messages, "get").mockImplementation((async (key: unknown) => {
        const result = await origGet(key as string);
        if (key === parentClientId && !paused) {
          paused = true;
          replyLookupReached.resolve();
          await releaseReplyLookup.promise;
        }
        return result;
      }) as typeof db.messages.get);

      const postedClientIds: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as { clientMessageId: string };
          postedClientIds.push(body.clientMessageId);
          return Response.json({
            id: "22222222-2222-4222-8222-222222222222",
            clientMessageId: body.clientMessageId,
            createdSeq: 2,
            eventSeq: 2,
            revision: 1,
          });
        }),
      );

      const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
      const outbox = new OutboxProcessor({ db, accountKey, http });

      const flushPromise = outbox.flush();
      await replyLookupReached.promise;

      // Reply outbox item is already claimed ("processing") and mid-flight in resolveReplyServerId
      const inFlightOutbox = await db.outbox.toArray();
      expect(inFlightOutbox).toHaveLength(1);
      expect(inFlightOutbox[0]?.status).toBe("processing");

      await deleteMessage(db, accountKey, {
        conversationId,
        localId: replyClientId,
        authorId: accountKey,
      });

      releaseReplyLookup.resolve();
      await flushPromise;

      // Reply POST was never called!
      expect(postedClientIds).toEqual([]);
      expect(await db.messages.get(replyClientId)).toBeUndefined();
      expect(await db.outbox.count()).toBe(0);
      expect((await db.conversations.get(conversationId))?.lastMessagePreview).toBe(
        "Родительское сообщение",
      );
    } finally {
      await db.delete();
    }
  });

  it("Race 2: deleting a message while POST /messages is in-flight sets cancelPending and automatically sends DELETE /messages/{serverId} upon POST ACK", async () => {
    const accountKey = `race-in-flight-${crypto.randomUUID()}`;
    const conversationId = "conv-race-2";
    const serverId = "33333333-3333-4333-8333-333333333333";
    const db = new MessengerDatabase(accountKey);

    try {
      await db.conversations.put({
        accountKey,
        id: conversationId,
        title: "Race 2",
        unreadCount: 0,
        isGuest: false,
        isPinned: false,
        updatedAt: 1_000,
      });

      const clientMessageId = await sendMessage(db, accountKey, {
        conversationId,
        content: "Случайно отправленное сообщение",
        authorId: accountKey,
      });

      const postStarted = createDeferred<void>();
      const releasePost = createDeferred<void>();
      const calls: Array<{ method: string; path: string }> = [];

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          calls.push({ method, path: url.pathname });

          if (method === "POST" && url.pathname === `/v1/conversations/${conversationId}/messages`) {
            postStarted.resolve();
            await releasePost.promise;
            return Response.json({
              id: serverId,
              clientMessageId,
              createdSeq: 9,
              eventSeq: 9,
              revision: 1,
            });
          }

          if (
            method === "DELETE" &&
            url.pathname === `/v1/conversations/${conversationId}/messages/${serverId}`
          ) {
            return new Response(null, { status: 204 });
          }

          return Response.json({});
        }),
      );

      const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
      const outbox = new OutboxProcessor({ db, accountKey, http });

      const flushPromise = outbox.flush();
      await postStarted.promise;

      expect((await db.messages.get(clientMessageId))?.sendStatus).toBe("sending");

      await deleteMessage(db, accountKey, {
        conversationId,
        localId: clientMessageId,
        authorId: accountKey,
      });

      const midFlightRow = (await db.messages.get(clientMessageId))!;
      expect(midFlightRow.cancelPending).toBe(true);
      expect(midFlightRow.deletedAt).toBeDefined();
      expect((await db.conversations.get(conversationId))?.lastMessagePreview).toBeUndefined();

      releasePost.resolve();
      await flushPromise;

      expect(calls).toEqual([
        { method: "POST", path: `/v1/conversations/${conversationId}/messages` },
        { method: "DELETE", path: `/v1/conversations/${conversationId}/messages/${serverId}` },
      ]);
      expect(await db.outbox.count()).toBe(0);

      const finalRow = (await db.messages.get(clientMessageId))!;
      expect(finalRow.serverId).toBe(serverId);
      expect(finalRow.deletedAt).toBeDefined();
      expect(finalRow.content).toBe("");
      expect(finalRow.cancelPending).toBeUndefined();
      expect(finalRow.pendingDeleteId).toBeUndefined();
    } finally {
      await db.delete();
    }
  });
});

describe("Forwarding ACK reconciliation", () => {
  it("strips extra forwardedFrom fields on wire and immediately projects server-cloned media blocks and authorId from POST 200 OK before WS delta", async () => {
    const accountKey = `fwd-ack-${crypto.randomUUID()}`;
    const conversationId = "conv-fwd-target";
    const db = new MessengerDatabase(accountKey);

    try {
      await db.conversations.put({
        accountKey,
        id: conversationId,
        title: "Target Chat",
        unreadCount: 0,
        isGuest: false,
        isPinned: false,
        updatedAt: 1_000,
      });

      const clientMessageId = await sendMessage(db, accountKey, {
        conversationId,
        content: "🖼 Изображение",
        authorId: accountKey,
        forwardedFrom: {
          conversationId: "src-chat",
          messageId: "src-msg-42",
          authorId: "client-cached-author",
          text: "Черновой сниппет",
        },
      });

      const wireBodies: Array<Record<string, unknown>> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          wireBodies.push(body);
          return Response.json({
            id: "srv-forwarded-1",
            clientMessageId,
            createdSeq: 12,
            eventSeq: 12,
            revision: 1,
            content: {
              blocks: [
                { type: "media", assetId: "cloned-asset", presentation: "image" },
                { type: "text", text: "Макет" },
              ],
              forwardedFrom: {
                conversationId: "src-chat",
                messageId: "src-msg-42",
                authorId: "orig-author",
              },
            },
          });
        }),
      );

      const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
      await new OutboxProcessor({ db, accountKey, http }).flush();

      expect(wireBodies).toHaveLength(1);
      expect(wireBodies[0]?.forwardedFrom).toEqual({
        conversationId: "src-chat",
        messageId: "src-msg-42",
      });

      const projected = (await db.messages.get(clientMessageId))!;
      expect(projected.sendStatus).toBe("sent");
      expect(projected.serverId).toBe("srv-forwarded-1");
      expect(readMessageBlocks(projected)).toEqual([
        { type: "media", assetId: "cloned-asset", presentation: "image" },
        { type: "text", text: "Макет" },
      ]);
      expect(projected.forwardedFrom).toEqual({
        conversationId: "src-chat",
        messageId: "src-msg-42",
        authorId: "orig-author",
        text: undefined,
      });
      expect((await db.conversations.get(conversationId))?.lastMessagePreview).toBe(
        "🖼 Изображение\nМакет",
      );
    } finally {
      await db.delete();
    }
  });

  it("marks message failed with 'Исходное сообщение недоступно' on 404 when forwarding a deleted source message", async () => {
    const accountKey = `fwd-404-${crypto.randomUUID()}`;
    const conversationId = "conv-fwd-404";
    const db = new MessengerDatabase(accountKey);

    try {
      const clientMessageId = await sendMessage(db, accountKey, {
        conversationId,
        content: "Пересланное сообщение",
        authorId: accountKey,
        forwardedFrom: {
          conversationId: "src-chat",
          messageId: "deleted-source-msg",
        },
      });

      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ error: "source_message_not_found" }), {
              status: 404,
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );

      const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
      await new OutboxProcessor({ db, accountKey, http }).flush();

      const failedRow = (await db.messages.get(clientMessageId))!;
      expect(failedRow.sendStatus).toBe("failed");
      expect(failedRow.sendError).toBe("Исходное сообщение недоступно");

      const outboxItems = await db.outbox.toArray();
      expect(outboxItems).toHaveLength(1);
      expect(outboxItems[0]?.status).toBe("failed");
    } finally {
      await db.delete();
    }
  });
});

describe("applyManifest vs applyEvent concurrency", () => {
  it("preserves unreadCount and lastMessagePreview incremented by applyEvent while synchronize() is in flight", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const accountKey = `manifest-race-${crypto.randomUUID()}`;
    const conversationId = "conv-manifest-race";
    const db = new MessengerDatabase(accountKey);

    try {
      await db.conversations.put({
        accountKey,
        id: conversationId,
        title: "Дежурная смена",
        historyFromSeq: 1,
        lastMessagePreview: "Старое сообщение",
        lastMessageAt: 1_000,
        lastReadMessageSeq: 81,
        unreadCount: 0,
        isGuest: false,
        isPinned: false,
        updatedAt: 1_000,
      });
      await db.syncCursors.put({ accountKey, conversationId, eventSeq: 81 });

      const cursorLookupReached = createDeferred<void>();
      const releaseCursorLookup = createDeferred<void>();
      let paused = false;

      const origCursorGet = db.syncCursors.get.bind(db.syncCursors);
      vi.spyOn(db.syncCursors, "get").mockImplementation((async (key: unknown) => {
        const result = await origCursorGet(key as [string, string]);
        if (
          !paused &&
          Array.isArray(key) &&
          key[0] === accountKey &&
          key[1] === conversationId
        ) {
          paused = true;
          cursorLookupReached.resolve();
          await releaseCursorLookup.promise;
        }
        return result;
      }) as typeof db.syncCursors.get);

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/sync/manifest") {
            return Response.json({
              conversations: [
                {
                  conversationId,
                  lastEventSeq: 81,
                  lastReadMessageSeq: 81,
                },
              ],
            });
          }
          if (url.pathname === "/v1/conversations") {
            return Response.json([
              {
                id: conversationId,
                type: "GROUP",
                title: "Дежурная смена",
                lastEventSeq: 81,
              },
            ]);
          }
          return Response.json([]);
        }),
      );

      const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
      const sync = createSyncEngine({
        db,
        accountKey,
        userId: accountKey,
        http,
        wsBaseUrl: "wss://api.example.invalid/v1/ws",
      });

      const syncPromise = sync.synchronize();
      await cursorLookupReached.promise;

      // Simulate concurrent live incoming message.created arriving while applyManifest
      // already read `existing` with unreadCount: 0.
      await applyEvent(
        db,
        accountKey,
        {
          eventId: "evt-82",
          conversationId,
          eventSeq: 82,
          type: "message.created",
          payload: {
            messageId: "msg-82",
            clientMessageId: "client-82",
            senderId: "peer-1",
            createdSeq: 82,
            createdAt: 2_000,
            revision: 1,
            content: {
              blocks: [{ type: "text", text: "Сообщение для уведомления" }],
            },
          },
        },
        accountKey,
        true,
      );

      releaseCursorLookup.resolve();
      await syncPromise;

      const updatedConv = (await db.conversations.get(conversationId))!;
      expect(updatedConv.unreadCount).toBe(1);
      expect(updatedConv.lastMessagePreview).toBe("Сообщение для уведомления");
      expect(updatedConv.lastMessageAt).toBe(2_000);
    } finally {
      await db.delete();
    }
  });
});
