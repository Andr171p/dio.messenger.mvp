import {
  devices,
  expect,
  test,
  type BrowserContext,
  type WebSocketRoute,
} from "@playwright/test";
import { fileURLToPath } from "node:url";

test.use({ serviceWorkers: "block" });

const chatId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const otherChatId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const userId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const annaId = "11111111-1111-4111-8111-111111111111";
const ivanId = "22222222-2222-4222-8222-222222222222";
const olgaId = "33333333-3333-4333-8333-333333333333";
const sourceId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const replyId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const transparentPng = fileURLToPath(
  new URL("../public/brand/dios-mark.png", import.meta.url),
);

const chat = {
  id: chatId,
  type: "GROUP",
  title: "Дежурная смена",
  lastEventSeq: 81,
};

const secondChat = {
  id: otherChatId,
  type: "GROUP",
  title: "Вторая группа",
  lastEventSeq: 0,
  hasExternalMembers: false,
};

const baseMessage = {
  id: sourceId,
  conversationId: chatId,
  senderId: annaId,
  createdSeq: 1,
  content: { blocks: [{ type: "text", text: "Проверяем доступ к VPN." }] },
  createdAt: "2026-11-24T09:00:00Z",
};

async function installBaseContext(context: BrowserContext) {
  await context.routeWebSocket("**/v1/ws?*", () => {});
  await context.addInitScript(
    ({ currentUserId }) => {
      if (localStorage.getItem("dio-test-initialized")) return;
      localStorage.setItem("dio-test-initialized", "1");
      localStorage.setItem(
        "dio-messenger:auth",
        JSON.stringify({
          session: { userId: currentUserId, accountKey: currentUserId },
          tokens: {
            accessToken: "fixture",
            refreshToken: "fixture",
            expiresAt: Date.now() + 600_000,
          },
        }),
      );
    },
    { currentUserId: userId },
  );

  await context.route("**/v1/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/v1/")) {
      return route.fulfill({ status: 404, json: { detail: "Not mocked" } });
    }
    if (url.pathname.endsWith("/ws/tickets")) {
      return route.fulfill({
        json: {
          ticket: "fixture",
          expiresIn: 60,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      });
    }
    if (url.pathname.endsWith("/manifest")) {
      return route.fulfill({
        json: {
          conversations: [
            { conversationId: chatId, lastEventSeq: 81 },
            { conversationId: otherChatId, lastEventSeq: 0 },
          ],
        },
      });
    }
    if (url.pathname.endsWith("/conversations")) {
      return route.fulfill({ json: [chat, secondChat] });
    }
    if (url.pathname.includes(`/conversations/${otherChatId}/snapshot`)) {
      return route.fulfill({
        json: {
          conversation: secondChat,
          membership: { historyFromSeq: 1, lastReadMessageSeq: 0 },
          messages: [],
          snapshotEventSeq: 0,
        },
      });
    }
    if (url.pathname.endsWith("/snapshot")) {
      return route.fulfill({
        json: {
          conversation: chat,
          membership: { historyFromSeq: 1, lastReadMessageSeq: 1 },
          messages: [baseMessage],
          snapshotEventSeq: 81,
        },
      });
    }
    if (
      url.pathname.includes(`/conversations/${otherChatId}/messages`) &&
      route.request().method() === "GET"
    ) {
      return route.fulfill({ json: [] });
    }
    if (url.pathname.endsWith("/messages") && route.request().method() === "GET") {
      return route.fulfill({ json: [baseMessage] });
    }
    if (url.pathname.endsWith("/policy")) {
      return route.fulfill({
        json: {
          conversationId: chatId,
          allowAttachments: true,
          allowForwarding: true,
          allowExternalMembers: false,
          maxAttachmentBytes: 50_000_000,
          version: 1,
        },
      });
    }
    if (url.pathname.endsWith("/read-cursor")) {
      return route.fulfill({ json: { lastReadMessageSeq: 81 } });
    }
    if (url.pathname.endsWith("/delivery-cursor")) {
      return route.fulfill({ status: 204 });
    }
    if (url.pathname.endsWith("/message-receipts")) {
      return route.fulfill({ json: {} });
    }
    if (url.pathname.endsWith("/readers")) {
      return route.fulfill({
        json: { readCount: 0, eligibleCount: 1, readers: [], nextOffset: null },
      });
    }
    return route.fulfill({ json: [] });
  });

  await context.route("**/api/v1/users/**", async (route) => {
    const url = new URL(route.request().url());
    const id = url.pathname.split("/").pop() ?? "";
    const directory: Record<
      string,
      { id: string; email: string; full_name: string; username: string | null }
    > = {
      me: {
        id: userId,
        email: "engineer@example.test",
        full_name: "Дежурный Инженер",
        username: "engineer",
      },
      [userId]: {
        id: userId,
        email: "engineer@example.test",
        full_name: "Дежурный Инженер",
        username: "engineer",
      },
      [annaId]: {
        id: annaId,
        email: "anna.sokolova@example.test",
        full_name: "Анна Соколова",
        username: null,
      },
      [ivanId]: {
        id: ivanId,
        email: "ivan.petrov@example.test",
        full_name: "Иван Петров",
        username: "ipetrov",
      },
      [olgaId]: {
        id: olgaId,
        email: "olga.kuznetsova@example.test",
        full_name: "Ольга Кузнецова",
        username: "okuznetsova",
      },
    };
    const found = directory[id];
    if (found) return route.fulfill({ json: found });
    return route.fulfill({ status: 404, json: { detail: "User not found" } });
  });
}

