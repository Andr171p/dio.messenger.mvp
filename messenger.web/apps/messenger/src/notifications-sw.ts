/// <reference lib="webworker" />
// Loaded by Workbox via importScripts. Keep this entry self-contained.
const worker = globalThis as unknown as ServiceWorkerGlobalScope;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

interface Payload {
  subscriptionId: string;
  conversationId: string;
  eventId: string;
  messageId: string | null;
  createdSeq: number | null;
  title: string;
  body: string;
}

function valid(value: unknown): value is Payload {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<Payload>;
  return (
    [data.subscriptionId, data.conversationId, data.eventId].every(
      (id) => typeof id === "string" && uuid.test(id),
    ) &&
    ((data.messageId === null && data.createdSeq === null) ||
      (typeof data.messageId === "string" &&
        uuid.test(data.messageId) &&
        Number.isSafeInteger(data.createdSeq) &&
        (data.createdSeq ?? 0) > 0)) &&
    typeof data.title === "string" &&
    data.title.length <= 256 &&
    typeof data.body === "string" &&
    data.body.length <= 256
  );
}

async function current(id: string) {
  const cache = await worker.caches.open("dio-push");
  return (await (await cache.match("/notification-owner"))?.text()) === id;
}

worker.addEventListener("push", (event) => {
  let payload: unknown;
  try {
    payload = event.data?.json();
  } catch {
    return;
  }
  if (!valid(payload)) return;
  const {
    subscriptionId,
    conversationId,
    messageId,
    createdSeq,
    eventId,
    title,
    body,
  } = payload;
  event.waitUntil(
    (async () => {
      if (!(await current(subscriptionId))) return;
      await worker.registration.showNotification(title, {
        body,
        icon: "/brand/dios-mark.png",
        badge: "/brand/dios-mark.png",
        tag: messageId ? "message:" + messageId : "invite:" + eventId,
        data: { subscriptionId, conversationId, messageId, createdSeq },
      });
    })(),
  );
});

worker.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { subscriptionId, conversationId, messageId } = event.notification.data ?? {};
  if (
    typeof conversationId !== "string" ||
    !uuid.test(conversationId) ||
    !uuid.test(subscriptionId)
  )
    return;
  event.waitUntil(
    (async () => {
      if (!(await current(subscriptionId))) return;
      const target = new URL("/", worker.location.origin);
      target.searchParams.set("notification", conversationId);
      if (typeof messageId === "string" && uuid.test(messageId))
        target.searchParams.set("message", messageId);
      const windows = await worker.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const tab = windows.find(
        (client) =>
          new URL(client.url).origin === worker.location.origin &&
          new URL(client.url).pathname === "/",
      );
      if (tab) {
        await tab.focus();
        tab.postMessage({ type: "notification.open", conversationId, messageId });
      } else {
        await worker.clients.openWindow(target.href);
      }
    })(),
  );
});
export {};
