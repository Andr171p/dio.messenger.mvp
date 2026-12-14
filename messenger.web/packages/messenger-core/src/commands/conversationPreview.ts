import type { AccountKey } from "../models/types.js";
import type { MessengerDatabase } from "../storage/database.js";

/**
 * Пересчитывает денормализованное превью последнего сообщения беседы
 * (lastMessagePreview / lastMessageAt / updatedAt) по последнему не удалённому
 * сообщению. Используется после удаления сообщения, чтобы список чатов не
 * показывал «призрак» удалённого текста.
 *
 * Порядок «последнего» совпадает с лентой MessageTimeline: внизу — неотправленные
 * локальные сообщения (createdSeq === undefined, по createdAt), иначе — серверное
 * сообщение с наибольшим createdSeq.
 */
export async function recomputeConversationPreview(
  db: MessengerDatabase,
  accountKey: AccountKey,
  conversationId: string,
): Promise<void> {
  const conv = await db.conversations.get(conversationId);
  if (!conv) return;

  const pending = await db.messages
    .where("[accountKey+conversationId]")
    .equals([accountKey, conversationId])
    .filter((m) => m.deletedAt === undefined && m.createdSeq === undefined)
    .sortBy("createdAt");
  const lastPending = pending[pending.length - 1];

  const lastServer = await db.messages
    .where("[accountKey+conversationId+createdSeq]")
    .between(
      [accountKey, conversationId, 0],
      [accountKey, conversationId, Number.MAX_SAFE_INTEGER],
      true,
      true,
    )
    .reverse()
    .filter((m) => m.deletedAt === undefined)
    .first();

  const latest = lastPending ?? lastServer;

  await db.conversations.put({
    ...conv,
    lastMessagePreview: latest ? latest.content.slice(0, 120) : undefined,
    lastMessageAt: latest?.createdAt,
    updatedAt: latest?.createdAt ?? conv.updatedAt,
  });
}
