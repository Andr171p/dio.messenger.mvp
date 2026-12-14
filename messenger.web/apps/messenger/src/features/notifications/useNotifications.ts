import { useEffect } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useRuntime } from "../../app/providers/RuntimeProvider.js";
import { useUiStore } from "../../stores/uiStore.js";
import { takeTarget } from "./target.js";
import { base, restore, supported, type Preferences } from "./browser.js";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function useNotifications(conversationId: string | null) {
  const { http, db, sync, accountKey, syncStatus } = useRuntime();
  const synchronized = Boolean(syncStatus.lastSyncAt);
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
    if (!sync || !db || !accountKey || !supported()) return;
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
    navigator.serviceWorker.addEventListener("message", clicked);
    if (synchronized) {
      const target = takeTarget();
      if (target) void open(target.conversation, target.message).catch(() => undefined);
    }
    return () => {
      disposed = true;
      navigator.serviceWorker.removeEventListener("message", clicked);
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
