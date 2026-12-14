import { describe, expect, it } from "vitest";
import { deleteMessage } from "../commands/deleteMessage.js";
import { recomputeConversationPreview } from "../commands/conversationPreview.js";
import { openMessengerDatabase } from "../storage/database.js";

describe("conversation preview recompute", () => {
  it("falls back to the previous message after deleting the last one", async () => {
    const accountKey = `preview-${crypto.randomUUID()}`;
    const conversationId = "conv-preview";
    const authorId = "user-1";
    const db = openMessengerDatabase(accountKey);
    await db.conversations.put({
      accountKey,
      id: conversationId,
      title: "Беседа",
      unreadCount: 0,
      isGuest: false,
      isPinned: false,
      updatedAt: 1,
    });

    const base = {
      accountKey,
      conversationId,
      revision: 1,
      sendStatus: "sent" as const,
      deliveryStatus: "sent" as const,
      isOutgoing: true,
      authorId,
    };

    await db.messages.put({
      ...base,
      localId: "m1",
      clientMessageId: "m1",
      serverId: "srv-1",
      content: "Первое сообщение",
      createdAt: 1000,
      createdSeq: 1,
    });
    await db.messages.put({
      ...base,
      localId: "m2",
      clientMessageId: "m2",
      serverId: "srv-2",
      content: "Второе сообщение",
      createdAt: 2000,
      createdSeq: 2,
    });

    await recomputeConversationPreview(db, accountKey, conversationId);
    expect((await db.conversations.get(conversationId))?.lastMessagePreview).toBe(
      "Второе сообщение",
    );

    await deleteMessage(db, accountKey, {
      conversationId,
      localId: "m2",
      authorId,
    });

    const conv = await db.conversations.get(conversationId);
    expect(conv?.lastMessagePreview).toBe("Первое сообщение");
    expect(conv?.lastMessageAt).toBe(1000);
  });

  it("prefers the newest local pending message over server history", async () => {
    const accountKey = `preview-${crypto.randomUUID()}`;
    const conversationId = "conv-preview-pending";
    const authorId = "user-1";
    const db = openMessengerDatabase(accountKey);
    await db.conversations.put({
      accountKey,
      id: conversationId,
      title: "Беседа",
      unreadCount: 0,
      isGuest: false,
      isPinned: false,
      updatedAt: 1,
    });

    await db.messages.put({
      accountKey,
      conversationId,
      localId: "srv",
      clientMessageId: "srv",
      serverId: "srv-1",
      content: "Серверное",
      createdAt: 1000,
      createdSeq: 1,
      revision: 1,
      sendStatus: "sent",
      deliveryStatus: "sent",
      isOutgoing: true,
      authorId,
    });
    await db.messages.put({
      accountKey,
      conversationId,
      localId: "pending",
      clientMessageId: "pending",
      content: "Ещё не отправлено",
      createdAt: 2000,
      revision: 1,
      sendStatus: "uploading",
      isOutgoing: true,
      authorId,
    });

    await recomputeConversationPreview(db, accountKey, conversationId);

    const conv = await db.conversations.get(conversationId);
    expect(conv?.lastMessagePreview).toBe("Ещё не отправлено");
    expect(conv?.lastMessageAt).toBe(2000);
  });
});
