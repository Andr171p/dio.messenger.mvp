import { afterEach, describe, expect, it, vi } from "vitest";
import { MessengerDatabase } from "../storage/database.js";
import { createSyncEngine } from "../sync/syncEngine.js";
import { HttpClient } from "../transport/httpClient.js";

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

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

describe("conversation visibility and syncEngine", () => {
  afterEach(() => {
    FakeWebSocket.instances = [];
    vi.unstubAllGlobals();
  });

  it("hides, leaves, unblocks, and fetches blocked conversations", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const accountKey = crypto.randomUUID();
    const db = new MessengerDatabase(accountKey);
    const revoked: string[] = [];
    const requests: { method: string; path: string; body?: unknown }[] = [];

    let manifestChats: { conversationId: string; lastEventSeq: number; historyFromSeq: number }[] = [
      { conversationId: "direct-1", lastEventSeq: 3, historyFromSeq: 1 },
      { conversationId: "group-1", lastEventSeq: 5, historyFromSeq: 1 },
    ];
    let directoryChats = [
      { id: "direct-1", type: "DIRECT", title: null, peerId: "peer-1", historyFromSeq: 1 },
      { id: "group-1", type: "GROUP", title: "Ops", historyFromSeq: 1 },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ method, path: url.pathname, body });

        if (url.pathname === "/v1/ws/tickets") {
          return Response.json({ ticket: "t1", expiresAt: new Date(Date.now() + 60_000).toISOString() });
        }
        if (url.pathname === "/v1/sync/manifest") {
          return Response.json({ conversations: manifestChats });
        }
        if (url.pathname === "/v1/conversations") {
          return Response.json(directoryChats);
        }
        if (url.pathname.endsWith("/events")) {
          return Response.json([]);
        }
        if (url.pathname === "/v1/conversations/direct-1/hide") {
          manifestChats = manifestChats.filter((c) => c.conversationId !== "direct-1");
          directoryChats = directoryChats.filter((c) => c.id !== "direct-1");
          return new Response(null, { status: 204 });
        }
        if (url.pathname === "/v1/conversations/group-1/leave") {
          manifestChats = manifestChats.filter((c) => c.conversationId !== "group-1");
          directoryChats = directoryChats.filter((c) => c.id !== "group-1");
          return new Response(null, { status: 204 });
        }
        if (url.pathname === "/v1/blocked-conversations" && method === "GET") {
          return Response.json([
            { conversationId: "direct-1", type: "direct", title: null, peerId: "peer-1" },
          ]);
        }
        if (url.pathname === "/v1/blocked-conversations/direct-1" && method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        return Response.json({});
      }),
    );

    const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
    const engine = createSyncEngine({
      db,
      accountKey,
      userId: "user-1",
      http,
      wsBaseUrl: "wss://api.example.invalid/v1/ws",
      onAccessRevoked: (id) => revoked.push(id),
    });

    try {
      await engine.start();
      await db.messages.put({
        accountKey,
        localId: "m-old",
        clientMessageId: "m-old",
        conversationId: "direct-1",
        content: "secret",
        createdAt: Date.now(),
        createdSeq: 3,
        revision: 1,
        sendStatus: "sent",
        isOutgoing: false,
        authorId: "peer-1",
      });
      await db.scheduled.put({
        id: "sched-direct",
        conversationId: "direct-1",
        sendAt: new Date(Date.now() + 60_000).toISOString(),
        revision: 1,
        status: "pending",
        payload: { clientMessageId: "sc1", blocks: [{ type: "text", text: "later" }] },
      });

      await engine.hideConversation("direct-1", true);
      expect(requests).toContainEqual({
        method: "POST",
        path: "/v1/conversations/direct-1/hide",
        body: { block: true },
      });
      expect(revoked).toContain("direct-1");
      expect(await db.conversations.get("direct-1")).toBeUndefined();
      expect(
        await db.messages
          .where("[accountKey+conversationId]")
          .equals([accountKey, "direct-1"])
          .count(),
      ).toBe(0);
      expect(await db.scheduled.where("conversationId").equals("direct-1").count()).toBe(0);

      await engine.leaveConversation("group-1", "successor-2", true);
      expect(requests).toContainEqual({
        method: "POST",
        path: "/v1/conversations/group-1/leave",
        body: { successorId: "successor-2", block: true },
      });
      expect(revoked).toContain("group-1");
      expect(await db.conversations.get("group-1")).toBeUndefined();

      const blocked = await engine.fetchBlockedConversations();
      expect(blocked).toEqual([
        { conversationId: "direct-1", type: "direct", title: null, peerId: "peer-1" },
      ]);

      await engine.unblockConversation("direct-1");
      await flushMicrotasks();
      expect(requests.some((r) => r.method === "DELETE" && r.path === "/v1/blocked-conversations/direct-1")).toBe(
        true,
      );
    } finally {
      await engine.stop();
      await db.delete();
    }
  });

  it("wipes stale history on WS conversation.visibility_changed cutover and filters loadHistory", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const accountKey = crypto.randomUUID();
    const db = new MessengerDatabase(accountKey);
    const revoked: string[] = [];

    let manifest = [{ conversationId: "direct-1", lastEventSeq: 2, historyFromSeq: 1 }];
    let directory = [
      {
        id: "direct-1",
        type: "DIRECT",
        title: null,
        peerId: "peer-1",
        historyFromSeq: 1,
        blockedByMe: false,
        blockedByPeer: false,
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/ws/tickets") {
          return Response.json({ ticket: "t1", expiresAt: new Date(Date.now() + 60_000).toISOString() });
        }
        if (url.pathname === "/v1/sync/manifest") {
          return Response.json({ conversations: manifest });
        }
        if (url.pathname === "/v1/conversations") {
          return Response.json(directory);
        }
        if (url.pathname === "/v1/conversations/direct-1/events") {
          return Response.json([
            {
              id: "ev-2",
              conversationId: "direct-1",
              seq: 2,
              type: "message.created",
              payload: {
                messageId: "m-2",
                createdSeq: 2,
                senderId: "peer-1",
                clientMessageId: "c-2",
                content: { blocks: [{ type: "text", text: "old" }] },
              },
            },
          ]);
        }
        if (url.pathname === "/v1/conversations/direct-1/snapshot") {
          return Response.json({
            conversation: { id: "direct-1", type: "DIRECT", title: null, lastEventSeq: 4 },
            membership: { historyFromSeq: 4, lastReadMessageSeq: 0, lastDeliveredMessageSeq: 0 },
            snapshotEventSeq: 4,
            messages: [
              {
                id: "m-4",
                conversationId: "direct-1",
                senderId: "peer-1",
                clientMessageId: "c-4",
                createdSeq: 4,
                revision: 1,
                content: { blocks: [{ type: "text", text: "after reopen" }] },
                createdAt: new Date().toISOString(),
              },
            ],
          });
        }
        if (url.pathname === "/v1/conversations/direct-1/messages") {
          return Response.json([
            {
              id: "m-2",
              conversationId: "direct-1",
              senderId: "peer-1",
              clientMessageId: "c-2",
              createdSeq: 2,
              revision: 1,
              content: { blocks: [{ type: "text", text: "leaked pre-cutover" }] },
              createdAt: new Date().toISOString(),
            },
            {
              id: "m-4",
              conversationId: "direct-1",
              senderId: "peer-1",
              clientMessageId: "c-4",
              createdSeq: 4,
              revision: 1,
              content: { blocks: [{ type: "text", text: "after reopen" }] },
              createdAt: new Date().toISOString(),
            },
          ]);
        }
        return Response.json({});
      }),
    );

    const http = new HttpClient({ baseUrl: "https://api.example.invalid" });
    const engine = createSyncEngine({
      db,
      accountKey,
      userId: "user-1",
      http,
      wsBaseUrl: "wss://api.example.invalid/v1/ws",
      onAccessRevoked: (id) => revoked.push(id),
    });

    try {
      await engine.start();
      await db.drafts.put({
        id: `${accountKey}::direct-1`,
        accountKey,
        conversationId: "direct-1",
        content: "old draft",
        updatedAt: Date.now(),
      });
      await db.scheduled.put({
        id: "sched-old",
        conversationId: "direct-1",
        sendAt: new Date(Date.now() + 60_000).toISOString(),
        revision: 1,
        status: "pending",
        payload: { clientMessageId: "sc1", blocks: [{ type: "text", text: "old" }] },
      });

      // Another device hid and peer reopened the chat -> historyFromSeq jumped to 4.
      manifest = [{ conversationId: "direct-1", lastEventSeq: 4, historyFromSeq: 4 }];
      directory = [
        {
          id: "direct-1",
          type: "DIRECT",
          title: null,
          peerId: "peer-1",
          historyFromSeq: 4,
          blockedByMe: false,
          blockedByPeer: false,
        },
      ];

      FakeWebSocket.instances[0]!.emitJson({
        type: "conversation.visibility_changed",
        payload: { conversationId: "direct-1" },
      });
      await vi.waitFor(async () => {
        const conv = await db.conversations.get("direct-1");
        expect(conv?.historyFromSeq).toBe(4);
      });

      expect(revoked).toContain("direct-1");
      expect(await db.drafts.count()).toBe(0);
      expect(await db.scheduled.count()).toBe(0);
      const msgs = await db.messages
        .where("[accountKey+conversationId]")
        .equals([accountKey, "direct-1"])
        .toArray();
      expect(msgs.map((m) => m.createdSeq)).toEqual([4]);

      const page = await engine.loadHistory("direct-1");
      expect(page.map((m) => m.createdSeq)).toEqual([4]);
      const storedAfterLoad = await db.messages
        .where("[accountKey+conversationId]")
        .equals([accountKey, "direct-1"])
        .toArray();
      expect(storedAfterLoad.map((m) => m.createdSeq)).toEqual([4]);
    } finally {
      await engine.stop();
      await db.delete();
    }
  });

  it("prevents stale in-flight manifest from restoring a newly revoked conversation", async () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const accountKey = crypto.randomUUID();
    const db = new MessengerDatabase(accountKey);

    let releaseManifest!: () => void;
    const manifestGate = new Promise<void>((resolve) => {
      releaseManifest = resolve;
    });
    let manifestCall = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/ws/tickets") {
          return Response.json({ ticket: "t1", expiresAt: new Date(Date.now() + 60_000).toISOString() });
        }
        if (url.pathname === "/v1/sync/manifest") {
          manifestCall += 1;
          if (manifestCall === 2) {
            await manifestGate;
            return Response.json({
              conversations: [{ conversationId: "direct-1", lastEventSeq: 1, historyFromSeq: 1 }],
            });
          }
          if (manifestCall >= 3) {
            return Response.json({ conversations: [] });
          }
          return Response.json({
            conversations: [{ conversationId: "direct-1", lastEventSeq: 1, historyFromSeq: 1 }],
          });
        }
        if (url.pathname === "/v1/conversations") {
          return Response.json([{ id: "direct-1", type: "DIRECT", title: null, peerId: "peer-1" }]);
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
      userId: "user-1",
      http,
      wsBaseUrl: "wss://api.example.invalid/v1/ws",
    });

    try {
      await engine.start();
      expect(await db.conversations.get("direct-1")).toBeDefined();

      const inFlightSync = engine.synchronize();
      await vi.waitFor(() => expect(manifestCall).toBe(2));

      // Revocation happens while manifest #2 is still in-flight.
      FakeWebSocket.instances[0]!.emitJson({
        type: "access.revoked",
        payload: { conversationId: "direct-1" },
      });
      await vi.waitFor(async () => {
        expect(await db.conversations.get("direct-1")).toBeUndefined();
      });

      releaseManifest();
      await inFlightSync;

      expect(await db.conversations.get("direct-1")).toBeUndefined();
    } finally {
      await engine.stop();
      await db.delete();
    }
  });
});
