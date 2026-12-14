import { readMessageBlocks } from "../content/blocks.js";
import type { MediaUploadManager } from "../media/MediaUploadManager.js";
import type { AccountKey } from "../models/types.js";
import type { MessengerDatabase } from "../storage/database.js";
import { recomputeConversationPreview } from "./conversationPreview.js";

export interface DeleteMessageInput {
  conversationId: string;
  localId: string;
  /** Current user — only own messages may be deleted client-side */
  authorId: string;
  /** Optional upload manager to abort any active background uploads for an unsent message */
  media?: Pick<MediaUploadManager, "cancel">;
}

export async function deleteMessage(
  db: MessengerDatabase,
  accountKey: AccountKey,
  input: DeleteMessageInput,
): Promise<void> {
  const row = await db.messages.get(input.localId);
  if (!row || row.accountKey !== accountKey) {
    throw new Error("Message not found");
  }
  if (row.authorId !== input.authorId) {
    throw new Error("Cannot delete another user's message");
  }

  if (!row.serverId) {
    const uploadIds = readMessageBlocks(row).flatMap((block) =>
      block.type === "media" && block.localUploadId ? [block.localUploadId] : [],
    );
    await db.transaction(
      "rw",
      [db.messages, db.outbox, db.mediaUploads, db.voiceUploads],
      async () => {
        await db.messages.delete(input.localId);
        const outboxItems = await db.outbox
          .where("accountKey")
          .equals(accountKey)
          .filter(
            (item) =>
              item.command.type === "message.send" &&
              item.command.payload.clientMessageId === row.clientMessageId,
          )
          .toArray();
        for (const item of outboxItems) {
          await db.outbox.delete(item.id);
        }
        await db.mediaUploads
          .where("[accountKey+clientMessageId]")
          .equals([accountKey, row.clientMessageId])
          .delete();
        for (const uploadId of uploadIds) {
          await db.mediaUploads.delete(uploadId);
        }
        await db.voiceUploads.delete(row.clientMessageId);
      },
    );
    for (const uploadId of uploadIds) {
      input.media?.cancel(uploadId);
    }
    await recomputeConversationPreview(db, accountKey, input.conversationId);
    return;
  }

  const messageId = row.serverId;
  const previousContent = row.content;
  const now = Date.now();

  await db.transaction("rw", db.messages, db.outbox, async () => {
    await db.messages.put({
      ...row,
      deletedAt: now,
      content: "",
    });
    await db.outbox.put({
      id: crypto.randomUUID(),
      accountKey,
      type: "message.delete",
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
      createdAt: now,
      command: {
        type: "message.delete",
        payload: {
          conversationId: input.conversationId,
          messageId,
          localId: input.localId,
          previousContent,
        },
      },
    });
  });

  await recomputeConversationPreview(db, accountKey, input.conversationId);
}
