import type { LocalMessage } from "@dio/messenger-core";
import { Avatar, Icon } from "@dio/messenger-ui";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useQuery } from "@tanstack/react-query";
import { useLiveQuery } from "dexie-react-hooks";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAuth } from "../app/providers/AuthProvider.js";
import { useRuntime } from "../app/providers/RuntimeProvider.js";
import { useReadCursor } from "../features/read/useReadCursor.js";
import { MessageReaders } from "../features/read/MessageReaders.js";
import { useConversationMembers } from "../features/read/useConversationMembers.js";
import { useUiStore } from "../stores/uiStore.js";
import { MessageBubble } from "./MessageBubble.js";
import { MessageContextMenu } from "./MessageContextMenu.js";
import { MediaViewer, type MediaSelection } from "./MediaViewer.js";
import { TicketFromMessageDialog } from "./TicketFromMessageDialog.js";
import { useProfiles, photoUrl, userLabel } from "../features/conversation/profiles.js";
import styles from "./MessageTimeline.module.css";

const RECENT_MESSAGES = 150;

function statusLabel(status: LocalMessage["sendStatus"]): string {
  switch (status) {
    case "uploading":
      return "";
    case "queued":
      return "В очереди";
    case "sending":
      return "Отправка";
    case "retrying":
      return "Повтор";
    case "failed":
      return "Ошибка";
    case "sent":
    default:
      return "";
  }
}

