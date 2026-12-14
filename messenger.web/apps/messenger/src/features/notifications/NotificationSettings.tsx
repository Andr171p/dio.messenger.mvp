import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button, Icon } from "@dio/messenger-ui";
import { HttpError } from "@dio/messenger-core";
import { useRuntime } from "../../app/providers/RuntimeProvider.js";
import { useUiStore } from "../../stores/uiStore.js";
import { ChatDialog } from "../../widgets/ChatDialog.js";
import {
  base,
  disable,
  enable,
  enabled,
  preparePushWorker,
  savePreferences,
  supported,
  type Preferences,
  type Configuration,
} from "./browser.js";
import styles from "./NotificationSettings.module.css";

const choices = [
  ["enabled", "Уведомления на всех устройствах"],
  ["directMessages", "Личные сообщения"],
  ["groupMessages", "Сообщения в группах"],
  ["mentions", "Упоминания"],
  ["replies", "Ответы на мои сообщения"],
  ["invitations", "Приглашения в группы"],
  ["showPreview", "Показывать текст на экране блокировки"],
] as const;

export function NotificationSettings() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        aria-label="Уведомления"
        onClick={() => setOpen(true)}
      >
        <Icon name="bell" size={18} />
      </Button>
      {open && <SettingsDialog close={() => setOpen(false)} />}
    </>
  );
}

