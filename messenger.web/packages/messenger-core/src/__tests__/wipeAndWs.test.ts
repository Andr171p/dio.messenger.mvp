import { afterEach, describe, expect, it, vi } from "vitest";
import { MessengerDatabase, openMessengerDatabase } from "../storage/database.js";
import { createSyncEngine } from "../sync/syncEngine.js";
import { wipeConversation } from "../sync/wipeConversation.js";
import { HttpClient } from "../transport/httpClient.js";
import { normalizeDurableEvent } from "../transport/websocketClient.js";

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

  emitJson(frame: Record<string, unknown>) {
    this.emit("message", { data: JSON.stringify(frame) });
  }
}

afterEach(() => {
  FakeWebSocket.instances = [];
  vi.unstubAllGlobals();
});

describe("wipeConversation", () => {
  it("removes messages drafts outbox and cursor for conversation", async () => {
    const accountKey = "wipe-user";
    const conversationId = "conv-wipe";
    const db = openMessengerDatabase(`${accountKey}-wipe`);

    await db.messages.put({
      accountKey,
      localId: "m1",
      clientMessageId: "m1",
      conversationId,
      content: "secret",
      createdAt: Date.now(),
      revision: 1,
      sendStatus: "sent",
      isOutgoing: false,
      authorId: "a",
    });
    await db.drafts.put({
      id: `${accountKey}::${conversationId}`,
      accountKey,
      conversationId,
      content: "draft",
      updatedAt: Date.now(),
    });
    await db.outbox.put({
      id: "o1",
      accountKey,
      type: "message.send",
      status: "pending",
      attempts: 0,
      nextAttemptAt: Date.now(),
      createdAt: Date.now(),
      command: {
        type: "message.send",
        payload: {
          conversationId,
          clientMessageId: "c1",
          content: "x",
        },
      },
    });
    await db.syncCursors.put({ accountKey, conversationId, eventSeq: 3 });
    await db.voiceUploads.bulkPut(
      [conversationId, "other-chat"].map((id) => ({
        id,
        accountKey,
        conversationId: id,
        blob: new Blob(["voice"], { type: "audio/webm" }),
        contentType: "audio/webm",
        filename: "voice.webm",
        createdAt: Date.now(),
        send: {},
      })),
    );
    await db.conversations.put({
      accountKey,
      id: conversationId,
      title: "T",
      unreadCount: 0,
      isGuest: false,
      isPinned: false,
      updatedAt: Date.now(),
    });
    await db.scheduled.bulkPut(
      [conversationId, "other-chat"].map((id, index) => ({
        id: `sched-${index}`,
        conversationId: id,
        sendAt: new Date(Date.now() + 60_000).toISOString(),
        revision: 1,
        status: "pending" as const,
        payload: {
          clientMessageId: `sc-${index}`,
          blocks: [{ type: "text" as const, text: "scheduled" }],
        },
      })),
    );

    await wipeConversation(db, accountKey, conversationId);

    expect(await db.messages.count()).toBe(0);
    expect(await db.drafts.count()).toBe(0);
    expect(await db.outbox.count()).toBe(0);
    expect(await db.syncCursors.count()).toBe(0);
    expect(await db.voiceUploads.toCollection().primaryKeys()).toEqual(["other-chat"]);
    expect(await db.scheduled.toCollection().primaryKeys()).toEqual(["sched-1"]);
    expect(await db.conversations.get(conversationId)).toBeUndefined();
  });
});

describe("normalizeDurableEvent", () => {
  it("keeps outer envelope type for compact message.created", () => {
    const event = normalizeDurableEvent({
      id: "e1",
      type: "message.created",
      payload: {
        conversationId: "c1",
        eventSeq: 5,
        messageId: "m1",
        createdSeq: 5,
        senderId: "u1",
        clientMessageId: "cm1",
      },
    });
    expect(event).not.toBeNull();
    expect(event!.type).toBe("message.created");
    expect(event!.eventSeq).toBe(5);
    expect(event!.compact).toBe(true);
  });

  it("does not default deleted to message.created", () => {
    const event = normalizeDurableEvent({
      id: "e2",
      type: "message.deleted",
      payload: {
        conversationId: "c1",
        eventSeq: 6,
        messageId: "m1",
        createdSeq: 5,
      },
    });
    expect(event!.type).toBe("message.deleted");
  });

  it("ignores access.revoked (no eventSeq)", () => {
    expect(
      normalizeDurableEvent({
        type: "access.revoked",
        payload: { conversationId: "c1" },
      }),
    ).toBeNull();
  });
});

