import { projectContent, projectMessage } from "./projectMessage.js";
import { recomputeConversationPreview } from "../commands/conversationPreview.js";
import { enqueueDelete, tombstone } from "../commands/deleteMessage.js";
import type { AccountKey, ConversationEvent } from "../models/types.js";
import type { MessengerDatabase } from "../storage/database.js";

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" ? value : undefined;
}

export async function applyEventProjection(
  db: MessengerDatabase,
  accountKey: AccountKey,
  event: ConversationEvent,
  currentUserId?: string,
): Promise<void> {
  const payload = event.payload;

  switch (event.type) {
    case "poll.created":
    case "poll.option_added":
    case "poll.voted":
    case "poll.closed": {
      const id = asString(payload.pollId);
      if (!id) return;
      const existing = await db.polls.get(id);
      await db.polls.put({
        ...existing,
        id,
        conversationId: event.conversationId,
        eventSeq: Math.max(existing?.eventSeq ?? 0, event.eventSeq),
      });
      return;
    }
    case "message.created": {
      const message = projectMessage(
        {
          id: asString(payload.messageId),
          clientMessageId: asString(payload.clientMessageId),
          senderId:
            asString(payload.senderId) ?? asString(payload.authorId) ?? "unknown",
          senderDisplayName:
            asString(payload.senderDisplayName) ?? asString(payload.authorName),
          createdSeq: asNumber(payload.createdSeq) ?? 0,
          createdAt: asNumber(payload.createdAt) ?? asString(payload.createdAt),
          revision: asNumber(payload.revision),
          content: payload.content ?? payload,
          threadId: asString(payload.threadId),
          replyToId: asString(payload.replyToId),
        },
        accountKey,
        event.conversationId,
        currentUserId,
      );
      const existing = await db.messages.get(message.localId);
      if (existing?.cancelPending && message.authorId === existing.authorId && message.conversationId === existing.conversationId) {
        await enqueueDelete(db, message);
        return;
      }
      if (existing && (existing.deletedAt || existing.revision > message.revision)) return;
      const { content, createdAt } = message;
      await db.messages.put({
        ...existing,
        ...message,
        isOutgoing: message.isOutgoing || existing?.isOutgoing === true,
      });

      const conv = await db.conversations.get(event.conversationId);
      await db.conversations.put({
        ...conv,
        accountKey,
        id: event.conversationId,
        title: conv?.title ?? "Беседа",
        lastMessagePreview: content.slice(0, 120),
        lastMessageAt: createdAt,
        unreadCount:
          (conv?.unreadCount ?? 0) + (message.isOutgoing || existing ? 0 : 1),
        isGuest: conv?.isGuest ?? false,
        hasExternalMembers: conv?.hasExternalMembers,
        kind: conv?.kind,
        memberCount: conv?.memberCount,
        isPinned: conv?.isPinned ?? false,
        updatedAt: createdAt,
      });
      break;
    }
    case "message.edited": {
      const messageId = asString(payload.messageId);
      if (!messageId) return;
      const row =
        (await db.messages.where("serverId").equals(messageId).first()) ??
        (await db.messages.where("localId").equals(messageId).first());
      if (!row || row.accountKey !== accountKey || row.conversationId !== event.conversationId || row.deletedAt) return;
      const revision = asNumber(payload.revision) ?? row.revision + 1;
      if (revision < row.revision || !payload.content) return;
      await db.messages.put({
        ...row,
        ...projectContent(payload.content),
        revision,
        pendingEditId: undefined,
        sendError: undefined,
      });
      await recomputeConversationPreview(db, accountKey, event.conversationId);
      break;
    }
    case "message.deleted": {
      const messageId = asString(payload.messageId);
      if (!messageId) return;
      const row = await db.messages.where("serverId").equals(messageId).first();
      if (!row || row.accountKey !== accountKey || row.conversationId !== event.conversationId) return;
      if (row.pendingDeleteId) await db.outbox.delete(row.pendingDeleteId);
      await db.messages.put(tombstone(row));
      await recomputeConversationPreview(db, accountKey, event.conversationId);
      break;
    }
    case "reaction.added":
    case "reaction.removed": {
      const messageId = asString(payload.messageId);
      const emoji = asString(payload.emoji);
      const userId =
        asString(payload.actorId) ??
        asString(payload.userId) ??
        asString(payload.principalId);
      if (!messageId || !emoji || !userId) return;
      const row = await db.messages.where("serverId").equals(messageId).first();
      if (!row || row.accountKey !== accountKey) return;
      const reactions = { ...(row.reactions ?? {}) };
      const users = new Set(reactions[emoji] ?? []);
      if (event.type === "reaction.added") {
        users.add(userId);
      } else {
        users.delete(userId);
      }
      if (users.size === 0) {
        delete reactions[emoji];
      } else {
        reactions[emoji] = [...users];
      }
      await db.messages.put({ ...row, reactions });
      break;
    }
    case "message.pinned":
    case "message.unpinned": {
      const messageId = asString(payload.messageId);
      if (!messageId) return;
      const row = await db.messages.where("serverId").equals(messageId).first();
      if (!row || row.accountKey !== accountKey) return;
      await db.messages.put({
        ...row,
        isPinned: event.type === "message.pinned",
      });
      break;
    }
    case "conversation.updated": {
      const conv = await db.conversations.get(event.conversationId);
      await db.conversations.put({
        ...conv,
        accountKey,
        id: event.conversationId,
        title: asString(payload.title) ?? conv?.title ?? "Беседа",
        description:
          payload.description === null
            ? undefined
            : (asString(payload.description) ?? conv?.description),
        avatarUrl:
          payload.avatarUrl === null
            ? undefined
            : (asString(payload.avatarUrl) ?? conv?.avatarUrl),
        lastMessagePreview: conv?.lastMessagePreview,
        lastMessageAt: conv?.lastMessageAt,
        unreadCount: conv?.unreadCount ?? 0,
        isGuest:
          payload.isGuest === true ||
          payload.hasExternalMembers === true ||
          conv?.isGuest === true,
        hasExternalMembers:
          payload.hasExternalMembers === true || conv?.hasExternalMembers,
        kind: conv?.kind,
        memberCount: conv?.memberCount,
        isPinned: conv?.isPinned ?? false,
        updatedAt: conv?.updatedAt ?? Date.now(),
      });
      break;
    }
    case "member.removed": {
      const conv = await db.conversations.get(event.conversationId);
      if (!conv) return;
      if (typeof conv.memberCount === "number" && conv.memberCount > 0) {
        await db.conversations.put({
          ...conv,
          memberCount: conv.memberCount - 1,
        });
      }
      break;
    }
    case "member.joined": {
      const conv = await db.conversations.get(event.conversationId);
      if (!conv) return;
      const isGuestRole = asString(payload.role) === "guest";
      const nextMemberCount =
        typeof conv.memberCount === "number"
          ? conv.memberCount + 1
          : conv.memberCount;
      const nextHasExternal = isGuestRole ? true : conv.hasExternalMembers;
      const nextIsGuest = isGuestRole ? true : conv.isGuest;
      if (
        nextMemberCount !== conv.memberCount ||
        nextHasExternal !== conv.hasExternalMembers ||
        nextIsGuest !== conv.isGuest
      ) {
        await db.conversations.put({
          ...conv,
          memberCount: nextMemberCount,
          hasExternalMembers: nextHasExternal,
          isGuest: nextIsGuest,
        });
      }
      break;
    }
    default:
      break;
  }
}