function SettingsDialog({ close }: { close: () => void }) {
  const { http, accountKey } = useRuntime();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const conversation = useUiStore((s) => s.selectedConversationId);
  const [active, setActive] = useState(() => !!accountKey && enabled(accountKey));
  const { data, isError } = useQuery({
    queryKey: ["notification-settings", accountKey],
    enabled: !!http,
    staleTime: 0,
    retry: false,
    queryFn: () =>
      Promise.all([
        http!.get<Configuration>(base + "/config"),
        http!.get<Preferences>(base + "/preferences"),
      ]),
  });
  const denied = supported() && Notification.permission === "denied";
  const worker = useQuery({
    queryKey: ["notification-worker"],
    queryFn: preparePushWorker,
    enabled: supported() && !denied && !!data?.[0].publicKey,
    retry: false,
    staleTime: Infinity,
  });
  async function toggleDevice() {
    if (!http || !accountKey || !data) return;
    setBusy(true);
    setError("");
    try {
      if (active) await disable(http, accountKey);
      else {
        const registration = worker.data ?? (await worker.refetch()).data;
        if (!registration) {
          setError(
            "Сервис уведомлений не запустился. Нажмите кнопку, чтобы повторить.",
          );
          return;
        }
        if (!worker.data && navigator.userActivation?.isActive === false) {
          setError("Сервис готов. Нажмите «Включить уведомления» ещё раз.");
          return;
        }
        await enable(http, accountKey, data[0].publicKey, registration);
        const overrides = { ...data[1].conversations };
        const prefix = accountKey + ":";
        for (const [key, muted] of Object.entries(useUiStore.getState().mutedChats)) {
          if (muted && key.startsWith(prefix))
            overrides[key.slice(prefix.length)] ??= "muted";
        }
        if (
          Object.keys(overrides).length >
          Object.keys(data[1].conversations ?? {}).length
        )
          await savePreferences(http, { conversations: overrides });
      }
    } catch (failure) {
      if (failure instanceof DOMException && failure.name === "NotAllowedError")
        setError("Браузер не разрешил уведомления. Проверьте разрешения сайта.");
      else if (
        (failure instanceof DOMException && failure.name === "InvalidStateError") ||
        (failure instanceof HttpError && failure.status === 409)
      )
        setError("Прежняя подписка сброшена. Нажмите «Включить уведомления» ещё раз.");
      else if (failure instanceof DOMException)
        setError("Браузер не смог создать подписку. Повторите попытку.");
      else setError("Не удалось сохранить подписку в Messenger. Повторите попытку.");
    } finally {
      setActive(enabled(accountKey));
      setBusy(false);
    }
  }
  return (
    <ChatDialog title="Уведомления" onClose={close} busy={busy}>
      {isError ? (
        <p role="alert">Настройки недоступны. Проверьте подключение.</p>
      ) : !data ? (
        <p role="status">Загрузка…</p>
      ) : (
        <>
          <section className={styles.device}>
            <strong>В этом браузере</strong>
            {!supported() ? (
              <p>
                Web Push недоступен. Используйте HTTPS и поддерживаемый браузер. На
                iPhone добавьте Messenger на экран «Домой».
              </p>
            ) : denied ? (
              <p>
                Откройте настройки сайта в браузере и разрешите уведомления. Затем
                обновите страницу.
              </p>
            ) : !data[0].publicKey ? (
              <p>Администратор ещё не настроил Web Push.</p>
            ) : (
              <>
                <p>
                  {active
                    ? "Браузер подписан на уведомления."
                    : "Получайте сообщения, даже когда вкладка Messenger закрыта."}
                </p>
                <Button
                  variant={active ? "ghost" : "primary"}
                  disabled={busy}
                  onClick={() => void toggleDevice()}
                >
                  {busy
                    ? "Подождите…"
                    : active
                      ? "Отключить на устройстве"
                      : "Включить уведомления"}
                </Button>
              </>
            )}
          </section>
          {http && accountKey && (
            <PreferencesForm
              initial={data[1]}
              allowPreview={data[0].allowPreview}
              conversation={conversation}
              busy={busy}
              save={async (patch) => {
                setBusy(true);
                try {
                  const saved = await savePreferences(http, patch);
                  if (conversation) {
                    const key = accountKey + ":" + conversation;
                    const ui = useUiStore.getState();
                    if (
                      !!ui.mutedChats[key] !==
                      (saved.conversations?.[conversation] === "muted")
                    )
                      ui.toggleChatMute(key);
                  }
                  close();
                } catch {
                  setError("Не удалось сохранить настройки. Повторите попытку.");
                } finally {
                  setBusy(false);
                }
              }}
            />
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </ChatDialog>
  );
}

function PreferencesForm({
  initial,
  allowPreview,
  conversation,
  busy,
  save,
}: {
  initial: Preferences;
  allowPreview: boolean;
  conversation: string | null;
  busy: boolean;
  save: (patch: Partial<Preferences>) => Promise<void>;
}) {
  const [patch, setPatch] = useState<Partial<Preferences>>({});
  const prefs = { ...initial, ...patch };
  const hours = prefs.quietHours;
  const invalid =
    !!hours &&
    (!hours.start || !hours.end || hours.start.slice(0, 5) === hours.end.slice(0, 5));
  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault();
        void save(patch);
      }}
    >
      {choices.map(([key, label]) =>
        key === "showPreview" && !allowPreview ? null : (
          <label key={key}>
            {label}
            <input
              type="checkbox"
              checked={prefs[key]}
              onChange={(event) => setPatch({ ...patch, [key]: event.target.checked })}
            />
          </label>
        ),
      )}
      {conversation && (
        <label>
          Текущий чат
          <select
            value={prefs.conversations?.[conversation] ?? "all"}
            onChange={(event) =>
              setPatch({
                ...patch,
                conversations: {
                  ...prefs.conversations,
                  [conversation]: event.target.value as "all" | "mentions" | "muted",
                },
              })
            }
          >
            <option value="all">По общим правилам</option>
            <option value="mentions">Только упоминания</option>
            <option value="muted">Без уведомлений</option>
          </select>
        </label>
      )}
      <label>
        Тихие часы
        <input
          type="checkbox"
          checked={!!hours}
          onChange={(event) =>
            setPatch({
              ...patch,
              quietHours: event.target.checked
                ? {
                    start: "22:00",
                    end: "08:00",
                    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                  }
                : null,
            })
          }
        />
      </label>
      {hours && (
        <>
          <div className={styles.times}>
            {(["start", "end"] as const).map((key) => (
              <label key={key}>
                {key === "start" ? "С" : "До"}
                <input
                  type="time"
                  required
                  value={hours[key].slice(0, 5)}
                  onChange={(event) =>
                    setPatch({
                      ...patch,
                      quietHours: { ...hours, [key]: event.target.value },
                    })
                  }
                />
              </label>
            ))}
          </div>
          <small>
            {invalid ? "Укажите разное время начала и окончания" : hours.timezone}
          </small>
        </>
      )}
      <Button type="submit" disabled={busy || invalid}>
        Сохранить
      </Button>
    </form>
  );
}