test.beforeEach(async ({ context }) => {
  await installBaseContext(context);
});

test.describe("1. Member Removal Flow", () => {
  test("владелец удаляет участника из группы, обновляет счётчик и список @упоминаний", async ({
    page,
  }) => {
    let members = [
      { principalId: userId, role: "owner", historyFromSeq: 1 },
      { principalId: ivanId, role: "member", historyFromSeq: 1 },
      { principalId: olgaId, role: "member", historyFromSeq: 1 },
    ];
    let deletedMemberId: string | null = null;

    await page.route(`**/v1/conversations/${chatId}/members`, (route) =>
      route.fulfill({ json: members }),
    );
    await page.route(`**/v1/conversations/${chatId}/members/*`, (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      const url = new URL(route.request().url());
      deletedMemberId = url.pathname.split("/").pop() ?? null;
      members = members.filter((m) => m.principalId !== deletedMemberId);
      return route.fulfill({ status: 204 });
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Дежурная смена/ }).click();
    await expect(page.getByText(/3 участника/)).toBeVisible();

    await page
      .getByRole("button", { name: "Информация о беседе Дежурная смена" })
      .click();
    const infoDialog = page.getByRole("dialog", { name: "Информация о группе" });
    await expect(
      infoDialog.getByRole("heading", { name: "Участники · 3" }),
    ).toBeVisible();

    const ivanRow = infoDialog.getByRole("button", { name: /Иван Петров/ });
    await expect(ivanRow).toBeVisible();
    await ivanRow.click({ button: "right" });

    const removeBtn = infoDialog.getByRole("button", {
      name: "Удалить участника Иван Петров",
    });
    await expect(removeBtn).toBeVisible();

    page.once("dialog", (confirmDialog) => {
      expect(confirmDialog.type()).toBe("confirm");
      expect(confirmDialog.message()).toContain("Иван Петров");
      void confirmDialog.accept();
    });
    const deleteReq = page.waitForRequest(
      (req) =>
        req.method() === "DELETE" &&
        req.url().endsWith(`/v1/conversations/${chatId}/members/${ivanId}`),
    );
    await removeBtn.click();
    await deleteReq;

    expect(deletedMemberId).toBe(ivanId);
    await expect(ivanRow).toHaveCount(0);
    await expect(
      infoDialog.getByRole("heading", { name: "Участники · 2" }),
    ).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(infoDialog).toHaveCount(0);
    await expect(page.getByText(/2 участника/)).toBeVisible();

    await page.getByRole("button", { name: "Упомянуть участника" }).click();
    const mentionsList = page.getByRole("listbox", { name: "Упоминания" });
    await expect(
      mentionsList.getByRole("option", { name: /Ольга Кузнецова/ }),
    ).toBeVisible();
    await expect(mentionsList.getByRole("option", { name: /Иван Петров/ })).toHaveCount(
      0,
    );
  });

  test("владелец удаляет участника из профиля группы", async ({ page }) => {
    let members = [
      { principalId: userId, role: "owner", historyFromSeq: 1 },
      { principalId: ivanId, role: "member", historyFromSeq: 1 },
      { principalId: olgaId, role: "member", historyFromSeq: 1 },
    ];
    let deletedMemberId: string | null = null;

    await page.route(`**/v1/conversations/${chatId}/members`, (route) =>
      route.fulfill({ json: members }),
    );
    await page.route(`**/v1/conversations/${chatId}/members/*`, (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      const url = new URL(route.request().url());
      deletedMemberId = url.pathname.split("/").pop() ?? null;
      members = members.filter((m) => m.principalId !== deletedMemberId);
      return route.fulfill({ status: 204 });
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.getByRole("button", { name: /Дежурная смена/ }).click();
    await page
      .getByRole("button", { name: "Информация о беседе Дежурная смена" })
      .click();

    const infoDialog = page.getByRole("dialog", { name: "Информация о группе" });
    await infoDialog.getByRole("button", { name: /Иван Петров/ }).click();

    const profileDialog = page.getByRole("dialog", { name: "Профиль", exact: true });
    await expect(
      profileDialog.getByRole("heading", { name: "Иван Петров" }),
    ).toBeVisible();
    await expect(
      profileDialog.getByRole("button", { name: "Написать сообщение" }),
    ).toBeVisible();
    const removeBtn = profileDialog.getByRole("button", {
      name: "Удалить из группы",
    });
    await expect(removeBtn).toBeVisible();

    page.once("dialog", (confirmDialog) => {
      expect(confirmDialog.type()).toBe("confirm");
      expect(confirmDialog.message()).toBe("Удалить участника Иван Петров из группы?");
      void confirmDialog.accept();
    });
    const deleteReq = page.waitForRequest(
      (req) =>
        req.method() === "DELETE" &&
        req.url().endsWith(`/v1/conversations/${chatId}/members/${ivanId}`),
    );
    await removeBtn.click();
    await deleteReq;

    expect(deletedMemberId).toBe(ivanId);
    await expect(profileDialog).toHaveCount(0);
    await expect(infoDialog.getByRole("button", { name: /Иван Петров/ })).toHaveCount(
      0,
    );
    await expect(
      infoDialog.getByRole("heading", { name: "Участники · 2" }),
    ).toBeVisible();
  });

  test("владелец не видит удаление в своём профиле группы", async ({ page }) => {
    await page.route(`**/v1/conversations/${chatId}/members`, (route) =>
      route.fulfill({
        json: [
          { principalId: userId, role: "owner", historyFromSeq: 1 },
          { principalId: ivanId, role: "member", historyFromSeq: 1 },
        ],
      }),
    );

    await page.goto("/");
    await page.getByRole("button", { name: /Дежурная смена/ }).click();
    await page
      .getByRole("button", { name: "Информация о беседе Дежурная смена" })
      .click();

    const infoDialog = page.getByRole("dialog", { name: "Информация о группе" });
    await infoDialog.getByRole("button", { name: /Дежурный Инженер/ }).click();

    const profileDialog = page.getByRole("dialog", { name: "Мой профиль" });
    await expect(profileDialog.getByText("Дежурный Инженер")).toBeVisible();
    await expect(
      profileDialog.getByRole("button", { name: "Удалить из группы" }),
    ).toHaveCount(0);
  });

  test("обычный участник не видит действие удаления при правом клике по участнику", async ({
    page,
  }) => {
    await page.route(`**/v1/conversations/${chatId}/members`, (route) =>
      route.fulfill({
        json: [
          { principalId: userId, role: "member", historyFromSeq: 1 },
          { principalId: ivanId, role: "owner", historyFromSeq: 1 },
          { principalId: olgaId, role: "member", historyFromSeq: 1 },
        ],
      }),
    );

    await page.goto("/");
    await page.getByRole("button", { name: /Дежурная смена/ }).click();
    await page
      .getByRole("button", { name: "Информация о беседе Дежурная смена" })
      .click();

    const infoDialog = page.getByRole("dialog", { name: "Информация о группе" });
    const olgaRow = infoDialog.getByRole("button", { name: /Ольга Кузнецова/ });
    const ivanRow = infoDialog.getByRole("button", { name: /Иван Петров/ });
    await expect(olgaRow).toBeVisible();

    await olgaRow.click({ button: "right" });
    await expect(
      infoDialog.getByRole("button", { name: /Удалить участника/ }),
    ).toHaveCount(0);

    await ivanRow.click({ button: "right" });
    await expect(
      infoDialog.getByRole("button", { name: /Удалить участника/ }),
    ).toHaveCount(0);

    await olgaRow.click();
    const profileDialog = page.getByRole("dialog", { name: "Профиль", exact: true });
    await expect(
      profileDialog.getByRole("button", { name: "Написать сообщение" }),
    ).toBeVisible();
    await expect(
      profileDialog.getByRole("button", { name: "Удалить из группы" }),
    ).toHaveCount(0);
  });

  test("исключённый участник мгновенно теряет открытый чат и запись в боковой панели по access.revoked", async ({
    page,
  }) => {
    let socket: WebSocketRoute | undefined;
    await page.routeWebSocket("**/v1/ws?*", (route) => {
      socket = route;
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Дежурная смена/ }).click();
    await expect(page.getByRole("heading", { name: "Дежурная смена" })).toBeVisible();
    await expect(
      page
        .getByRole("region", { name: "История сообщений" })
        .getByText("Проверяем доступ к VPN.", { exact: true }),
    ).toBeVisible();
    await expect.poll(() => !!socket).toBe(true);

    socket!.send(
      JSON.stringify({
        type: "access.revoked",
        payload: { conversationId: chatId },
      }),
    );

    await expect(
      page.getByText("Выберите беседу, чтобы начать переписку."),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: /Дежурная смена/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Вторая группа/ })).toBeVisible();
  });
});

