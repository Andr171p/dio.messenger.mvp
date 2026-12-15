import { describe, expect, it } from "vitest";
import { applyEvent } from "../sync/applyEvent.js";
import { SyncGapError } from "../sync/errors.js";
import { openMessengerDatabase } from "../storage/database.js";

describe("applyEvent", () => {
  const accountKey = "user-1";
  const conversationId = "conv-1";

  it("advances cursor when event is sequential", async () => {
    const db = openMessengerDatabase(`${accountKey}-sequential`);
    await applyEvent(db, accountKey, {
      conversationId,
      eventSeq: 1,
      eventId: "e1",
      type: "message.created",
      payload: {
        messageId: "m1",
        clientMessageId: "c1",
        content: "Hi",
        authorId: "a1",
        createdSeq: 1,
        isOutgoing: false,
      },
    });

    const cursor = await db.syncCursors.get([accountKey, conversationId]);
    expect(cursor?.eventSeq).toBe(1);
    const message = await db.messages.where("localId").equals("c1").first();
    expect(message?.content).toBe("Hi");
  });

  it("ignores duplicate events", async () => {
    const db = openMessengerDatabase(`${accountKey}-dup`);
    const event = {
      conversationId,
      eventSeq: 1,
      eventId: "e1",
      type: "message.created" as const,
      payload: {
        messageId: "m1",
        content: "Once",
        authorId: "a1",
        createdSeq: 1,
      },
    };
    await applyEvent(db, accountKey, event);
    await applyEvent(db, accountKey, event);
    const count = await db.messages.count();
    expect(count).toBe(1);
  });

  it("throws on gap", async () => {
    const db = openMessengerDatabase(`${accountKey}-gap`);
    await expect(
      applyEvent(db, accountKey, {
        conversationId,
        eventSeq: 2,
        eventId: "e2",
        type: "message.created",
        payload: { messageId: "m2", content: "late", authorId: "a1" },
      }),
    ).rejects.toBeInstanceOf(SyncGapError);
  });

  it("ignores events before conversation historyFromSeq when requireConversation is true", async () => {
    const db = openMessengerDatabase(`${accountKey}-cutover`);
    await db.conversations.put({
      accountKey,
      id: conversationId,
      kind: "direct",
      title: "Peer",
      historyFromSeq: 10,
      unreadCount: 0,
      isGuest: false,
      isPinned: false,
      updatedAt: Date.now(),
    });
    await db.syncCursors.put({ accountKey, conversationId, eventSeq: 8 });

    await applyEvent(
      db,
      accountKey,
      {
        conversationId,
        eventSeq: 9,
        eventId: "e9",
        type: "message.created",
        payload: {
          messageId: "m9",
          clientMessageId: "c9",
          content: "Old hidden",
          authorId: "a1",
          createdSeq: 9,
        },
      },
      accountKey,
      true,
    );

    expect(
      await db.messages
        .where("[accountKey+conversationId]")
        .equals([accountKey, conversationId])
        .count(),
    ).toBe(0);
    expect((await db.syncCursors.get([accountKey, conversationId]))?.eventSeq).toBe(8);

    await db.syncCursors.put({ accountKey, conversationId, eventSeq: 9 });
    await applyEvent(
      db,
      accountKey,
      {
        conversationId,
        eventSeq: 10,
        eventId: "e10",
        type: "message.created",
        payload: {
          messageId: "m10",
          clientMessageId: "c10",
          content: "Visible",
          authorId: "a1",
          createdSeq: 10,
        },
      },
      accountKey,
      true,
    );

    expect(
      await db.messages
        .where("[accountKey+conversationId]")
        .equals([accountKey, conversationId])
        .count(),
    ).toBe(1);
    expect((await db.syncCursors.get([accountKey, conversationId]))?.eventSeq).toBe(10);
  });
});