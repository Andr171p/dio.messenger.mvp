import { chromium, expect, test } from "@playwright/test";

const subscriptionId = "11111111-1111-4111-8111-111111111111";
const conversationId = "22222222-2222-4222-8222-222222222222";
const messageId = "33333333-3333-4333-8333-333333333333";

test("push requires a matching subscription and replaces duplicate messages", async ({
  browserName,
  baseURL,
}) => {
  test.skip(browserName !== "chromium");
  // Chromium denies persistent notifications in incognito contexts.
  const context = await chromium.launchPersistentContext("", {
    baseURL,
    headless: true,
    channel: process.env.PLAYWRIGHT_PUSH_CHANNEL,
    ignoreDefaultArgs: ["--disable-notifications"],
  });
  try {
    const page = await context.newPage();
    await page.goto("/login");
    await context.grantPermissions(["notifications"], {
      origin: new URL(page.url()).origin,
    });
    const permission = await page.evaluate(() => Notification.permission);
    if (process.env.PLAYWRIGHT_PUSH_CHANNEL) expect(permission).toBe("granted");
    await page.evaluate(async (id) => {
      const cache = await caches.open("dio-push");
      await cache.put("/notification-owner", new Response(id));
      if (!(await navigator.serviceWorker.getRegistration()))
        await navigator.serviceWorker.register("/notifications-sw.js");
      await navigator.serviceWorker.ready;
    }, subscriptionId);
    const worker = context.serviceWorkers()[0]!;
    // The headless shell reports denied even after granting via CDP.
    if (permission !== "granted")
      await worker.evaluate(() => {
        const scope = globalThis as unknown as ServiceWorkerGlobalScope;
        const tags = new Set<string>();
        Object.defineProperty(scope.registration, "showNotification", {
          value: async (_title: string, options: NotificationOptions) => {
            tags.add(options.tag!);
          },
        });
        Object.defineProperty(scope.registration, "getNotifications", {
          value: async () => [...tags].map((tag) => ({ tag })),
        });
      });
    const payload = {
      subscriptionId,
      conversationId,
      eventId: messageId,
      messageId,
      createdSeq: 4,
      title: "DIO Messenger",
      body: "Новое сообщение",
    };
    async function push(data: typeof payload) {
      await worker.evaluate(async (payload) => {
        const scope = globalThis as unknown as ServiceWorkerGlobalScope;
        const event = new PushEvent("push", { data: JSON.stringify(payload) });
        const pending: Promise<unknown>[] = [];
        Object.defineProperty(event, "waitUntil", {
          value: (promise: Promise<unknown>) => pending.push(promise),
        });
        scope.dispatchEvent(event);
        await Promise.all(pending);
      }, data);
    }
    async function tags() {
      return worker.evaluate(async () =>
        (
          await (
            globalThis as unknown as ServiceWorkerGlobalScope
          ).registration.getNotifications()
        ).map((item) => item.tag),
      );
    }
    await push({ ...payload, subscriptionId: messageId });
    await push({ ...payload, conversationId: "https://example.com" });
    expect(await tags()).toEqual([]);
    await push(payload);
    await push(payload);
    expect(await tags()).toEqual(["message:" + messageId]);
    await page.evaluate(async () => {
      for (const notification of await (
        await navigator.serviceWorker.ready
      ).getNotifications())
        notification.close();
    });
  } finally {
    await context.close();
  }
});

test("settings never prompt on load and explain blocked permission", async ({
  context,
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium");
  await context.addInitScript((id) => {
    localStorage.setItem(
      "dio-messenger:auth",
      JSON.stringify({
        session: { userId: id, accountKey: id },
        tokens: {
          accessToken: "fixture",
          refreshToken: "fixture",
          expiresAt: Date.now() + 600000,
        },
      }),
    );
    Object.defineProperty(Notification, "permission", { get: () => "denied" });
    Notification.requestPermission = async () => {
      throw new Error("Unexpected permission request");
    };
  }, subscriptionId);
  await context.routeWebSocket("**/v1/ws?*", () => {});
  await context.route("**/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const json = url.pathname.endsWith("/config")
      ? { publicKey: "fixture", allowPreview: false }
      : url.pathname.endsWith("/preferences")
        ? {
            enabled: true,
            directMessages: true,
            groupMessages: true,
            mentions: true,
            replies: true,
            invitations: true,
            conversations: {},
          }
        : url.pathname.endsWith("/manifest")
          ? { conversations: [] }
          : url.pathname.endsWith("/tickets")
            ? { ticket: "fixture", expiresIn: 60 }
            : [];
    await route.fulfill({ json });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Уведомления", exact: true }).click();
  await expect(page.getByText(/Откройте настройки сайта/)).toBeVisible();
  await expect(page.getByText("Включить уведомления")).toHaveCount(0);
  await page.getByLabel("Тихие часы").check();
  const saved = page.waitForRequest(
    (req) =>
      req.url().endsWith("/notifications/preferences") && req.method() === "PATCH",
  );
  await page.getByRole("button", { name: "Сохранить" }).click();
  expect((await saved).postDataJSON().quietHours.start).toBe("22:00");
});

test("production PWA reopens offline with a root-relative API", async ({
  page,
  context,
  browserName,
}) => {
  test.skip(process.env.PLAYWRIGHT_PRODUCTION !== "1" || browserName !== "chromium");
  await page.route("**/messenger-runtime.json", (route) =>
    route.fulfill({
      json: {
        messengerApi: "/",
        deskApi: "/desk",
        deskWeb: "https://desk.example.invalid",
      },
    }),
  );
  await page.goto("/login");
  await expect
    .poll(() => page.evaluate(() => !!navigator.serviceWorker.controller))
    .toBe(true);
  await page.unroute("**/messenger-runtime.json");
  await context.setOffline(true);
  await page.goto("/?notification=" + conversationId);
  await expect(page.getByRole("heading", { name: /DIO Messenger/i })).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        JSON.parse(localStorage.getItem("dio-messenger:runtime-config")!).messengerApi,
    ),
  ).toBe("/");
});
