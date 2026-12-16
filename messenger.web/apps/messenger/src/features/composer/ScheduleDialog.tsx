import {
  blocksToPlainPreview,
  HttpError,
  refreshScheduled,
  type ScheduledMessage,
} from "@dio/messenger-core";
import { Button, IconButton } from "@dio/messenger-ui";
import { useLiveQuery } from "dexie-react-hooks";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRuntime } from "../../app/providers/RuntimeProvider.js";
import styles from "./ScheduleDialog.module.css";

export type ScheduleRequest = { sendAt: string; clientMessageId: string };
type ScheduleHandler = (request: ScheduleRequest) => Promise<boolean>;

function localInput(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
}

function afterHour() {
  return localInput(new Date(Date.now() + 3600000));
}

function tomorrow() {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return localInput(date);
}

function failure(row: ScheduledMessage) {
  if (row.errorCode === "author_inactive")
    return "Учётная запись отправителя недоступна.";
  if (row.errorCode === "delivery_unavailable")
    return "Сервис недоступен. Сообщение не отправлено.";
  if (
    row.errorCode === "conversation_not_found" ||
    row.errorCode === "permission_denied"
  )
    return "Нет доступа к беседе или отправка запрещена.";
  return "Не удалось отправить. Проверьте вложения и доступ к сообщению.";
}

