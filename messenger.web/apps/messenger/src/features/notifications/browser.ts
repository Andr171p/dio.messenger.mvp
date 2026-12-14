import {
  HttpClient,
  HttpError,
  memoryAuthStore,
  type components,
} from "@dio/messenger-core";

export type Preferences = components["schemas"]["Preferences"];
export type Configuration = components["schemas"]["PushConfiguration"];
export const base = "/v1/notifications";

const deviceKey = "dio.push.device";
const bindingKey = "dio.push.binding";
const ownerPath = "/notification-owner";

export function supported() {
  return (
    window.isSecureContext &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window &&
    "caches" in window
  );
}

function binding(): { id: string; accountKey: string } | null {
  const raw = localStorage.getItem(bindingKey);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (
      typeof value?.id === "string" &&
      /^[0-9a-f-]{36}$/i.test(value.id) &&
      typeof value.accountKey === "string"
    )
      return value;
  } catch {
    return null;
  }
  return null;
}

export function enabled(account: string) {
  return (
    supported() &&
    Notification.permission === "granted" &&
    binding()?.accountKey === account
  );
}

async function register(
  http: HttpClient,
  accountKey: string,
  subscription: PushSubscription,
) {
  const previous = binding();
  const deviceId = localStorage.getItem(deviceKey) ?? crypto.randomUUID();
  localStorage.setItem(deviceKey, deviceId);
  const { endpoint, keys } = subscription.toJSON();
  const { id } = await http.post<components["schemas"]["Subscription"]>(
    base + "/subscriptions",
    { deviceId, endpoint, keys },
  );
  if (
    memoryAuthStore.getSession()?.accountKey !== accountKey ||
    (previous && !binding())
  ) {
    await subscription.unsubscribe();
    return;
  }
  const cache = await caches.open("dio-push");
  await cache.put(ownerPath, new Response(id));
  localStorage.setItem(bindingKey, JSON.stringify({ id, accountKey }));
}

export async function preparePushWorker() {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      navigator.serviceWorker
        .register(
          import.meta.env.DEV
            ? "/notifications-sw.js"
            : `${import.meta.env.BASE_URL}sw.js`,
          { updateViaCache: "none" },
        )
        .then(() => navigator.serviceWorker.ready),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("worker")), 10000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

export async function enable(
  http: HttpClient,
  accountKey: string,
  publicKey: string,
  registration: ServiceWorkerRegistration,
) {
  // Safari needs subscribe to run directly within the button's activation.
  const pending = registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: publicKey,
  });
  const subscription = await pending.catch(async (error: unknown) => {
    if (error instanceof DOMException && error.name === "InvalidStateError") {
      const previous = await registration.pushManager.getSubscription();
      if (previous) await previous.unsubscribe();
    }
    throw error;
  });
  try {
    await register(http, accountKey, subscription);
  } catch (error) {
    await subscription.unsubscribe().catch(() => false);
    throw error;
  }
}

export async function disable(http: HttpClient, accountKey: string) {
  const saved = binding();
  if (!saved) return;
  localStorage.removeItem(bindingKey);
  const remove =
    saved.accountKey === accountKey
      ? http.request<void>(base + "/subscriptions/" + saved.id, {
          method: "DELETE",
          timeoutMs: 3500,
        })
      : Promise.resolve();
  const local = async () => {
    const cache = await caches.open("dio-push");
    await cache.delete(ownerPath);
    const registration = await navigator.serviceWorker.getRegistration();
    if (registration && "getNotifications" in registration) {
      for (const notification of await registration.getNotifications())
        notification.close();
    }
    await (await registration?.pushManager.getSubscription())?.unsubscribe();
  };
  const results = await Promise.allSettled([remove, local()]);
  if (results.some((result) => result.status === "rejected"))
    throw new Error("unsubscribe");
}

export async function restore(http: HttpClient, accountKey: string) {
  const saved = binding();
  if (!saved || !supported()) return;
  if (!enabled(accountKey)) return disable(http, accountKey);
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return disable(http, accountKey);
  if (binding()?.id !== saved.id) return;
  try {
    await register(http, accountKey, subscription);
  } catch (error) {
    if (error instanceof HttpError && error.status === 409)
      await disable(http, accountKey);
    else throw error;
  }
}

export async function beforeLogout(baseUrl: string, accountKey: string) {
  if (!supported() || !binding()) return;
  await disable(new HttpClient({ baseUrl }), accountKey);
}

export function savePreferences(http: HttpClient, patch: Partial<Preferences>) {
  return http.request<Preferences>(base + "/preferences", {
    method: "PATCH",
    json: patch,
  });
}
