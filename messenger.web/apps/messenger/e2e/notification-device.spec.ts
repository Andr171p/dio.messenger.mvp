import { expect, test } from "@playwright/test";

test("registers after explicit consent and disconnects before logout", async ({
  context,
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium");
  const userId = "11111111-1111-4111-8111-111111111111";
  const subscriptionId = "22222222-2222-4222-8222-222222222222";
  const endpoint = "https://fcm.googleapis.com/fcm/send/fixture";
  const calls: string[] = [];
  await context.addInitScript(
    ({ userId, endpoint }) => {
      localStorage.setItem(
        "dio-messenger:auth",
        JSON.stringify({
          session: { userId, accountKey: userId },
          tokens: {
            accessToken: "fixture",
            refreshToken: "fixture",
            expiresAt: Date.now() + 600000,
          },
        }),
      );
      let permission: NotificationPermission = "default";
      Object.defineProperty(Notification, "permission", { get: () => permission });
      Notification.requestPermission = async () => {
        localStorage.setItem("fixture.prompt", "yes");
        permission = "granted";
        return permission;
      };
      const device = {
        toJSON: () => ({ endpoint, keys: { auth: "fixture", p256dh: "fixture" } }),
        unsubscribe: async () => {
          localStorage.setItem("fixture.detached", "yes");
          return true;
        },
      };
      let active = false;
      Object.defineProperty(PushManager.prototype, "getSubscription", {
        value: async () => (active ? device : null),
      });
      Object.defineProperty(PushManager.prototype, "subscribe", {
        value: async () => {
          active = true;
          return device;
        },
      });
    },
    { userId, endpoint },
  );
  await context.routeWebSocket("**/v1/ws?*", () => {});
  await context.route("**/v1/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path.endsWith("/notifications/subscriptions")) {
      expect(req.postDataJSON().endpoint).toBe(endpoint);
      expect(req.postDataJSON()).not.toHaveProperty("userId");
      calls.push("register");
      return route.fulfill({ json: { id: subscriptionId } });
    }
    if (
      path.endsWith("/subscriptions/" + subscriptionId) &&
      req.method() === "DELETE"
    ) {
      calls.push("disable");
      return route.fulfill({ status: 204 });
    }
    if (path.endsWith("/auth/logout")) calls.push("logout");
    const result = path.endsWith("/config")
      ? { publicKey: "fixture", allowPreview: false }
      : path.endsWith("/preferences")
        ? { enabled: true, conversations: {} }
        : path.endsWith("/manifest")
          ? { conversations: [] }
          : path.endsWith("/tickets")
            ? { ticket: "fixture", expiresIn: 60 }
            : [];
    return route.fulfill({ json: result });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Уведомления", exact: true }).click();
  const button = page.getByRole("button", { name: "Включить уведомления" });
  await expect(button).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("fixture.prompt"))).toBeNull();
  await button.click();
  await expect(page.getByText("Браузер подписан на уведомления.")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("fixture.prompt"))).toBe("yes");
  await page.getByRole("button", { name: "Закрыть", exact: true }).click();
  await page.getByRole("button", { name: "Выйти из аккаунта" }).first().click();
  await expect.poll(() => calls).toEqual(["register", "disable", "logout"]);
  expect(await page.evaluate(() => localStorage.getItem("fixture.detached"))).toBe(
    "yes",
  );
  expect(
    await page.evaluate(
      async () =>
        !!(await (await caches.open("dio-push")).match("/notification-owner")),
    ),
  ).toBe(false);
});
