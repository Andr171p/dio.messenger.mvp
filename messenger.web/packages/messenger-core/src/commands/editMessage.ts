import type { AccountKey } from "../models/types.js";
import type { MessengerDatabase } from "../storage/database.js";
import { recomputeConversationPreview } from "./conversationPreview.js";
import {
  blocksToPlainPreview,
  parseComposerContent,
  readMessageBlocks,
  toWireBlocks,
} from "../content/blocks.js";

export interface EditMessageInput {
  conversationId: string;
  localId: string;
  content: string;
}

export async function editMessage(
  db: MessengerDatabase,
  accountKey: AccountKey,
  input: EditMessageInput,
): Promise<void> {
  await db.transaction("rw", db.messages, db.outbox, db.conversations, async () => {
    const row = await db.messages.get(input.localId);
    if (
      !row?.serverId ||
      row.accountKey !== accountKey ||
      row.conversationId !== input.conversationId ||
      row.deletedAt
    ) {
      throw new Error("Message not found");
    }
    const messageId = row.serverId;
    const now = Date.now();
    const pendingOutbox = row.pendingEditId
      ? await db.outbox.get(row.pendingEditId)
      : undefined;
    const coalescing =
      pendingOutbox &&
      pendingOutbox.accountKey === accountKey &&
      pendingOutbox.status === "pending" &&
      pendingOutbox.command.type === "message.edit"
        ? { item: pendingOutbox, payload: pendingOutbox.command.payload }
        : undefined;

    const previous = coalescing?.payload.previous ?? {
      content: row.content,
      contentBlocks: row.contentBlocks,
      revision: row.revision,
    };
    const expectedRevision = coalescing
      ? coalescing.payload.expectedRevision
      : row.revision;
    const nextRevision = previous.revision + 1;
    const id = coalescing ? coalescing.item.id : crypto.randomUUID();
    const blocks = [
      ...parseComposerContent(input.content),
      ...readMessageBlocks(row).filter(
        (block) => block.type === "resource" || block.type === "media",
      ),
    ];
    const localBlocksJson = JSON.stringify(blocks);
    const wireBlocksJson = JSON.stringify(toWireBlocks(blocks));
    await db.messages.put({
      ...row,
      content: blocksToPlainPreview(blocks),
      contentBlocks: localBlocksJson,
      revision: nextRevision,
      pendingEditId: id,
      sendError: undefined,
    });
    await db.outbox.put({
      ...(coalescing ? coalescing.item : {}),
      id,
      accountKey,
      type: "message.edit",
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
      leaseUntil: undefined,
      lastError: undefined,
      createdAt: coalescing ? coalescing.item.createdAt : now,
      command: {
        type: "message.edit",
        payload: {
          conversationId: input.conversationId,
          messageId,
          content: input.content,
          blocksJson: wireBlocksJson,
          expectedRevision,
          previous,
        },
      },
    });
    await recomputeConversationPreview(db, accountKey, input.conversationId);
  });
}
