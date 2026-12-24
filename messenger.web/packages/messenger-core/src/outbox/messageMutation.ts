import { recomputeConversationPreview } from "../commands/conversationPreview.js";
import { tombstone } from "../commands/deleteMessage.js";
import type { OutboxItem } from "../models/types.js";
import type { MessengerDatabase } from "../storage/database.js";
import { projectContent, type ServerMessage } from "../sync/projectMessage.js";
import type { HttpClient } from "../transport/httpClient.js";

/** Reconcile a mutation without overwriting a newer local edit or confirmed deletion. */
export async function finishMutation(
  db: MessengerDatabase,
  item: OutboxItem,
  result: { accepted: boolean; message?: Partial<ServerMessage> },
) {
  const { command, accountKey, id } = item;
  if (command.type !== "message.edit" && command.type !== "message.delete") return;
  const { conversationId, messageId } = command.payload;
  await db.transaction("rw", db.messages, db.outbox, db.conversations, async () => {
    if (!(await db.outbox.get(id))) return;
    await db.outbox.delete(id);
    const row =
      (await db.messages.where("serverId").equals(messageId).first()) ??
      (command.type === "message.delete"
        ? await db.messages.get(command.payload.localId)
        : undefined);
    if (!row || row.accountKey !== accountKey || row.conversationId !== conversationId) return;
    const server = result.message;
    if (server?.deletedAt || (result.accepted && command.type === "message.delete")) {
      await db.outbox
        .where("accountKey")
        .equals(accountKey)
        .filter(
          ({ command: next }) =>
            (next.type === "message.edit" || next.type === "message.delete") &&
            next.payload.messageId === messageId,
        )
        .delete();
      await db.messages.put(tombstone(row));
    } else if (command.type === "message.delete") {
      // Old commands created before pendingDeleteId only carried previousContent.
      if (command.payload.previous && row.pendingDeleteId !== id) return;
      await db.messages.put({
        ...row,
        ...command.payload.previous,
        content: command.payload.previousContent,
        ...(server?.content ? projectContent(server.content) : {}),
        revision: server?.revision ?? row.revision,
        deletedAt: undefined,
        pendingDeleteId: undefined,
        sendError: "Не удалось удалить сообщение",
      });
    } else {
      if (row.deletedAt) return;
      if (!result.accepted) {
        // Subsequent optimistic edits depend on this revision and can no longer be submitted.
        await db.outbox.where("[accountKey+type]").equals([accountKey, "message.edit"])
          .filter(({ command: next }) => next.type === "message.edit" &&
            next.payload.messageId === messageId &&
            next.payload.expectedRevision > command.payload.expectedRevision)
          .delete();
      }
      if (result.accepted && row.pendingEditId !== id) return;
      if (!row.pendingEditId && command.payload.previous) return;
      await db.messages.put({
        ...row,
        ...(!result.accepted ? command.payload.previous : {}),
        ...(server?.content ? projectContent(server.content) : {}),
        revision: server?.revision ?? (result.accepted ? row.revision : command.payload.previous?.revision ?? row.revision),
        pendingEditId: undefined,
        sendError: result.accepted ? undefined : "Не удалось изменить сообщение",
      });
    }
    await recomputeConversationPreview(db, accountKey, conversationId);
  });
}

export async function rejectMutation(db: MessengerDatabase, http: HttpClient, item: OutboxItem) {
  const { command } = item;
  if (command.type !== "message.edit" && command.type !== "message.delete") return;
  const { conversationId, messageId } = command.payload;
  // Prefer the canonical version (including edits from another device). Fall back to
  // the persisted pre-mutation content if access or connectivity has been lost.
  let message: ServerMessage | undefined;
  try {
    const page = await http.get<ServerMessage[]>(
      `/v1/conversations/${conversationId}/messages?aroundMessageId=${messageId}&limit=1`,
    );
    message = page.find((entry) => entry.id === messageId);
  } catch {
    // Failure to read history must not leave the optimistic mutation in place.
  }
  await finishMutation(db, item, { accepted: false, message });
}
