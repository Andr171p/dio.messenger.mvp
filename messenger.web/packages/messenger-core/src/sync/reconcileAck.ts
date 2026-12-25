import type { AccountKey, SendMessageAck } from "../models/types.js";
import type { MessengerDatabase } from "../storage/database.js";
import { enqueueDelete } from "../commands/deleteMessage.js";
import { recomputeConversationPreview } from "../commands/conversationPreview.js";
import { projectContent } from "./projectMessage.js";

export async function reconcileSendAck(
  db: MessengerDatabase,
  accountKey: AccountKey,
  ack: SendMessageAck,
  outboxId?: string,
): Promise<void> {
  await db.transaction("rw", db.messages, db.outbox, db.conversations, async () => {
    const local = await db.messages
      .where("[accountKey+clientMessageId]")
      .equals([accountKey, ack.clientMessageId])
      .first();

    if (local && local.clientMessageId !== ack.clientMessageId) {
      throw new Error("ACK clientMessageId mismatch");
    }

    if (local) {
      const message = {
        ...local,
        ...(ack.content && (!local.deletedAt || local.cancelPending) && local.revision === 1
          ? projectContent(ack.content)
          : {}),
        serverId: ack.messageId,
        createdSeq: ack.createdSeq,
        sendStatus: "sent" as const,
      };
      if (local.cancelPending) await enqueueDelete(db, message);
      else await db.messages.put(message);
      if (ack.content || local.cancelPending)
        await recomputeConversationPreview(db, accountKey, local.conversationId);
    }

    if (outboxId) {
      await db.outbox.delete(outboxId);
      return;
    }

    const pending = await db.outbox
      .where("accountKey")
      .equals(accountKey)
      .filter(
        (item) =>
          item.type === "message.send" &&
          item.command.type === "message.send" &&
          item.command.payload.clientMessageId === ack.clientMessageId,
      )
      .first();

    if (pending) {
      await db.outbox.delete(pending.id);
    }
  });
}