test("2. сохраняет профили отправителей офлайн без деградации в «Участник» и без @<uuid>", async ({
  page,
}) => {
  let deskFail = false;
  const forwardedMessage = {
    id: replyId,
    conversationId: chatId,
    senderId: userId,
    createdSeq: 2,
    createdAt: "2026-11-24T09:05:00Z",
    content: {
      blocks: [{ type: "text", text: "Сводка по резервному узлу." }],
      forwardedFrom: {
        conversationId: otherChatId,
        messageId: "44444444-4444-4444-8444-444444444444",
        authorId: annaId,
      },
    },
  };

  await page.route(`**/v1/conversations/${chatId}/snapshot*`, (route) =>
    route.fulfill({
      json: {
        conversation: chat,
        membership: { historyFromSeq: 1, lastReadMessageSeq: 2 },
        messages: [baseMessage, forwardedMessage],
        snapshotEventSeq: 81,
      },
    }),
  );
  await page.route(`**/v1/conversations/${chatId}/messages*`, (route) =>
    route.fulfill({ json: [baseMessage, forwardedMessage] }),
  );
  await page.route(`**/v1/conversations/${chatId}/members`, (route) =>
    route.fulfill({
      json: [
        { principalId: userId, role: "owner", historyFromSeq: 1 },
        { principalId: annaId, role: "member", historyFromSeq: 1 },
      ],
    }),
  );
  await page.route("**/api/v1/users/**", (route) => {
    if (deskFail) return route.abort("failed");
    return route.fallback();
  });

  await page.goto("/");
  await page.getByRole("button", { name: /Дежурная смена/ }).click();
  await expect(
    page.locator("main").getByText("Анна Соколова", { exact: true }),
  ).toBeVisible();
  await expect(
    page.locator("main").getByText("Переслано от: Анна Соколова", { exact: true }),
  ).toBeVisible();

  // Убеждаемся, что профиль Анны записан в IndexedDB перед отключением Desk.
  await expect
    .poll(async () =>
      page.evaluate(
        ({ account, targetId }) =>
          new Promise<boolean>((resolve) => {
            const req = indexedDB.open(`dio-messenger:${account}`);
            req.onerror = () => resolve(false);
            req.onsuccess = () => {
              const db = req.result;
              if (!db.objectStoreNames.contains("profiles")) {
                db.close();
                resolve(false);
                return;
              }
              const getReq = db
                .transaction("profiles")
                .objectStore("profiles")
                .get([account, targetId]);
              getReq.onsuccess = () => {
                db.close();
                resolve(getReq.result?.fullName === "Анна Соколова");
              };
              getReq.onerror = () => {
                db.close();
                resolve(false);
              };
            };
          }),
        { account: userId, targetId: annaId },
      ),
    )
    .toBe(true);

  deskFail = true;
  await page.reload();
  await page.getByRole("button", { name: /Дежурная смена/ }).click();

  await expect(
    page.locator("main").getByText("Анна Соколова", { exact: true }),
  ).toBeVisible();
  await expect(
    page.locator("main").getByText("Переслано от: Анна Соколова", { exact: true }),
  ).toBeVisible();
  await expect(page.locator("main").getByText("Участник", { exact: true })).toHaveCount(
    0,
  );
  await expect(
    page.locator("main").getByText("Переслано", { exact: true }),
  ).toHaveCount(0);

  await page.getByRole("button", { name: "Участники беседы" }).click();
  const infoDialog = page.getByRole("dialog", { name: "Информация о группе" });
  const annaButton = infoDialog.getByRole("button", { name: /Анна Соколова/ });
  await expect(annaButton).toBeVisible();
  await annaButton.click();

  const profileDialog = page.getByRole("dialog", { name: "Профиль" });
  await expect(
    profileDialog.getByRole("heading", { name: "Анна Соколова" }),
  ).toBeVisible();
  await expect(profileDialog).not.toContainText("@");
  await expect(profileDialog).not.toContainText(annaId);
});