function formatDay(ts: number): string {
  return new Intl.DateTimeFormat("ru-RU", {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(ts);
}

function sameDay(a: number, b: number): boolean {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

export function MessageTimeline() {
  const { db, accountKey, sync, http } = useRuntime();
  const { session } = useAuth();
  const conversationId = useUiStore((s) => s.selectedConversationId);
  const [historyState, setHistoryState] = useState<"loading" | "ready" | "error">(
    "loading",
  );
  const conversation = useLiveQuery(
    async () =>
      db && conversationId ? await db.conversations.get(conversationId) : undefined,
    [db, conversationId],
  );
  const isGroup = conversation?.kind === "group";
  const readOnly = Boolean(conversation?.blockedByMe || conversation?.blockedByPeer);
  const threadId = useUiStore((s) => s.selectedThreadId);
  useEffect(() => {
    if (!conversationId || !sync) return;
    let active = true;
    setHistoryState("loading");
    const unwatch = sync.watchConversation(conversationId);
    void sync
      .loadHistory(conversationId, {
        refreshReactions: true,
        threadId,
        mainOnly: isGroup && !threadId,
      })
      .then(() => {
        if (active) setHistoryState("ready");
      })
      .catch(() => {
        if (active) setHistoryState("error");
      });
    return () => {
      active = false;
      unwatch();
    };
  }, [conversationId, sync, threadId, isGroup]);
  const members = useConversationMembers(conversationId);

  const parentRef = useRef<HTMLDivElement | null>(null);
  const menuTrigger = useRef<HTMLElement | null>(null);
  const [readerSource, setReaderSource] = useState<{
    conversationId: string;
    messageId: string;
    anchor: DOMRect;
  }>();
  const [viewingMedia, setViewingMedia] = useState<MediaSelection | null>(null);
  const [menu, setMenu] = useState<{
    message: LocalMessage;
    anchor: DOMRect;
    quote: string;
  } | null>(null);
  const [historyWindows, setHistoryWindows] = useState<
    Record<string, { through?: number; limit: number }>
  >({});
  const history = conversationId ? historyWindows[conversationId] : undefined;
  const through = history?.through;
  const limit = history?.limit ?? RECENT_MESSAGES;

  const messages = useLiveQuery(async () => {
    if (!db || !accountKey || !conversationId) return null;
    const rows = await db.messages
      .where("[accountKey+conversationId+createdSeq]")
      .between(
        [accountKey, conversationId, 0],
        [accountKey, conversationId, through ?? Number.MAX_SAFE_INTEGER],
        true,
        true,
      )
      .reverse()
      .filter((row) => !isGroup || row.threadId === threadId)
      .limit(limit)
      .toArray();
    rows.reverse();
    if (through === undefined) {
      const sends = await db.outbox
        .where("accountKey")
        .equals(accountKey)
        .filter(
          (item) =>
            item.command.type === "message.send" &&
            item.command.payload.conversationId === conversationId &&
            (!isGroup || item.command.payload.threadId === threadId),
        )
        .toArray();
      const pending = await db.messages.bulkGet(
        sends.flatMap((item) =>
          item.command.type === "message.send"
            ? [item.command.payload.clientMessageId]
            : [],
        ),
      );
      rows.push(
        ...pending
          .filter((row): row is LocalMessage => !!row && row.createdSeq === undefined)
          .sort((a, b) => a.createdAt - b.createdAt),
      );
    }
    return { conversationId, rows };
  }, [db, accountKey, conversationId, through, limit, threadId, isGroup]);

  const items = useMemo(
    () => (messages?.conversationId === conversationId ? (messages?.rows ?? []) : []),
    [messages, conversationId],
  );
  const byId = useMemo(() => {
    const map = new Map<string, LocalMessage>();
    for (const message of items) {
      map.set(message.localId, message);
      if (message.serverId) map.set(message.serverId, message);
    }
    return map;
  }, [items]);
  useReadCursor(conversationId, items, parentRef);
  const target = useUiStore((s) => s.messageTarget);
  const setTarget = useUiStore((s) => s.setMessageTarget);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [navigationError, setNavigationError] = useState("");
  const [newMessages, setNewMessages] = useState(0);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [ticketSource, setTicketSource] = useState<{
    conversationId: string;
    id: string;
  } | null>(null);
  const myRole = members.data?.find(
    (member) => member.principalId === session?.userId,
  )?.role;
  const positions = useRef(
    new Map<string, { id: string; offset: number; bottom: boolean }>(),
  );
  const nearBottom = useRef(true);
  const previous = useRef<{ conversationId: string; lastId?: string } | null>(null);
  const [positionedConversation, setPositionedConversation] = useState<string | null>(
    null,
  );
  const initialPositionFrame = useRef(0);
  useLayoutEffect(() => {
    previous.current = null;
    setPositionedConversation(null);
    setScrolledUp(false);
    return () => cancelAnimationFrame(initialPositionFrame.current);
  }, [conversationId]);

  const syncScrollState = useCallback((root: HTMLDivElement) => {
    const distance = root.scrollHeight - root.clientHeight - root.scrollTop;
    nearBottom.current = distance < 48;
    const up = distance > 300;
    setScrolledUp((prev) => (prev === up ? prev : up));
    if (nearBottom.current) setNewMessages(0);
  }, []);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (index) => {
      const row = items[index];
      if (
        row &&
        !row.deletedAt &&
        row.contentBlocks &&
        (row.contentBlocks.includes('"image"') ||
          row.contentBlocks.includes('"video"') ||
          row.contentBlocks.includes('"image/') ||
          row.contentBlocks.includes('"video/') ||
          (row.contentBlocks.includes('"type":"media"') &&
            !row.contentBlocks.includes('"presentation":"file"') &&
            !row.contentBlocks.includes('"presentation":"voice"')))
      ) {
        return 260;
      }
      return 64;
    },
    getItemKey: (index) => items[index]?.localId ?? index,
    overscan: 12,
    measureElement: (el) => el.getBoundingClientRect().height,
  });

  useLayoutEffect(() => {
    if (!conversationId || !items.length) return;
    const last = items.at(-1);
    const prior = previous.current;
    previous.current = { conversationId, lastId: last?.localId };
    if (prior?.conversationId !== conversationId) {
      setNewMessages(0);
      const saved = positions.current.get(conversationId);
      nearBottom.current = !saved || saved.bottom;
      const index = saved
        ? items.findIndex((message) => message.localId === saved.id)
        : -1;
      const restore = () => {
        if (!nearBottom.current && index >= 0) {
          const offset = virtualizer.getOffsetForIndex(index, "start");
          if (offset) virtualizer.scrollToOffset(offset[0] + (saved?.offset ?? 0));
        } else {
          virtualizer.scrollToIndex(items.length - 1, { align: "end" });
        }
        const root = parentRef.current;
        if (root) {
          const distance = root.scrollHeight - root.clientHeight - root.scrollTop;
          const up = !nearBottom.current && distance > 300;
          setScrolledUp((prev) => (prev === up ? prev : up));
        }
      };
      restore();
      initialPositionFrame.current = requestAnimationFrame(() => {
        initialPositionFrame.current = requestAnimationFrame(() => {
          if (!useUiStore.getState().messageTarget && !target) restore();
          setPositionedConversation(conversationId);
        });
      });
    } else if (prior.lastId !== last?.localId && !target) {
      const previousIndex = items.findIndex(
        (message) => message.localId === prior.lastId,
      );
      const count = previousIndex >= 0 ? items.length - previousIndex - 1 : 0;
      if (nearBottom.current || last?.isOutgoing) {
        virtualizer.scrollToIndex(items.length - 1, { align: "end" });
        setScrolledUp(false);
      } else if (count > 0) setNewMessages((value) => value + count);
    }
  }, [conversationId, items, target, virtualizer]);

  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    if (!conversationId || !items.length || target || through !== undefined) return;
    if (!nearBottom.current) return;
    const root = parentRef.current;
    if (!root) return;
    const distance = root.scrollHeight - root.clientHeight - root.scrollTop;
    if (distance > 1) {
      root.scrollTop = root.scrollHeight - root.clientHeight;
      setScrolledUp(false);
    }
  }, [conversationId, items.length, target, through, totalSize]);

  const targetIndex = target
    ? items.findIndex(
        (message) => message.serverId === target.id || message.localId === target.id,
      )
    : -1;

  useEffect(() => {
    if (!conversationId || !target || targetIndex >= 0 || !sync) return;
    let cancelled = false;
    setNavigationError("");
    const window = target.seq
      ? { beforeSeq: target.seq + 1 }
      : { aroundMessageId: target.id };
    void sync
      .loadHistory(conversationId, window)
      .then((rows) => {
        if (cancelled) return;
        const original = rows.find((row) => row.id === target.id);
        if (original) {
          if (isGroup && (original.threadId ?? undefined) !== threadId) {
            const ui = useUiStore.getState();
            ui.setThread(original.threadId ?? undefined);
            ui.setMessageTarget(target);
            return;
          }
          setHistoryWindows((current) => ({
            ...current,
            [conversationId]: { through: original.createdSeq, limit: RECENT_MESSAGES },
          }));
        } else {
          setNavigationError("Исходное сообщение недоступно");
          setTarget(null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setNavigationError("Не удалось открыть сообщение");
          setTarget(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [conversationId, target, targetIndex, sync, setTarget, threadId, isGroup]);

  useLayoutEffect(() => {
    if (!target || targetIndex < 0) return;
    virtualizer.scrollToIndex(targetIndex, { align: "center" });
    if (parentRef.current) syncScrollState(parentRef.current);
    setHighlight(items[targetIndex]!.localId);
    setNavigationError("");
    setTarget(null);
  }, [items, target, targetIndex, virtualizer, setTarget, syncScrollState]);

  useEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => setHighlight(null), 2_000);
    return () => clearTimeout(timer);
  }, [highlight]);

  const menuMessage = menu ? byId.get(menu.message.localId) : undefined;
  useEffect(() => {
    if (!menu) return;
    if (!menuMessage || (!menu.message.deletedAt && menuMessage.deletedAt)) {
      setMenu(null);
    }
  }, [menu, menuMessage]);

  const handleOpenMenu = useCallback(
    (e: React.MouseEvent | React.KeyboardEvent, message: LocalMessage) => {
      e.preventDefault();
      menuTrigger.current = e.currentTarget as HTMLElement;
      const selection = window.getSelection();
      const body = e.currentTarget.querySelector(`.${styles.blockStack}`);
      const quoteRoot = (node: Node) =>
        (node instanceof Element ? node : node.parentElement)?.closest(
          `.${styles.text}`,
        );
      const selected =
        selection?.anchorNode &&
        selection.focusNode &&
        body?.contains(selection.anchorNode) &&
        body.contains(selection.focusNode) &&
        quoteRoot(selection.anchorNode) &&
        quoteRoot(selection.anchorNode) === quoteRoot(selection.focusNode)
          ? selection.toString().trim()
          : "";
      setMenu({
        message,
        anchor: e.currentTarget.getBoundingClientRect(),
        quote: selected,
      });
    },
    [],
  );

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [menu]);

  const virtualItems = virtualizer.getVirtualItems();
  const outgoingIds = virtualItems
    .flatMap(({ index }) => {
      const message = items[index];
      return message?.isOutgoing && !message.deletedAt && message.serverId
        ? [message.serverId]
        : [];
    })
    .slice(0, 100);
  const receipts = useQuery({
    queryKey: ["message-receipts", accountKey, conversationId, outgoingIds],
    enabled: !!http && !!conversationId && outgoingIds.length > 0,
    queryFn: () =>
      http!.post<Record<string, { seen: number; total: number; delivered: boolean }>>(
        `/v1/conversations/${conversationId}/message-receipts`,
        { messageIds: outgoingIds },
      ),
    staleTime: 2000,
    refetchInterval: 5000,
  });
  const profiles = useProfiles(virtualItems.map((row) => items[row.index]?.authorId));

  useEffect(() => {
    setMenu(null);
    setViewingMedia(null);
  }, [conversationId]);

  if (!conversationId) {
    return (
      <div className={styles.empty}>
        <p>Выберите беседу, чтобы начать переписку.</p>
      </div>
    );
  }

  return (
    <>
      {!items.length && (
        <p className={styles.jumpNotice} role="status">
          {historyState === "loading"
            ? "Загружаем сообщения…"
            : historyState === "error"
              ? "История пока недоступна. Проверьте подключение."
              : threadId
                ? "В этой теме пока нет сообщений."
                : "Здесь пока нет сообщений."}
        </p>
      )}
      {navigationError ? (
        <p role="status" className={styles.jumpNotice}>
          {navigationError}
        </p>
      ) : null}
      {items[0]?.createdSeq && items[0].createdSeq > 1 && sync ? (
        <button
          className={styles.older}
          type="button"
          onClick={() => {
            void sync
              .loadHistory(conversationId, {
                beforeSeq: items[0]!.createdSeq,
                threadId,
                mainOnly: isGroup && !threadId,
              })
              .then((rows) => {
                if (rows.length) {
                  setHistoryWindows((current) => ({
                    ...current,
                    [conversationId]: { through, limit: limit + RECENT_MESSAGES },
                  }));
                } else setNavigationError("Это начало доступной переписки");
              })
              .catch(() => setNavigationError("Не удалось загрузить историю"));
          }}
        >
          Загрузить предыдущие сообщения
        </button>
      ) : null}
      <div className={styles.timelineViewport}>
        <div
          ref={parentRef}
          role="region"
          aria-label="История сообщений"
          className={[styles.scroller, "dio-scroll"].join(" ")}
          onScroll={(event) => {
            if (positionedConversation !== conversationId) return;
            const root = event.currentTarget;
            syncScrollState(root);
            const anchor = virtualizer
              .getVirtualItems()
              .find((row) => row.end > root.scrollTop);
            const message = anchor && items[anchor.index];
            if (anchor && message)
              positions.current.set(conversationId, {
                id: message.localId,
                offset: root.scrollTop - anchor.start,
                bottom: nearBottom.current,
              });
          }}
        >
          <div
            className={styles.inner}
            style={{
              height: `${virtualizer.getTotalSize()}px`,
              position: "relative",
              visibility:
                positionedConversation === conversationId ? undefined : "hidden",
            }}
          >
            {virtualItems.map((row) => {
              const entry = items[row.index];
              if (!entry) return null;
              const authorDisplayName =
                entry.authorDisplayName ??
                (profiles.has(entry.authorId)
                  ? userLabel(profiles.get(entry.authorId))
                  : undefined);
              const prev = items[row.index - 1];
              const showDate = !prev || !sameDay(prev.createdAt, entry.createdAt);
              const grouped =
                !!prev &&
                !showDate &&
                prev.authorId === entry.authorId &&
                entry.createdAt - prev.createdAt < 5 * 60_000;
              const next = items[row.index + 1];
              const authorBreak =
                !next ||
                next.authorId !== entry.authorId ||
                next.createdAt - entry.createdAt >= 5 * 60_000 ||
                !sameDay(entry.createdAt, next.createdAt);
              const status = statusLabel(entry.sendStatus);
              const readSeq = entry.createdSeq ?? 0;
              const replyTarget = entry.replyToId
                ? byId.get(entry.replyToId)
                : undefined;
              const replyTargetDeleted = Boolean(replyTarget?.deletedAt);
              const replyPreview = replyTargetDeleted
                ? "Сообщение удалено"
                : replyTarget?.content || entry.replyPreview || undefined;

              return (
                <div
                  key={entry.localId}
                  ref={virtualizer.measureElement}
                  data-index={row.index}
                  data-read-seq={readSeq > 0 ? String(readSeq) : undefined}
                  className={[
                    styles.row,
                    highlight === entry.localId ? styles.highlight : "",
                    grouped ? styles.rowGrouped : "",
                    authorBreak ? styles.rowBreak : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${row.start}px)`,
                  }}
                >
                  {showDate ? (
                    <div className={styles.dateSep}>{formatDay(entry.createdAt)}</div>
                  ) : null}
                  <div
                    className={[
                      styles.bubbleWrap,
                      entry.isOutgoing ? styles.alignOut : styles.alignIn,
                      authorBreak ? styles.bubbleEnd : "",
                    ].join(" ")}
                  >
                    <div className={styles.avatarSlot} aria-hidden="true">
                      {authorBreak && !entry.deletedAt ? (
                        <Avatar
                          src={photoUrl(profiles.get(entry.authorId)?.avatarUrl)}
                          size="sm"
                          name={
                            authorDisplayName ??
                            (entry.isOutgoing ? "Вы" : "Участник")
                          }
                        />
                      ) : null}
                    </div>
                    <MessageBubble
                      message={entry}
                      authorDisplayName={authorDisplayName}
                      readOnly={readOnly}
                      onPreview={setViewingMedia}
                      status={status}
                      receiptCount={
                        entry.serverId ? receipts.data?.[entry.serverId] : undefined
                      }
                      grouped={grouped}
                      replyPreview={replyPreview}
                      replyTargetDeleted={replyTargetDeleted}
                      onOpenMenu={handleOpenMenu}
                      db={db}
                      accountKey={accountKey}
                      conversationId={conversationId}
                      userId={session?.userId}
                      sync={sync}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        {scrolledUp || newMessages > 0 || through !== undefined ? (
          <button
            type="button"
            className={styles.jumpBottom}
            aria-label={
              newMessages > 0
                ? `К последним сообщениям · Новые сообщения: ${newMessages}`
                : "К последним сообщениям"
            }
            onClick={() => {
              nearBottom.current = true;
              setScrolledUp(false);
              setNewMessages(0);
              positions.current.delete(conversationId);
              if (through !== undefined) {
                setHistoryWindows((current) => ({
                  ...current,
                  [conversationId]: { limit: RECENT_MESSAGES },
                }));
                previous.current = null;
                setPositionedConversation(null);
              } else if (items.length > 0) {
                virtualizer.scrollToIndex(items.length - 1, { align: "end" });
                requestAnimationFrame(() => {
                  if (nearBottom.current && items.length > 0) {
                    virtualizer.scrollToIndex(items.length - 1, { align: "end" });
                  }
                });
              }
            }}
          >
            <Icon name="down" size={20} />
            {newMessages > 0 ? (
              <span className={styles.jumpBadge}>{newMessages}</span>
            ) : null}
          </button>
        ) : null}
      </div>
      {menu && menuMessage && !(!menu.message.deletedAt && menuMessage.deletedAt) ? (
        <MessageContextMenu
          anchor={menu.anchor}
          quote={menu.quote}
          message={menuMessage}
          conversationId={conversationId}
          userId={session?.userId}
          readOnly={readOnly}
          onShowReaders={(messageId, anchor) =>
            setReaderSource({ conversationId, messageId, anchor })
          }
          onCreateTicket={
            myRole && myRole !== "guest" && !readOnly
              ? (id) => setTicketSource({ conversationId, id })
              : undefined
          }
          onClose={() => {
            setMenu(null);
            menuTrigger.current?.focus({ preventScroll: true });
          }}
        />
      ) : null}
      {readerSource?.conversationId === conversationId && (
        <MessageReaders
          conversationId={conversationId}
          messageId={readerSource.messageId}
          expanded
          anchor={readerSource.anchor}
          onClose={() => {
            setReaderSource(undefined);
            menuTrigger.current?.focus({ preventScroll: true });
          }}
        />
      )}
      {ticketSource?.conversationId === conversationId ? (
        <TicketFromMessageDialog
          key={ticketSource.id}
          conversationId={conversationId}
          messageId={ticketSource.id}
          onClose={() => setTicketSource(null)}
        />
      ) : null}
      {viewingMedia?.conversationId === conversationId ? (
        <MediaViewer initial={viewingMedia} onClose={() => setViewingMedia(null)} />
      ) : null}
    </>
  );
}
