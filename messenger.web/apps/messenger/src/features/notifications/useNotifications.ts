import { useEffect } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useRuntime } from "../../app/providers/RuntimeProvider.js";
import { useUiStore } from "../../stores/uiStore.js";
import { takeTarget } from "./target.js";
import { base, restore, supported, type Preferences } from "./browser.js";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const baseTitle = "DIO Messenger";
const defaultIcon = `${import.meta.env.BASE_URL}brand/dios-mark.png`;
let unreadIconPromise: Promise<string> | undefined;
let iconToken = 0;

function getUnreadIcon(): Promise<string> {
  unreadIconPromise ??= new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      const size = 64;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve(defaultIcon);
        return;
      }
      ctx.drawImage(img, 0, 0, size, size);
      ctx.globalCompositeOperation = "destination-out";
      ctx.beginPath();
      ctx.arc(50, 50, 14, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      ctx.beginPath();
      ctx.arc(50, 50, 11.5, 0, Math.PI * 2);
      ctx.fillStyle = "#ef4444";
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
      resolve(canvas.toDataURL("image/png"));
    };
    img.onerror = () => {
      unreadIconPromise = undefined;
      resolve(defaultIcon);
    };
    img.src = defaultIcon;
  });
  return unreadIconPromise;
}

function setIconHref(href: string) {
  let icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!icon) {
    icon = document.createElement("link");
    icon.rel = "icon";
    icon.type = "image/png";
    document.head.append(icon);
  }
  if (icon.getAttribute("href") !== href) icon.setAttribute("href", href);
}

function setTabIndicator(unread: number) {
  const title =
    unread > 0 ? `(${unread > 99 ? "99+" : unread}) ${baseTitle}` : baseTitle;
  if (document.title !== title) document.title = title;
  const token = ++iconToken;
  if (unread > 0) {
    void getUnreadIcon().then((href) => {
      if (token === iconToken) setIconHref(href);
    });
  } else {
    setIconHref(defaultIcon);
  }
  if ("setAppBadge" in navigator) {
    void (unread > 0 ? navigator.setAppBadge(unread) : navigator.clearAppBadge()).catch(
      () => undefined,
    );
  }
}

export function useNotifications(conversationId: string | null) {
  const { http, db, sync, accountKey, syncStatus } = useRuntime();
  const mutedChats = useUiStore((s) => s.mutedChats);
  const synchronized = Boolean(syncStatus.lastSyncAt);
  const unreadTotal = useLiveQuery(async () => {
    if (!db || !accountKey) return 0;
    const chats = await db.conversations
      .where("accountKey")
      .equals(accountKey)
      .toArray();
    return chats.reduce(
      (sum, chat) =>
        mutedChats[`${accountKey}:${chat.id}`]
          ? sum
          : sum + Math.max(0, chat.unreadCount ?? 0),
      0,
    );
  }, [db, accountKey, mutedChats]);

  useEffect(() => {
    setTabIndicator(unreadTotal ?? 0);
  }, [unreadTotal]);

  useEffect(() => () => setTabIndicator(0), []);
  useEffect(() => {
    if (!http || !accountKey || !supported()) return;
    void restore(http, accountKey).catch(() => undefined);
    const controller = new AbortController();
    const refresh = async () => {
      const prefs = await http.request<Preferences>(base + "/preferences", {
        signal: controller.signal,
      });
      if (!prefs.conversations || controller.signal.aborted) return;
      const mutedChats = { ...useUiStore.getState().mutedChats };
      for (const [id, mode] of Object.entries(prefs.conversations))
        mutedChats[accountKey + ":" + id] = mode === "muted";
      useUiStore.setState({ mutedChats });
    };
    void refresh().catch(() => undefined);
    return () => controller.abort();
  }, [http, accountKey]);

  useEffect(() => {
    if (!http || !conversationId || !supported()) return;
    const tabId = crypto.randomUUID();
    const update = (active: boolean) => {
      void http
        .request(base + "/activity", {
          method: "PUT",
          json: { tabId, conversationId: active ? conversationId : null },
          timeoutMs: 5000,
          keepalive: true,
        })
        .catch(() => undefined);
    };
    const visible = () => document.visibilityState === "visible" && document.hasFocus();
    const refresh = () => update(visible());
    const clear = () => update(false);
    refresh();
    const timer = window.setInterval(() => {
      if (visible()) update(true);
    }, 20000);
    window.addEventListener("focus", refresh);
    window.addEventListener("blur", clear);
    window.addEventListener("pagehide", clear);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      clear();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("blur", clear);
      window.removeEventListener("pagehide", clear);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [http, conversationId]);

  useEffect(() => {
    if (!sync || !db || !accountKey) return;
    const worker = supported() ? navigator.serviceWorker : undefined;
    let disposed = false;
    async function open(id: unknown, messageId: unknown) {
      if (typeof id !== "string" || !uuid.test(id)) return;
      await sync!.synchronize();
      const conversation = await db!.conversations.get(id);
      if (disposed || conversation?.accountKey !== accountKey) return;
      const ui = useUiStore.getState();
      ui.setSearchPanelOpen(false);
      ui.setSelectedConversation(id);
      if (typeof messageId !== "string" || !uuid.test(messageId)) return;
      const message = await db!.messages.where("serverId").equals(messageId).first();
      if (
        !disposed &&
        message?.conversationId === id &&
        !message.deletedAt &&
        useUiStore.getState().selectedConversationId === id
      ) {
        if (message.threadId) ui.setThread(message.threadId);
        ui.setMessageTarget({ id: messageId, seq: message.createdSeq });
      }
    }
    function clicked(event: MessageEvent) {
      if (event.origin === location.origin && event.data?.type === "notification.open")
        void open(event.data.conversationId, event.data.messageId).catch(
          () => undefined,
        );
    }
    worker?.addEventListener("message", clicked);
    if (synchronized) {
      const target = takeTarget();
      if (target) void open(target.conversation, target.message).catch(() => undefined);
    }
    return () => {
      disposed = true;
      worker?.removeEventListener("message", clicked);
    };
  }, [sync, db, accountKey, synchronized]);

  useLiveQuery(async () => {
    if (
      !db ||
      !accountKey ||
      !syncStatus.lastSyncAt ||
      !supported() ||
      Notification.permission !== "granted"
    )
      return;
    // Track the local projection, including changes from another tab.
    const chats = await db.conversations
      .where("accountKey")
      .equals(accountKey)
      .toArray();
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration?.getNotifications) return;
    for (const notification of await registration.getNotifications()) {
      const data = notification.data;
      if (!data?.subscriptionId) continue;
      const chat = chats.find((row) => row.id === data.conversationId);
      const message = data.messageId
        ? await db.messages.where("serverId").equals(data.messageId).first()
        : null;
      if (
        !chat ||
        message?.deletedAt ||
        (data.createdSeq && (chat.lastReadMessageSeq ?? 0) >= data.createdSeq) ||
        (!data.messageId && conversationId === data.conversationId)
      )
        notification.close();
    }
  }, [db, accountKey, syncStatus.lastSyncAt, conversationId]);
}