test("3. обновляет ленту и превью при live-редактировании, закрывает MediaViewer и сбрасывает редактирование при удалении", async ({
  page,
}) => {
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket("**/v1/ws?*", (route) => {
    socket = route;
  });

  const photoAssetId = "55555555-5555-4555-8555-555555555555";
  const photoMessage = {
    id: sourceId,
    conversationId: chatId,
    senderId: annaId,
    createdSeq: 1,
    createdAt: "2026-11-24T09:00:00Z",
    content: {
      blocks: [
        { type: "media", assetId: photoAssetId },
        { type: "text", text: "Схема стойки" },
      ],
    },
  };
  const replyMessage = {
    id: replyId,
    conversationId: chatId,
    senderId: userId,
    createdSeq: 2,
    createdAt: "2026-11-24T09:03:00Z",
    replyToId: sourceId,
    content: {
      blocks: [{ type: "text", text: "Проверяю коммутацию" }],
    },
  };

  const pendingEvents: Record<string, unknown[]> = {};

  await page.route(`**/v1/conversations/${chatId}/snapshot*`, (route) =>
    route.fulfill({
      json: {
        conversation: chat,
        membership: { historyFromSeq: 1, lastReadMessageSeq: 2 },
        messages: [photoMessage, replyMessage],
        snapshotEventSeq: 81,
      },
    }),
  );
  await page.route(`**/v1/conversations/${chatId}/messages*`, (route) =>
    route.fulfill({ json: [photoMessage, replyMessage] }),
  );
  await page.route(`**/v1/conversations/${chatId}/events?*`, (route) => {
    const afterSeq = new URL(route.request().url()).searchParams.get("afterSeq") ?? "";
    return route.fulfill({ json: pendingEvents[afterSeq] ?? [] });
  });
  await page.route(`**/v1/media/${photoAssetId}`, (route) =>
    route.fulfill({
      json: {
        id: photoAssetId,
        filename: "rack.png",
        contentType: "image/png",
        size: 1024,
        status: "ready",
        meta: { type: "image", width: 640, height: 480 },
      },
    }),
  );
  await page.route(`**/v1/media/${photoAssetId}/access`, (route) =>
    route.fulfill({
      json: {
        url: "http://localhost:9010/rack.png",
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      },
    }),
  );
  await page.route(`**/v1/media/${photoAssetId}/gallery?*`, (route) =>
    route.fulfill({
      json: { position: 1, total: 1, senderId: annaId, sentAt: photoMessage.createdAt },
    }),
  );
  await page.route(`**/v1/media/${photoAssetId}/content*`, (route) =>
    route.fulfill({ contentType: "image/png", path: transparentPng }),
  );

  await page.goto("/");
  const sidebarChatButton = page
    .locator("section")
    .getByRole("button", { name: /^Дежурная смена/ });
  await sidebarChatButton.click();
  await expect(
    page.locator("main").getByText("Проверяю коммутацию", { exact: true }),
  ).toBeVisible();
  await expect(sidebarChatButton).toContainText("Проверяю коммутацию");
  await expect.poll(() => !!socket).toBe(true);

  // 1) Live message.edited -> обновляет текст сообщения в ленте и превью в списке чатов.
  pendingEvents["81"] = [
    {
      id: "01000000-0000-4000-8000-000000000082",
      conversationId: chatId,
      seq: 82,
      type: "message.edited",
      payload: {
        messageId: replyId,
        revision: 2,
        content: {
          blocks: [{ type: "text", text: "Коммутация подтверждена" }],
        },
      },
    },
  ];
  socket!.send(
    JSON.stringify({
      type: "message.edited",
      payload: { conversationId: chatId, eventSeq: 82 },
    }),
  );

  await expect(
    page.locator("main").getByText("Коммутация подтверждена", { exact: true }),
  ).toBeVisible();
  await expect(
    page.locator("main").getByText("Проверяю коммутацию", { exact: true }),
  ).toHaveCount(0);
  await expect(sidebarChatButton).toContainText("Коммутация подтверждена");

  // 2) Фото открыто в MediaViewer + есть ответ на него -> WS message.deleted закрывает просмотрщик и обновляет цитату.
  await expect(
    page.locator("main").getByRole("button", { name: "Схема стойки" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "rack.png" }).click();
  const viewer = page.getByRole("dialog", { name: "Предпросмотр rack.png" });
  await expect(viewer).toBeVisible();

  pendingEvents["82"] = [
    {
      id: "01000000-0000-4000-8000-000000000083",
      conversationId: chatId,
      seq: 83,
      type: "message.deleted",
      payload: { messageId: sourceId },
    },
  ];
  socket!.send(
    JSON.stringify({
      type: "message.deleted",
      payload: { conversationId: chatId, eventSeq: 83 },
    }),
  );

  await expect(viewer).toHaveCount(0);
  await expect(
    page.locator("main").getByText("Сообщение удалено", { exact: true }),
  ).toHaveCount(2);
  await expect(
    page.locator("main").getByRole("button", { name: "Сообщение удалено" }),
  ).toBeVisible();

  // 3) Редактируемое сообщение удаляется через WS -> режим редактирования в композере чисто сбрасывается.
  const editor = page.getByRole("textbox", { name: "Текст сообщения" });
  await editor.fill("Черновик нового сообщения");

  await page
    .locator("main")
    .getByText("Коммутация подтверждена", { exact: true })
    .click({ button: "right" });
  await page.getByRole("menuitem", { name: "Редактировать" }).click();
  await expect(page.getByText("Редактирование")).toBeVisible();
  await expect(editor).toHaveValue("Коммутация подтверждена");

  pendingEvents["83"] = [
    {
      id: "01000000-0000-4000-8000-000000000084",
      conversationId: chatId,
      seq: 84,
      type: "message.deleted",
      payload: { messageId: replyId },
    },
  ];
  socket!.send(
    JSON.stringify({
      type: "message.deleted",
      payload: { conversationId: chatId, eventSeq: 84 },
    }),
  );

  await expect(page.getByText("Редактирование")).toHaveCount(0);
  await expect(editor).toHaveValue("Черновик нового сообщения");
});

test("4. поддерживает @упоминания в группе из 30 участников и изолирует композер в темах", async ({
  page,
}) => {
  const topicId = "77777777-7777-4777-8777-777777777777";
  const largeGroupMembers = Array.from({ length: 30 }, (_, index) => {
    const num = index + 1;
    const padded = String(num).padStart(2, "0");
    const id = num === 1 ? userId : `00000000-0000-4000-8000-0000000000${padded}`;
    return {
      id,
      role: num === 1 ? "owner" : "member",
      fullName:
        num === 1
          ? "Дежурный Инженер"
          : num === 28
            ? "Сотрудник 28 Богданов"
            : num === 5
              ? "Сотрудник 05 Волкова"
              : `Сотрудник ${padded}`,
      username:
        num === 1
          ? "engineer"
          : num === 28
            ? "bogdanov28"
            : num === 5
              ? "volkova05"
              : `member_${padded}`,
      email: `user${padded}@example.test`,
    };
  });

  // Каталог приглашений возвращает пустой список — пикер обязан опираться на /members + профили.
  await page.route("**/v1/directory/users*", (route) => route.fulfill({ json: [] }));
  await page.route(`**/v1/conversations/${chatId}/members`, (route) =>
    route.fulfill({
      json: largeGroupMembers.map((m) => ({
        principalId: m.id,
        role: m.role,
        historyFromSeq: 1,
      })),
    }),
  );
  await page.route(`**/v1/conversations/${chatId}/threads`, (route) =>
    route.fulfill({
      json: [{ id: topicId, title: "Инциденты сети", createdBy: userId }],
    }),
  );
  await page.route("**/api/v1/users/**", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop() ?? "";
    const resolvedId = id === "me" ? userId : id;
    const found = largeGroupMembers.find((m) => m.id === resolvedId);
    if (!found) return route.fulfill({ status: 404, json: {} });
    return route.fulfill({
      json: {
        id: found.id,
        email: found.email,
        full_name: found.fullName,
        username: found.username,
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: /Дежурная смена/ }).click();

  const editor = page.getByRole("textbox", { name: "Текст сообщения" });
  await expect(editor).toBeEnabled();

  // 1) Кнопка @ автоматически фокусирует поле «Поиск участника», фильтрация + Enter вставляет участника #28.
  await page.getByRole("button", { name: "Упомянуть участника" }).click();
  const searchInput = page.getByRole("textbox", { name: "Поиск участника" });
  await expect(searchInput).toBeVisible();
  await expect(searchInput).toBeFocused();

  const mentionsList = page.getByRole("listbox", { name: "Упоминания" });
  await expect(mentionsList.getByRole("option")).toHaveCount(30);

  await page.keyboard.type("Богданов");
  await expect(mentionsList.getByRole("option")).toHaveCount(1);
  await expect(
    mentionsList.getByRole("option", { name: /Сотрудник 28 Богданов/ }),
  ).toBeVisible();
  await page.keyboard.press("Enter");

  await expect(mentionsList).toHaveCount(0);
  await expect(editor).toHaveValue("@bogdanov28 ");

  // 2) Повторное открытие кнопки @ (даже вплотную к первому упоминанию без пробела) добавляет второе через пробел, не затирая первое.
  await editor.press("Backspace");
  await expect(editor).toHaveValue("@bogdanov28");
  await page.getByRole("button", { name: "Упомянуть участника" }).click();
  await expect(searchInput).toBeFocused();
  await page.keyboard.type("Волкова");
  await expect(
    mentionsList.getByRole("option", { name: /Сотрудник 05 Волкова/ }),
  ).toBeVisible();
  await page.keyboard.press("Enter");

  await expect(editor).toHaveValue("@bogdanov28 @volkova05 ");
  await expect(editor).toBeFocused();

  // 3) Вывод курсора за пределы inline @query закрывает inline-пикер.
  await editor.pressSequentially("проверьте @бог");
  await expect(mentionsList).toBeVisible();
  await expect(searchInput).toHaveCount(0);
  for (let i = 0; i < 5; i += 1) {
    await editor.press("ArrowLeft");
  }
  await expect(mentionsList).toHaveCount(0);

  // 4) Переход в тему изолирует черновик композера и состояние @mention пикера.
  for (let i = 0; i < 5; i += 1) {
    await editor.press("ArrowRight");
  }
  await expect(mentionsList).toBeVisible();

  const topicsNav = page.getByRole("navigation", { name: "Темы группы" });
  await topicsNav.getByRole("button", { name: "Инциденты сети", exact: true }).click();

  await expect(mentionsList).toHaveCount(0);
  await expect(editor).toHaveValue("");

  await page.getByRole("button", { name: "Упомянуть участника" }).click();
  await expect(page.getByRole("textbox", { name: "Поиск участника" })).toBeFocused();
  await expect(
    page
      .getByRole("listbox", { name: "Упоминания" })
      .getByRole("option", { name: /Сотрудник 28 Богданов/ }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  await editor.fill("Сообщение только в теме");
  await topicsNav.getByRole("button", { name: "Общий чат", exact: true }).click();
  await expect(editor).toHaveValue("@bogdanov28 @volkova05 проверьте @бог");
});

test("5. пересылает фото с автором в другой чат и сразу отображает клонированную миниатюру и просмотрщик", async ({
  page,
}) => {
  const sourceAssetId = "66666666-6666-4666-8666-666666666666";
  const clonedAssetId = "88888888-8888-4888-8888-888888888888";
  const forwardedServerId = "99999999-9999-4999-8999-999999999999";

  const sourcePhotoMessage = {
    id: sourceId,
    conversationId: chatId,
    senderId: annaId,
    createdSeq: 1,
    createdAt: "2026-11-24T09:00:00Z",
    content: {
      blocks: [{ type: "media", assetId: sourceAssetId }],
    },
  };

  let forwardedPostPayload: Record<string, unknown> | undefined;
  const clonedContentRoles: string[] = [];

  await page.route(`**/v1/conversations/${chatId}/snapshot*`, (route) =>
    route.fulfill({
      json: {
        conversation: chat,
        membership: { historyFromSeq: 1, lastReadMessageSeq: 1 },
        messages: [sourcePhotoMessage],
        snapshotEventSeq: 81,
      },
    }),
  );
  await page.route(`**/v1/conversations/${chatId}/messages*`, (route) =>
    route.fulfill({ json: [sourcePhotoMessage] }),
  );

  for (const assetId of [sourceAssetId, clonedAssetId]) {
    await page.route(`**/v1/media/${assetId}`, (route) =>
      route.fulfill({
        json: {
          id: assetId,
          filename: "datacenter-photo.png",
          contentType: "image/png",
          size: 4096,
          status: "ready",
          hasThumbnail: true,
          meta: { type: "image", width: 800, height: 600 },
        },
      }),
    );
    await page.route(`**/v1/media/${assetId}/access`, (route) =>
      route.fulfill({
        json: {
          url: `http://localhost:9010/${assetId}.png`,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
      }),
    );
    await page.route(`**/v1/media/${assetId}/content*`, (route) => {
      if (assetId === clonedAssetId) {
        const role = new URL(route.request().url()).searchParams.get("role") ?? "";
        clonedContentRoles.push(role);
      }
      return route.fulfill({ contentType: "image/png", path: transparentPng });
    });
  }

  await page.route(`**/v1/media/${clonedAssetId}/gallery?*`, (route) =>
    route.fulfill({
      json: {
        position: 1,
        total: 1,
        senderId: userId,
        sentAt: new Date().toISOString(),
      },
    }),
  );

  await page.route(`**/v1/conversations/${otherChatId}/messages*`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON() as Record<string, unknown>;
    forwardedPostPayload = body;
    return route.fulfill({
      status: 201,
      json: {
        id: forwardedServerId,
        clientMessageId: body.clientMessageId,
        createdSeq: 1,
        eventSeq: 1,
        revision: 1,
        content: {
          blocks: [{ type: "media", assetId: clonedAssetId }],
          forwardedFrom: {
            conversationId: chatId,
            messageId: sourceId,
            authorId: annaId,
          },
        },
      },
    });
  });

  await page.goto("/");
  await page.getByRole("button", { name: /Дежурная смена/ }).click();

  const sourceImageBtn = page.getByRole("button", { name: "datacenter-photo.png" });
  await expect(sourceImageBtn).toBeVisible();
  await sourceImageBtn.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Переслать" }).click();

  const forwardDialog = page.getByRole("dialog", { name: "Переслать сообщение" });
  await forwardDialog.getByRole("button", { name: /Вторая группа/ }).click();

  const postDone = page.waitForResponse(
    (res) =>
      res.request().method() === "POST" &&
      res.url().includes(`/v1/conversations/${otherChatId}/messages`),
  );
  await forwardDialog.getByRole("button", { name: "Переслать", exact: true }).click();
  await postDone;

  expect(forwardedPostPayload).toMatchObject({
    forwardedFrom: {
      conversationId: chatId,
      messageId: sourceId,
    },
  });

  await page.getByRole("button", { name: /Вторая группа/ }).click();
  await expect(
    page.locator("main").getByText("Переслано от: Анна Соколова", { exact: true }),
  ).toBeVisible();

  const forwardedImageBtn = page
    .locator("main")
    .getByRole("button", { name: "datacenter-photo.png" });
  await expect(forwardedImageBtn.getByRole("img")).toHaveAttribute("src", /^blob:/);
  expect(clonedContentRoles).toContain("thumbnail");

  await forwardedImageBtn.click();
  const viewer = page.getByRole("dialog", {
    name: "Предпросмотр datacenter-photo.png",
  });
  await expect(viewer).toBeVisible();
  await expect(viewer.getByRole("img")).toHaveAttribute("src", /^blob:/);
});

test("6. показывает кнопку «К последним сообщениям» при прокрутке вверх и не скачивает миниатюры повторно", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });

  const thumbnailCounts = new Map<string, number>();
  const assetIds: string[] = [];

  const messages = Array.from({ length: 48 }, (_, index) => {
    const seq = index + 1;
    const isPhoto = index % 4 === 0;
    if (isPhoto) {
      const padded = String(seq).padStart(2, "0");
      const assetId = `a0000000-0000-4000-8000-0000000000${padded}`;
      assetIds.push(assetId);
      return {
        id: `b0000000-0000-4000-8000-0000000000${padded}`,
        conversationId: chatId,
        senderId: seq % 2 === 0 ? userId : annaId,
        createdSeq: seq,
        createdAt: new Date(Date.UTC(2026, 10, 24, 9, index)).toISOString(),
        content: {
          blocks: [
            { type: "media", assetId },
            { type: "text", text: `Фотоотчёт №${seq}` },
          ],
        },
      };
    }
    const padded = String(seq).padStart(2, "0");
    return {
      id: `b0000000-0000-4000-8000-0000000000${padded}`,
      conversationId: chatId,
      senderId: seq % 2 === 0 ? userId : annaId,
      createdSeq: seq,
      createdAt: new Date(Date.UTC(2026, 10, 24, 9, index)).toISOString(),
      content: {
        blocks: [{ type: "text", text: `Запись журнала №${seq}` }],
      },
    };
  });

  await page.route(`**/v1/conversations/${chatId}/snapshot*`, (route) =>
    route.fulfill({
      json: {
        conversation: chat,
        membership: { historyFromSeq: 1, lastReadMessageSeq: 48 },
        messages,
        snapshotEventSeq: 81,
      },
    }),
  );
  await page.route(`**/v1/conversations/${chatId}/messages*`, (route) =>
    route.fulfill({ json: messages }),
  );

  for (const assetId of assetIds) {
    const filename = `thumb-${assetId.slice(-2)}.png`;
    await page.route(`**/v1/media/${assetId}`, (route) =>
      route.fulfill({
        json: {
          id: assetId,
          filename,
          contentType: "image/png",
          size: 2048,
          status: "ready",
          hasThumbnail: true,
          meta: { type: "image", width: 640, height: 360 },
        },
      }),
    );
    await page.route(`**/v1/media/${assetId}/access`, (route) =>
      route.fulfill({
        json: {
          url: `http://localhost:9010/${filename}`,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
      }),
    );
    await page.route(`**/v1/media/${assetId}/content*`, (route) => {
      const role = new URL(route.request().url()).searchParams.get("role");
      if (role === "thumbnail") {
        thumbnailCounts.set(assetId, (thumbnailCounts.get(assetId) ?? 0) + 1);
      }
      return route.fulfill({ contentType: "image/png", path: transparentPng });
    });
  }

  await page.goto("/");
  await page.getByRole("button", { name: /Дежурная смена/ }).click();

  const history = page.getByRole("region", { name: "История сообщений" });
  await expect(
    history.getByText("Запись журнала №48", { exact: true }),
  ).toBeInViewport();

  const jumpButton = page.getByRole("button", {
    name: "К последним сообщениям",
    exact: true,
  });
  await expect(jumpButton).toHaveCount(0);

  // Ждём завершения загрузки всех смонтированных нижних миниатюр перед прокруткой.
  for (const name of ["thumb-37.png", "thumb-41.png", "thumb-45.png"]) {
    await expect(
      history.getByRole("button", { name }).getByRole("img"),
    ).toHaveAttribute("src", /^blob:/);
  }
  await page.waitForLoadState("networkidle");

  // Прокручиваем вверх >300px при 0 непрочитанных сообщений -> появляется кнопка быстрого возврата вниз.
  await history.evaluate(async (root) => {
    root.scrollTop = Math.max(0, root.scrollHeight - root.clientHeight - 420);
    root.dispatchEvent(new Event("scroll"));
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  await expect(jumpButton).toBeVisible();
  await page.waitForLoadState("networkidle");

  await jumpButton.click();
  await expect(jumpButton).toHaveCount(0);
  await expect(
    history.getByText("Запись журнала №48", { exact: true }),
  ).toBeInViewport();

  // Прокручиваем до самого верха (нижние миниатюры полностью размонтируются виртуализатором).
  await history.evaluate(async (root) => {
    root.scrollTop = 0;
    root.dispatchEvent(new Event("scroll"));
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  await expect(history.getByText("Фотоотчёт №1", { exact: true })).toBeInViewport();
  for (const name of ["thumb-01.png", "thumb-05.png", "thumb-09.png"]) {
    await expect(
      history.getByRole("button", { name }).getByRole("img"),
    ).toHaveAttribute("src", /^blob:/);
  }
  await expect(history.getByRole("button", { name: "thumb-45.png" })).toHaveCount(0);
  await page.waitForLoadState("networkidle");

  // Возвращаемся в самый низ (нижние элементы монтируются заново из кэша без повторного скачивания).
  await history.evaluate(async (root) => {
    root.scrollTop = root.scrollHeight;
    root.dispatchEvent(new Event("scroll"));
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
  await expect(
    history.getByText("Запись журнала №48", { exact: true }),
  ).toBeInViewport();
  for (const name of ["thumb-37.png", "thumb-41.png", "thumb-45.png"]) {
    await expect(
      history.getByRole("button", { name }).getByRole("img"),
    ).toHaveAttribute("src", /^blob:/);
  }
  await page.waitForLoadState("networkidle");

  // Проверяем только миниатюры, которые успели догрузиться (src="blob:...") до прокрутки:
  // отмена незавершённых overscan-запросов через signal сохраняет отзывчивость сети при быстром скролле.
  expect(thumbnailCounts.size).toBeGreaterThanOrEqual(6);
  for (const seq of ["01", "05", "09", "37", "41", "45"]) {
    const assetId = `a0000000-0000-4000-8000-0000000000${seq}`;
    expect(
      thumbnailCounts.get(assetId),
      `thumbnail ${assetId} downloaded more than once`,
    ).toBe(1);
  }
});

test("7. на мобильном touch-устройстве долгое нажатие открывает контекстное меню без выделения текста и не закрывает его при отпускании пальца", async ({
  browser,
  browserName,
}) => {
  const mobileContext = await browser.newContext({
    ...(browserName === "firefox"
      ? { viewport: { width: 390, height: 844 }, hasTouch: true }
      : devices["Pixel 7"]),
    serviceWorkers: "block",
  });
  try {
    await installBaseContext(mobileContext);
    const page = await mobileContext.newPage();

    await page.goto("/");
    await page.getByRole("button", { name: /Дежурная смена/ }).click();

    const history = page.getByRole("region", { name: "История сообщений" });
    const messageText = history.getByText("Проверяем доступ к VPN.", { exact: true });
    await expect(messageText).toBeVisible();

    if (browserName !== "firefox") {
      expect(
        await page.evaluate(() => window.matchMedia("(pointer: coarse)").matches),
      ).toBe(true);
    }

    const box = (await messageText.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;

    await messageText.evaluate(
      (node, coords) => {
        node.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            pointerType: "touch",
            isPrimary: true,
            button: 0,
            buttons: 1,
            clientX: coords.x,
            clientY: coords.y,
          }),
        );
      },
      { x, y },
    );

    await page.waitForTimeout(520);

    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Ответить" })).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");

    // Отпускаем палец: браузер генерирует pointerup и синтетический click на элементе сообщения.
    await messageText.evaluate(
      (node, coords) => {
        node.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            pointerType: "touch",
            isPrimary: true,
            button: 0,
            buttons: 0,
            clientX: coords.x,
            clientY: coords.y,
          }),
        );
        node.dispatchEvent(
          new MouseEvent("click", {
            bubbles: true,
            cancelable: true,
            button: 0,
            clientX: coords.x,
            clientY: coords.y,
          }),
        );
      },
      { x, y },
    );

    expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");
    await expect(menu).toBeVisible();
    await expect(page.getByRole("toolbar", { name: "Реакции" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Ответить" })).toBeVisible();

    // Меню остаётся интерактивным после отпускания пальца.
    await page.getByRole("menuitem", { name: "Ответить" }).click();
    await expect(menu).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Отменить ответ" })).toBeVisible();
  } finally {
    await mobileContext.close();
  }
});
