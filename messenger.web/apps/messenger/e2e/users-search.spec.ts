import { expect, test } from "@playwright/test";

test.use({ serviceWorkers: "block" });

const userId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const createdChatId = "12121212-1212-4121-8121-121212121212";
const olgaId = "99999999-9999-4999-8999-999999999999";

function makeDirectoryUser(index: number) {
  const suffix = String(index).padStart(4, "0");
  return {
    id: `10000000-0000-4000-8000-00000000${suffix}`,
    fullName: `Сотрудник ${String(index).padStart(2, "0")}`,
    username: `staff${index}`,
    email: `staff${index}@example.org`,
    principalKind: "staff",
  };
}

const page1 = Array.from({ length: 30 }, (_, index) => makeDirectoryUser(index + 1));
const olga = {
  id: olgaId,
  fullName: "Ольга Петрова",
  username: "olga.petrova",
  email: "olga.petrova@example.org",
  principalKind: "staff",
};
const page2 = [
  ...Array.from({ length: 5 }, (_, index) => makeDirectoryUser(index + 31)),
  olga,
];

test("поиск участников при создании группы обновляет список без прокрутки и подгружает вторую страницу", async ({
  page,
}) => {
  await page.routeWebSocket("**/v1/ws?*", () => {});
  await page.addInitScript(
    ({ id }) => {
      if (localStorage.getItem("dio-test-initialized")) return;
      localStorage.setItem("dio-test-initialized", "1");
      localStorage.setItem(
        "dio-messenger:auth",
        JSON.stringify({
          session: { userId: id, accountKey: id },
          tokens: {
            accessToken: "fixture",
            refreshToken: "fixture",
            expiresAt: Date.now() + 600_000,
          },
        }),
      );
    },
    { id: userId },
  );

  const directoryCalls: string[] = [];
  let createdBody: Record<string, unknown> = {};

  await page.route("**/v1/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/ws/tickets")) {
      return route.fulfill({ json: { ticket: "fixture", expiresIn: 60 } });
    }
    if (url.pathname.endsWith("/manifest")) {
      return route.fulfill({ json: { conversations: [] } });
    }
    if (url.pathname.endsWith("/conversations") && route.request().method() === "GET") {
      return route.fulfill({ json: [] });
    }
    if (
      url.pathname.endsWith("/conversations") &&
      route.request().method() === "POST"
    ) {
      createdBody = route.request().postDataJSON() as Record<string, unknown>;
      return route.fulfill({
        status: 201,
        json: {
          id: createdChatId,
          type: "GROUP",
          title: createdBody.title,
          lastEventSeq: 0,
        },
      });
    }
    if (url.pathname.endsWith("/directory/users")) {
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const pageNum = Number(url.searchParams.get("page") ?? "1");
      directoryCalls.push(`page=${pageNum}&q=${q}`);
      if (q) {
        const all = [...page1, ...page2];
        const filtered = all.filter((user) =>
          [user.fullName, user.username, user.email].some((value) =>
            value.toLowerCase().includes(q),
          ),
        );
        return route.fulfill({ json: filtered });
      }
      return route.fulfill({ json: pageNum === 1 ? page1 : pageNum === 2 ? page2 : [] });
    }
    if (url.pathname.endsWith("/notifications/preferences")) {
      return route.fulfill({ json: { enabled: true } });
    }
    if (url.pathname.endsWith("/scheduled-messages")) {
      return route.fulfill({ json: [] });
    }
    if (url.pathname.endsWith("/blocked-conversations")) {
      return route.fulfill({ json: [] });
    }
    return route.fulfill({ json: [] });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Новый чат" }).click();

  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Группа", exact: true }).click();
  await dialog.getByLabel("Название группы").fill("Проектная группа");
  await dialog.getByRole("button", { name: "Далее" }).click();

  const searchInput = dialog.getByLabel("Поиск пользователя");
  await expect(searchInput).toBeFocused();
  await expect(dialog.getByRole("button", { name: /Сотрудник 01/ })).toBeVisible();

  const list = dialog.locator("ul");
  // Прокручиваем список до конца — должна автоматически подгрузиться 2-я страница.
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    el.dispatchEvent(new Event("scroll"));
  });
  await expect(dialog.getByRole("button", { name: /Ольга Петрова/ })).toBeAttached();
  await expect.poll(() => directoryCalls.includes("page=2&q=")).toBe(true);

  // Прокручиваем ещё ниже к Ольге, затем вводим запрос — список должен сам сбросить
  // прокрутку наверх и сразу показать найденную Ольгу без ручного скролла.
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await searchInput.fill("Петрова");

  const olgaButton = dialog.getByRole("button", { name: /Ольга Петрова/ });
  await expect(olgaButton).toBeVisible();
  await expect(olgaButton).toBeInViewport();
  await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(0);
  await expect(dialog.getByRole("button", { name: /Сотрудник 01/ })).toHaveCount(0);

  await olgaButton.click();
  await dialog.getByRole("button", { name: "Создать группу" }).click();

  await expect.poll(() => createdBody.memberIds).toEqual([olgaId]);
});