function ScheduleDialog({
  onClose,
  onSchedule,
  notice,
  conversationId,
}: {
  onClose: () => void;
  onSchedule?: ScheduleHandler;
  notice?: string;
  conversationId?: string;
}) {
  const { http, db } = useRuntime();
  const ref = useRef<HTMLDialogElement>(null);
  const [editing, setEditing] = useState<ScheduledMessage>();
  const [when, setWhen] = useState(afterHour);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [clientMessageId] = useState(() => crypto.randomUUID());
  const creating = !!onSchedule;
  const rows = useLiveQuery(async () => {
    if (!db || creating) return [];
    if (!conversationId) return db.scheduled.toCollection().sortBy("sendAt");
    return db.scheduled.where("conversationId").equals(conversationId).sortBy("sendAt");
  }, [conversationId, db, creating]);
  const titles = useLiveQuery(async () => {
    if (!db || conversationId || creating) return new Map<string, string>();
    const chats = await db.conversations.toArray();
    return new Map(chats.map((chat) => [chat.id, chat.title]));
  }, [db, conversationId, creating]);

  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    if (db && http && !creating)
      void refreshScheduled(db, http).catch(() =>
        setError("Не удалось обновить список. Показаны сохранённые данные."),
      );
    return () => dialog.close();
  }, [db, http, creating]);

  async function run(action: () => Promise<void>) {
    if (busy || !db || !http) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      if (reason instanceof HttpError && reason.status === 409) {
        setError("Сообщение уже изменилось. Проверьте обновлённый список.");
        setEditing(undefined);
      } else {
        setError(
          "Сервер не подтвердил действие. Проверьте подключение, время и вложения.",
        );
      }
    } finally {
      setBusy(false);
      void refreshScheduled(db, http).catch(() => undefined);
    }
  }

  function save() {
    const date = new Date(when);
    if (
      !Number.isFinite(date.getTime()) ||
      date.getTime() <= Date.now() ||
      localInput(date) !== when
    ) {
      setError("Выберите существующее время в будущем.");
      return;
    }
    void run(async () => {
      const sendAt = date.toISOString();
      if (onSchedule) {
        if (!(await onSchedule({ sendAt, clientMessageId })))
          throw new Error("not scheduled");
        onClose();
      } else if (editing && http) {
        const blocks = editing.payload.blocks.map((block) =>
          block.type === "text" ? { ...block, text: block.text.trim() } : block,
        );
        const mentions = blocks.some(
          (block) => block.type === "text" && block.text.includes("@"),
        )
          ? editing.payload.mentions
          : [];
        await http.request("/v1/scheduled-messages/" + editing.id, {
          method: "PATCH",
          json: {
            revision: editing.revision,
            sendAt,
            message: { ...editing.payload, blocks, mentions },
          },
        });
        setEditing(undefined);
      }
    });
  }

  function change(row: ScheduledMessage, sendNow: boolean) {
    void run(async () => {
      const result = await http!.request<ScheduledMessage>(
        "/v1/scheduled-messages/" +
          row.id +
          (sendNow ? "/send-now" : "") +
          "?revision=" +
          row.revision,
        { method: sendNow ? "POST" : "DELETE" },
      );
      if (result.status === "failed") setError(failure(result));
    });
  }

  const emptyText = editing?.payload.blocks.some(
    (block) => block.type === "text" && !block.text.trim(),
  );
  return createPortal(
    <dialog
      ref={ref}
      aria-label="Отложенные сообщения"
      className={styles.dialog}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className={styles.heading}>
        <strong>
          {onSchedule
            ? "Отправить позже"
            : editing
              ? "Изменить сообщение"
              : "Отложенные сообщения"}
        </strong>
        <IconButton
          label="Закрыть"
          icon="close"
          onClick={onClose}
          disabled={busy}
          size="sm"
        />
      </div>
      {error && <p role="alert">{error}</p>}
      {onSchedule || editing ? (
        <>
          {editing?.payload.blocks.map((block, index) =>
            block.type === "text" ? (
              <textarea
                key={index}
                aria-label="Текст сообщения"
                maxLength={10000}
                value={block.text}
                disabled={busy}
                onChange={(e) => {
                  const blocks = [...editing.payload.blocks];
                  blocks[index] = { ...block, text: e.target.value };
                  setEditing({ ...editing, payload: { ...editing.payload, blocks } });
                }}
              />
            ) : null,
          )}
          <label>
            Дата и время · {Intl.DateTimeFormat().resolvedOptions().timeZone}
            <input
              type="datetime-local"
              value={when}
              min={localInput(new Date())}
              disabled={busy}
              onChange={(e) => setWhen(e.target.value)}
            />
          </label>
          <div className={styles.actions}>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => setWhen(afterHour())}
            >
              Через час
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => setWhen(tomorrow())}>
              Завтра в 09:00
            </Button>
          </div>
          {notice && <p role="status">{notice}</p>}
          <Button disabled={busy || emptyText || !!notice} onClick={save}>
            {busy ? "Сохранение…" : editing ? "Сохранить" : "Запланировать"}
          </Button>
        </>
      ) : (
        <>
          {rows?.length === 0 && (
            <p>Здесь появятся сообщения, которые вы запланируете для отправки.</p>
          )}
          {rows?.map((row) => (
            <article key={row.id}>
              {!conversationId && (
                <strong>
                  {titles?.get(row.conversationId) || "Беседа недоступна"} ·{" "}
                </strong>
              )}
              <time dateTime={row.sendAt}>
                {new Date(row.sendAt).toLocaleString("ru-RU", {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
              </time>
              <p>{blocksToPlainPreview(row.payload.blocks)}</p>
              {row.status === "failed" ? (
                <span role="alert">{failure(row)}</span>
              ) : (
                <div className={styles.actions}>
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => {
                      setError("");
                      setEditing(row);
                      setWhen(localInput(new Date(row.sendAt)));
                    }}
                  >
                    Изменить
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => change(row, true)}
                  >
                    Отправить сейчас
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => change(row, false)}
                  >
                    Отменить
                  </Button>
                </div>
              )}
            </article>
          ))}
        </>
      )}
    </dialog>,
    document.body,
  );
}

export function ScheduleButton({
  onSchedule,
  disabled,
  notice,
}: {
  onSchedule: ScheduleHandler;
  disabled?: boolean;
  notice?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconButton
        label="Отправить позже"
        icon="clock"
        size="sm"
        disabled={disabled}
        onClick={() => setOpen(true)}
      />
      {open && (
        <ScheduleDialog
          onSchedule={onSchedule}
          notice={notice}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

export function ScheduledListButton({ conversationId }: { conversationId?: string }) {
  const [open, setOpen] = useState(false);
  const { db } = useRuntime();
  const count = useLiveQuery(
    () =>
      conversationId
        ? (db?.scheduled.where("conversationId").equals(conversationId).count() ?? 0)
        : (db?.scheduled.count() ?? 0),
    [db, conversationId],
  );
  return (
    <div className={styles.count}>
      <IconButton
        label={"Отложенные сообщения · " + (count ?? 0)}
        icon="clock"
        size="sm"
        onClick={() => setOpen(true)}
      />
      {!!count && <span>{count}</span>}
      {open && (
        <ScheduleDialog
          conversationId={conversationId}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}
