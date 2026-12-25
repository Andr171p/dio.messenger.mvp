import { readMessageBlocks } from "../content/blocks.js";
import type { MediaUploadManager } from "../media/MediaUploadManager.js";
import type { AccountKey, LocalMessage } from "../models/types.js";
import type { MessengerDatabase } from "../storage/database.js";
import { recomputeConversationPreview } from "./conversationPreview.js";

export interface DeleteMessageInput {
  conversationId: string;
  localId: string;
  authorId: string;
  media?: Pick<MediaUploadManager, "cancel">;
}

export function tombstone(row: LocalMessage): LocalMessage {
  return {
    ...row,
    deletedAt: row.deletedAt ?? Date.now(),
    content: "",
    contentBlocks: undefined,
    quoteText: undefined,
    forwardedFrom: undefined,
    mentions: undefined,
    pollId: undefined,
    cancelPending: undefined,
    pendingDeleteId: undefined,
    pendingEditId: undefined,
    sendError: undefined,
  };
}

/** Called inside a messages + outbox transaction, including late send acknowledgements. */
export async function enqueueDelete(db: MessengerDatabase, row: LocalMessage) {
  if (!row.serverId || row.pendingDeleteId) return;
  const id = crypto.randomUUID();
  const now = Date.now();
  await db.messages.put({ ...tombstone(row), pendingDeleteId: id });
  await db.outbox.put({
    id,
    accountKey: row.accountKey,
    type: "message.delete",
    status: "pending",
    attempts: 0,
    nextAttemptAt: now,
    createdAt: now,
    command: {
      type: "message.delete",
      payload: {
        conversationId: row.conversationId,
        messageId: row.serverId,
        localId: row.localId,
        previousContent: row.content,
        previous: {
          contentBlocks: row.contentBlocks,
          quoteText: row.quoteText,
          forwardedFrom: row.forwardedFrom,
          mentions: row.mentions,
          pollId: row.pollId,
        },
      },
    },
  });
}

export async function deleteMessage(
  db: MessengerDatabase,
  accountKey: AccountKey,
  input: DeleteMessageInput,
): Promise<void> {
  const uploadIds: string[] = [];
  await db.transaction(
    "rw",
    [db.messages, db.outbox, db.mediaUploads, db.voiceUploads, db.conversations],
    async () => {
      // Read under the same lock as send dispatch and ACK processing.
      const row = await db.messages.get(input.localId);
      if (!row || row.accountKey !== accountKey || row.conversationId !== input.conversationId)
        throw new Error("Message not found");
      if (row.authorId !== input.authorId)
        throw new Error("Cannot delete another user's message");
      if (row.deletedAt) return;

      if (row.serverId) {
        await enqueueDelete(db, row);
      } else {
        for (const block of readMessageBlocks(row)) {
          if (block.type === "media" && block.localUploadId) uploadIds.push(block.localUploadId);
        }
        await db.outbox
          .where("[accountKey+type]")
          .equals([accountKey, "message.send"])
          .filter(
            (item) =>
              item.command.type === "message.send" &&
              item.command.payload.clientMessageId === row.clientMessageId,
          )
          .delete();
        if (row.sendStatus === "sending" || row.sendStatus === "retrying") {
          // A POST may have reached the server. Never submit it again after cancellation.
          await db.messages.put({ ...row, deletedAt: Date.now(), cancelPending: true });
        } else {
          await db.messages.delete(input.localId);
        }
        await db.mediaUploads
          .where("[accountKey+clientMessageId]")
          .equals([accountKey, row.clientMessageId])
          .delete();
        await db.mediaUploads.bulkDelete(uploadIds);
        await db.voiceUploads.delete(row.clientMessageId);
      }
      await recomputeConversationPreview(db, accountKey, input.conversationId);
    },
  );
  for (const uploadId of uploadIds) input.media?.cancel(uploadId);
}
