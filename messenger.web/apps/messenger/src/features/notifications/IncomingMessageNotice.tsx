import { useEffect, useRef, useState } from "react";
import { Button, Icon } from "@dio/messenger-ui";
import { useAuth } from "../../app/providers/AuthProvider.js";
import { useRuntime } from "../../app/providers/RuntimeProvider.js";
import { useUiStore } from "../../stores/uiStore.js";
import { base, type Preferences } from "./browser.js";
import styles from "./IncomingMessageNotice.module.css";

interface Notice {
  conversationId: string;
  title: string;
}

function inQuietHours(hours: Preferences["quietHours"]) {
  if (!hours) return false;
  const now = new Intl.DateTimeFormat("en-GB", {
    timeZone: hours.timezone,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(new Date());
  const start = hours.start.padEnd(8, ":00");
  const end = hours.end.padEnd(8, ":00");
  return start < end ? start <= now && now < end : start <= now || now < end;
}

export function IncomingMessageNotice({
  activeConversation,
}: {
  activeConversation: string | null;
}) {
  const { incomingMessage, db, http } = useRuntime();
  const userId = useAuth().session?.userId;
  const [notice, setNotice] = useState<Notice | null>(null);
  const seen = useRef<typeof incomingMessage>(null);

  useEffect(() => {
    if (!incomingMessage || !db || !http || !userId || incomingMessage === seen.current)
      return;
    seen.current = incomingMessage;
    const request = new AbortController();
    const { conversationId, messageId, accountKey } = incomingMessage;
    if (conversationId === activeConversation) return;
    async function show() {
      const [conversation, message, prefs] = await Promise.all([
        db!.conversations.get(conversationId),
        db!.messages.where("serverId").equals(messageId).first(),
        http!.request<Preferences>(base + "/preferences", { signal: request.signal }),
      ]);
      if (
        !conversation ||
        conversation.accountKey !== accountKey ||
        !message ||
        message.conversationId !== conversationId ||
        message.isOutgoing ||
        message.deletedAt ||
        (message.createdSeq ?? 0) <= (conversation.lastReadMessageSeq ?? 0) ||
        prefs.enabled === false ||
        inQuietHours(prefs.quietHours)
      )
        return;
      const mode = prefs.conversations?.[conversationId] ?? "all";
      const mentioned = message.mentionAll || message.mentions?.includes(userId!);
      if (mode === "muted" || (mode === "mentions" && !mentioned)) return;
      const reply = message.replyToId
        ? await db!.messages.where("serverId").equals(message.replyToId).first()
        : undefined;
      const enabled = mentioned
        ? prefs.mentions
        : reply?.isOutgoing
          ? prefs.replies
          : conversation.kind === "group"
            ? prefs.groupMessages
            : prefs.directMessages;
      if (
        !request.signal.aborted &&
        enabled !== false &&
        document.visibilityState === "visible"
      )
        setNotice({ conversationId, title: conversation.title });
    }
    void show().catch(() => undefined);
    return () => request.abort();
  }, [incomingMessage, db, http, userId, activeConversation]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 6500);
    return () => clearTimeout(timer);
  }, [notice]);

  if (!notice || notice.conversationId === activeConversation) return null;
  return (
    <aside className={styles.notice} aria-label="Уведомление о сообщении">
      <div role="status">
        <strong>Новое сообщение</strong>
        <p>{notice.title}</p>
      </div>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          const ui = useUiStore.getState();
          ui.setSearchPanelOpen(false);
          ui.setSelectedConversation(notice.conversationId);
          setNotice(null);
        }}
      >
        Открыть
      </Button>
      <Button
        variant="ghost"
        size="sm"
        aria-label="Закрыть уведомление"
        onClick={() => setNotice(null)}
      >
        <Icon name="close" size={16} />
      </Button>
    </aside>
  );
}
