import type { ContentBlock } from "../content/blocks.js";
import type { MessengerDatabase } from "../storage/database.js";
import type { HttpClient } from "../transport/httpClient.js";

export interface ScheduledMessage {
  id: string;
  conversationId: string;
  sendAt: string;
  revision: number;
  status: "pending" | "sent" | "cancelled" | "failed";
  errorCode?: string | null;
  payload: {
    clientMessageId: string;
    blocks: ContentBlock[];
    mentions?: string[];
    mentionAll?: boolean;
    threadId?: string;
    replyToId?: string;
    quoteText?: string;
  };
}

// Serialize invalidations per account so that an older response cannot overwrite a newer list.
const refreshes = new WeakMap<MessengerDatabase, Promise<void>>();

export function refreshScheduled(
  db: MessengerDatabase,
  http: HttpClient,
): Promise<void> {
  const refresh = async () => {
    const rows = await http.get<ScheduledMessage[]>("/v1/scheduled-messages");
    if (!db.isOpen()) return;
    await db.transaction("rw", db.scheduled, async () => {
      await db.scheduled.clear();
      await db.scheduled.bulkPut(rows);
    });
  };
  const work = (refreshes.get(db) ?? Promise.resolve()).then(refresh, refresh);
  refreshes.set(db, work);
  return work;
}