describe("Member removal flow & offline profiles isolation", () => {
  async function seedConversationData(
    db: MessengerDatabase,
    accountKey: string,
    conversationId: string,
    suffix: string,
  ) {
    await db.messages.put({
      accountKey,
      localId: `msg-${suffix}`,
      clientMessageId: `msg-${suffix}`,
      serverId: `srv-${suffix}`,
      conversationId,
      content: `Secret in ${conversationId}`,
      createdAt: 1_000,
      createdSeq: 1,
      revision: 1,
      sendStatus: "sent",
      isOutgoing: false,
      authorId: "peer-1",
    });
    await db.drafts.put({
      id: `${accountKey}::${conversationId}`,
      accountKey,
      conversationId,
      content: `Draft in ${conversationId}`,
      updatedAt: 1_000,
    });
    await db.outbox.put({
      id: `outbox-${suffix}`,
      accountKey,
      type: "message.send",
      status: "pending",
      attempts: 0,
      nextAttemptAt: Date.now() + 60_000,
      createdAt: 1_000,
      command: {
        type: "message.send",
        payload: {
          conversationId,
          clientMessageId: `pending-${suffix}`,
          content: "queued",
        },
      },
    });
    await db.syncCursors.put({
      accountKey,
      conversationId,
      eventSeq: 1,
    });
    await db.mediaUploads.put({
      id: `media-${suffix}`,
      accountKey,
      conversationId,
      clientMessageId: `pending-${suffix}`,
      blob: new Blob(["img"], { type: "image/png" }),
      contentType: "image/png",
      filename: "photo.png",
      createdAt: 1_000,
    });
    await db.voiceUploads.put({
      id: `voice-${suffix}`,
      accountKey,
      conversationId,
      blob: new Blob(["voice"], { type: "audio/webm" }),
      contentType: "audio/webm",
      filename: "voice.webm",
      createdAt: 1_000,
    });
    await db.scheduled.put({
      id: `sched-${suffix}`,
      conversationId,
      sendAt: new Date(Date.now() + 120_000).toISOString(),
      revision: 1,
      status: "pending",
      payload: {
        clientMessageId: `sched-client-${suffix}`,
        blocks: [{ type: "text", text: "Later" }],
      },
    });
  }

  it("wipes all conversation-scoped tables on WS access.revoked while preserving db.profiles and other conversations", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const accountKey = `revoked-ws-${crypto.randomUUID()}`;
    const revokedConvId = "group-revoked";
    const keptConvId = "group-kept";
    const db = new MessengerDatabase(accountKey);
    const revokedCallbacks: string[] = [];

    const scheduledRows = [
      {
        id: "sched-revoked",
        conversationId: revokedConvId,
        sendAt: new Date(Date.now() + 120_000).toISOString(),
        revision: 1,
        status: "pending" as const,
        payload: {
          clientMessageId: "sched-client-revoked",
          blocks: [{ type: "text" as const, text: "Later" }],
        },
      },
      {
        id: "sched-kept",
        conversationId: keptConvId,
        sendAt: new Date(Date.now() + 120_000).toISOString(),
        revision: 1,
        status: "pending" as const,
        payload: {
          clientMessageId: "sched-client-kept",
          blocks: [{ type: "text" as const, text: "Keep" }],
        },
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/ws/tickets") {
          return Response.json({
            ticket: "ws-ticket-1",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
        }
        if (url.pathname === "/v1/sync/manifest") {
          return Response.json({
            conversations: [
              { conversationId: revokedConvId, lastEventSeq: 1, historyFromSeq: 1 },
              { conversationId: keptConvId, lastEventSeq: 1, historyFromSeq: 1 },
            ],
          });
        }
        if (url.pathname === "/v1/conversations") {
          return Response.json([
            { id: revokedConvId, type: "GROUP", title: "Revoked Group", historyFromSeq: 1 },
            { id: keptConvId, type: "GROUP", title: "Kept Group", historyFromSeq: 1 },
          ]);
        }
        if (url.pathname === "/v1/scheduled-messages") {
          return Response.json(scheduledRows);
        }
        if (url.pathname.endsWith("/events")) {
          return Response.json([]);
        }
        return Response.json({});
      }),
    );

    const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
    const engine = createSyncEngine({
      db,
      accountKey,
      userId: "me-1",
      http,
      wsBaseUrl: "wss://api.example.invalid/v1/ws",
      onAccessRevoked: (id) => revokedCallbacks.push(id),
    });

    try {
      await db.profiles.bulkPut([
        { accountKey, id: "colleague-1", fullName: "Анна Смирнова", username: "asmirnova" },
        { accountKey, id: "colleague-2", fullName: "Пётр Иванов", username: "pivanov" },
      ]);

      await engine.start();
      await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));

      await seedConversationData(db, accountKey, revokedConvId, "revoked");
      await seedConversationData(db, accountKey, keptConvId, "kept");

      FakeWebSocket.instances[0]!.emitJson({
        type: "access.revoked",
        payload: { conversationId: revokedConvId },
      });

      await vi.waitFor(async () => {
        expect(await db.conversations.get(revokedConvId)).toBeUndefined();
      });

      expect(revokedCallbacks).toEqual([revokedConvId]);

      // All conversation-scoped tables wiped for revokedConvId
      expect(
        await db.messages
          .where("[accountKey+conversationId]")
          .equals([accountKey, revokedConvId])
          .count(),
      ).toBe(0);
      expect(
        await db.drafts
          .where("[accountKey+conversationId]")
          .equals([accountKey, revokedConvId])
          .count(),
      ).toBe(0);
      expect(await db.outbox.get("outbox-revoked")).toBeUndefined();
      expect(await db.syncCursors.get([accountKey, revokedConvId])).toBeUndefined();
      expect(await db.mediaUploads.get("media-revoked")).toBeUndefined();
      expect(await db.voiceUploads.get("voice-revoked")).toBeUndefined();
      expect(await db.scheduled.get("sched-revoked")).toBeUndefined();

      // Other conversation remains intact across all tables
      expect(await db.conversations.get(keptConvId)).toBeDefined();
      expect(
        await db.messages
          .where("[accountKey+conversationId]")
          .equals([accountKey, keptConvId])
          .count(),
      ).toBe(1);
      expect(await db.drafts.get(`${accountKey}::${keptConvId}`)).toBeDefined();
      expect(await db.outbox.get("outbox-kept")).toBeDefined();
      expect(await db.syncCursors.get([accountKey, keptConvId])).toBeDefined();
      expect(await db.mediaUploads.get("media-kept")).toBeDefined();
      expect(await db.voiceUploads.get("voice-kept")).toBeDefined();
      expect(await db.scheduled.get("sched-kept")).toBeDefined();

      // Account-scoped offline profiles directory is preserved
      expect(await db.profiles.toArray()).toEqual([
        { accountKey, id: "colleague-1", fullName: "Анна Смирнова", username: "asmirnova" },
        { accountKey, id: "colleague-2", fullName: "Пётр Иванов", username: "pivanov" },
      ]);
    } finally {
      await engine.stop();
      await db.delete();
    }
  });

  it("defense-in-depth: revokes and wipes conversation on durable self member.removed event and on offline reconnect omitting conversation from manifest", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const accountKey = `revoked-fallback-${crypto.randomUUID()}`;
    const userId = "user-self";
    const eventRemovedConv = "group-self-event";
    const manifestOmittedConv = "group-manifest-omitted";
    const remainingConv = "group-remaining";
    const db = new MessengerDatabase(accountKey);
    const revokedCallbacks: string[] = [];
    const membershipCallbacks: string[] = [];

    let manifestList = [
      { conversationId: eventRemovedConv, lastEventSeq: 1, historyFromSeq: 1 },
      { conversationId: manifestOmittedConv, lastEventSeq: 1, historyFromSeq: 1 },
      { conversationId: remainingConv, lastEventSeq: 1, historyFromSeq: 1 },
    ];
    let selfRemovalEvents: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/ws/tickets") {
          return Response.json({
            ticket: "ws-ticket-2",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
        }
        if (url.pathname === "/v1/sync/manifest") {
          return Response.json({ conversations: manifestList });
        }
        if (url.pathname === "/v1/conversations") {
          return Response.json([
            { id: eventRemovedConv, type: "GROUP", title: "Self Removed", historyFromSeq: 1 },
            { id: manifestOmittedConv, type: "GROUP", title: "Omitted Offline", historyFromSeq: 1 },
            { id: remainingConv, type: "GROUP", title: "Remaining", historyFromSeq: 1 },
          ]);
        }
        if (url.pathname === "/v1/scheduled-messages") {
          return Response.json([]);
        }
        if (url.pathname === `/v1/conversations/${eventRemovedConv}/events`) {
          return Response.json(selfRemovalEvents);
        }
        if (url.pathname.endsWith("/events")) {
          return Response.json([]);
        }
        return Response.json({});
      }),
    );

    const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
    const engine = createSyncEngine({
      db,
      accountKey,
      userId,
      http,
      wsBaseUrl: "wss://api.example.invalid/v1/ws",
      onAccessRevoked: (id) => revokedCallbacks.push(id),
      onMembershipChanged: (id) => membershipCallbacks.push(id),
    });

    try {
      await db.profiles.put({
        accountKey,
        id: "admin-1",
        fullName: "Администратор",
      });
      await engine.start();
      await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));

      await seedConversationData(db, accountKey, eventRemovedConv, "self-ev");
      await seedConversationData(db, accountKey, manifestOmittedConv, "omitted");
      await seedConversationData(db, accountKey, remainingConv, "remain");

      // Path 1: Durable member.removed event for current userId
      selfRemovalEvents = [
        {
          id: "ev-self-kick",
          conversationId: eventRemovedConv,
          seq: 2,
          type: "member.removed",
          payload: { principalId: userId },
        },
      ];
      FakeWebSocket.instances[0]!.emitJson({
        id: "ev-self-kick",
        type: "member.removed",
        payload: {
          conversationId: eventRemovedConv,
          eventSeq: 2,
          principalId: userId,
        },
      });

      await vi.waitFor(async () => {
        expect(await db.conversations.get(eventRemovedConv)).toBeUndefined();
      });
      expect(revokedCallbacks).toContain(eventRemovedConv);
      expect(membershipCallbacks).toContain(eventRemovedConv);
      expect(
        await db.messages
          .where("[accountKey+conversationId]")
          .equals([accountKey, eventRemovedConv])
          .count(),
      ).toBe(0);
      expect(await db.drafts.get(`${accountKey}::${eventRemovedConv}`)).toBeUndefined();

      // Path 2: Offline reconnect where /v1/sync/manifest omits manifestOmittedConv
      manifestList = [{ conversationId: remainingConv, lastEventSeq: 1, historyFromSeq: 1 }];
      await engine.synchronize();

      expect(revokedCallbacks).toContain(manifestOmittedConv);
      expect(await db.conversations.get(manifestOmittedConv)).toBeUndefined();
      expect(
        await db.messages
          .where("[accountKey+conversationId]")
          .equals([accountKey, manifestOmittedConv])
          .count(),
      ).toBe(0);
      expect(await db.outbox.get("outbox-omitted")).toBeUndefined();

      // Remaining conversation and profiles remain intact
      expect(await db.conversations.get(remainingConv)).toBeDefined();
      expect(await db.profiles.get([accountKey, "admin-1"])).toMatchObject({
        fullName: "Администратор",
      });
    } finally {
      await engine.stop();
      await db.delete();
    }
  });

  it("decrements memberCount, clears removed member typing/recording presence, and fires onMembershipChanged on peer member.removed; increments memberCount and sets hasExternalMembers on guest member.joined", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const accountKey = `member-delta-${crypto.randomUUID()}`;
    const conversationId = "group-members";
    const db = new MessengerDatabase(accountKey);
    const membershipChanges: string[] = [];

    let pendingEvents: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/ws/tickets") {
          return Response.json({
            ticket: "ws-ticket-3",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
        }
        if (url.pathname === "/v1/sync/manifest") {
          return Response.json({
            conversations: [{ conversationId, lastEventSeq: 1, historyFromSeq: 1 }],
          });
        }
        if (url.pathname === "/v1/conversations") {
          return Response.json([
            {
              id: conversationId,
              type: "GROUP",
              title: "Project Team",
              historyFromSeq: 1,
              memberCount: 4,
              hasExternalMembers: false,
            },
          ]);
        }
        if (url.pathname === "/v1/scheduled-messages") {
          return Response.json([]);
        }
        if (url.pathname === `/v1/conversations/${conversationId}/events`) {
          const afterSeq = Number(url.searchParams.get("afterSeq") ?? "0");
          return Response.json(pendingEvents.filter((e) => Number(e.seq) > afterSeq));
        }
        return Response.json({});
      }),
    );

    const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
    const engine = createSyncEngine({
      db,
      accountKey,
      userId: "user-me",
      http,
      wsBaseUrl: "wss://api.example.invalid/v1/ws",
      onMembershipChanged: (id) => membershipChanges.push(id),
    });

    try {
      await engine.start();
      await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
      await db.syncCursors.put({ accountKey, conversationId, eventSeq: 1 });

      const ws = FakeWebSocket.instances[0]!;

      // Activate typing for both bob and alice, plus voice recording for bob
      ws.emitJson({
        type: "typing.updated",
        payload: { conversationId, userIds: ["member-alice", "member-bob"], active: true },
      });
      ws.emitJson({
        type: "recording_audio.updated",
        payload: { conversationId, userId: "member-bob", active: true },
      });

      expect(engine.getTyping(conversationId)?.userIds).toEqual([
        "member-alice",
        "member-bob",
      ]);
      expect(engine.getRecordingAudio(conversationId)?.userIds).toEqual(["member-bob"]);

      // 1) Pull member.removed for member-bob
      pendingEvents = [
        {
          id: "ev-remove-bob",
          conversationId,
          seq: 2,
          type: "member.removed",
          payload: { principalId: "member-bob" },
        },
      ];
      ws.emitJson({
        id: "ev-remove-bob",
        type: "member.removed",
        payload: { conversationId, eventSeq: 2, principalId: "member-bob" },
      });

      await vi.waitFor(async () => {
        expect((await db.conversations.get(conversationId))?.memberCount).toBe(3);
      });

      // Removed member's typing and recording activity cleared immediately (alice remains typing)
      expect(engine.getTyping(conversationId)?.userIds).toEqual(["member-alice"]);
      expect(engine.getRecordingAudio(conversationId)).toBeUndefined();
      expect(membershipChanges).toEqual([conversationId]);

      // 2) Pull member.joined for a guest member
      pendingEvents.push({
        id: "ev-join-guest",
        conversationId,
        seq: 3,
        type: "member.joined",
        payload: { principalId: "external-guest-1", role: "guest" },
      });
      ws.emitJson({
        id: "ev-join-guest",
        type: "member.joined",
        payload: {
          conversationId,
          eventSeq: 3,
          principalId: "external-guest-1",
          role: "guest",
        },
      });

      await vi.waitFor(async () => {
        const updated = await db.conversations.get(conversationId);
        expect(updated?.memberCount).toBe(4);
        expect(updated?.hasExternalMembers).toBe(true);
      });

      const afterGuestJoin = (await db.conversations.get(conversationId))!;
      expect(afterGuestJoin.isGuest).toBe(true);
      expect(membershipChanges).toEqual([conversationId, conversationId]);
    } finally {
      await engine.stop();
      await db.delete();
    }
  });
});

