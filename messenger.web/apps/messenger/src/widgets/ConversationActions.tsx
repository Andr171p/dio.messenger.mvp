import type { Conversation } from "@dio/messenger-core";
import { Avatar, Button, Icon } from "@dio/messenger-ui";
import { useState } from "react";
import { useAuth } from "../app/providers/AuthProvider.js";
import {
  chatTitle,
  photoUrl,
  useProfiles,
  userLabel,
} from "../features/conversation/profiles.js";
import {
  useConversationActions,
  type ConversationAction,
} from "../features/conversation/useConversationActions.js";
import { useConversationMembers } from "../features/read/useConversationMembers.js";
import { ChatDialog } from "./ChatDialog.js";
import styles from "./ConversationActions.module.css";
import dialog from "./NewChatModal.module.css";

export type { ConversationAction };

const directActions = {
  delete: {
    title: "Удалить чат у себя?",
    hint: "У собеседника переписка сохранится. Новые сообщения вернут чат в список без прежней истории.",
    button: "Удалить",
  },
  block: {
    title: "Заблокировать собеседника?",
    hint: "Переписка удалится у вас. Вы не сможете обмениваться личными сообщениями до разблокировки в разделе «Мой профиль».",
    button: "Заблокировать",
  },
  unblock: {
    title: "Разблокировать собеседника?",
    hint: "Вы снова сможете получать личные сообщения от этого пользователя. Удалённая история не восстановится.",
    button: "Разблокировать",
  },
};

export function ConversationActionButtons({
  chat,
  onAction,
  menu = false,
}: {
  chat: Conversation;
  onAction: (action: ConversationAction) => void;
  menu?: boolean;
}) {
  const role = menu ? "menuitem" : undefined;
  if (chat.kind === "group") {
    return (
      <button
        type="button"
        role={role}
        className={styles.danger}
        onClick={() => onAction("leave")}
      >
        <Icon name="logout" size={18} tone="inherit" /> Выйти из группы
      </button>
    );
  }
  return (
    <>
      <button
        type="button"
        role={role}
        onClick={() => onAction(chat.blockedByMe ? "unblock" : "block")}
      >
        <Icon name={chat.blockedByMe ? "check" : "block"} size={18} />
        {chat.blockedByMe ? "Разблокировать" : "Заблокировать"}
      </button>
      <button
        type="button"
        role={role}
        className={styles.danger}
        onClick={() => onAction("delete")}
      >
        <Icon name="trash" size={18} tone="inherit" /> Удалить чат у себя
      </button>
    </>
  );
}

export function ConversationActionDialog({
  chat,
  action,
  onClose,
  onSuccess,
}: {
  chat: Conversation;
  action: ConversationAction;
  onClose: () => void;
  onSuccess?: () => void;
}) {
  const { execute } = useConversationActions(chat);
  const { session } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [block, setBlock] = useState(false);
  const [successorId, setSuccessorId] = useState("");
  const leaving = action === "leave";
  const members = useConversationMembers(leaving ? chat.id : null);
  const self = members.data?.find((member) => member.principalId === session?.userId);
  const last = members.data?.length === 1;
  const transfer = self?.role === "owner" && !last;
  const eligible = transfer
    ? (members.data ?? []).filter(
        (member) => member.role === "admin" || member.role === "member",
      )
    : [];
  const profiles = useProfiles(eligible.map((member) => member.principalId));
  const successor = eligible.find((member) => member.principalId === successorId);
  const ready =
    !leaving ||
    (!!self && !members.isError && !members.isFetching && (!transfer || !!successor));

  const copy = !leaving
    ? directActions[action]
    : last
      ? {
          title: "Закрыть группу?",
          hint: "Вы последний участник. После вашего выхода вернуться в группу будет нельзя.",
          button: "Закрыть группу",
        }
      : transfer
        ? {
            title: "Передать группу и выйти?",
            hint: "Выберите, кто станет владельцем после вашего выхода. Управление группой перейдёт к этому участнику.",
            button: "Передать и выйти",
          }
        : {
            title: "Выйти из группы?",
            hint: "Группа исчезнет из вашего списка чатов. Остальные участники смогут продолжить общение.",
            button: "Выйти",
          };

  async function confirm() {
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try {
      await execute(action, successor?.principalId, leaving && !last && block);
      onSuccess?.();
      onClose();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Не удалось выполнить действие. Попробуйте ещё раз.",
      );
      if (leaving) void members.refetch();
      setBusy(false);
    }
  }

  return (
    <ChatDialog title={copy.title} variant="sheet" busy={busy} onClose={onClose}>
      <div className={styles.identity}>
        <Avatar name={chatTitle(chat)} src={photoUrl(chat.avatarUrl)} size="md" />
        <strong>{chatTitle(chat)}</strong>
      </div>
      {leaving && members.isPending ? (
        <p role="status">Проверяем состав группы…</p>
      ) : leaving && (members.isError || !self) ? (
        <>
          <p role="alert">Не удалось проверить ваше участие в группе.</p>
          <Button
            variant="secondary"
            disabled={members.isFetching}
            onClick={() => void members.refetch()}
          >
            Повторить
          </Button>
        </>
      ) : (
        <>
          <p>{copy.hint}</p>
          {transfer &&
            (eligible.length ? (
              <label className={`${dialog.manageField} ${styles.successor}`}>
                Новый владелец
                <select
                  value={successor?.principalId ?? ""}
                  disabled={busy}
                  onChange={(event) => {
                    setSuccessorId(event.target.value);
                    setError("");
                  }}
                >
                  <option value="">Выберите участника</option>
                  {eligible.map(({ principalId, role }) => {
                    const profile = profiles.get(principalId);
                    return (
                      <option key={principalId} value={principalId}>
                        {profile
                          ? userLabel(profile)
                          : "Участник " + principalId.slice(0, 8)}
                        {profile?.email && profile.email !== userLabel(profile)
                          ? " · " + profile.email
                          : ""}
                        {role === "admin" ? " · Администратор" : ""}
                      </option>
                    );
                  })}
                </select>
              </label>
            ) : (
              <p role="alert">
                Передать группу гостю нельзя. Сначала добавьте участника или удалите
                гостей.
              </p>
            ))}
          {leaving && !last && (
            <label className={styles.block}>
              <input
                type="checkbox"
                checked={block}
                disabled={busy}
                onChange={(event) => setBlock(event.target.checked)}
              />
              <span>
                Заблокировать группу
                <small>
                  Вас не смогут добавить снова до разблокировки в разделе «Мой профиль».
                </small>
              </span>
            </label>
          )}
          {action !== "unblock" && (
            <p className={styles.notice}>
              Ваши отложенные сообщения в этом чате будут отменены.
            </p>
          )}
        </>
      )}
      {error && (
        <p className={dialog.error} role="alert">
          {error}
        </p>
      )}
      <div className={dialog.footer}>
        <Button variant="ghost" disabled={busy} onClick={onClose}>
          Отмена
        </Button>
        <Button
          variant={action === "unblock" ? "primary" : "danger"}
          disabled={!ready || busy}
          loading={busy}
          onClick={() => void confirm()}
        >
          {busy ? "Подождите…" : copy.button}
        </Button>
      </div>
    </ChatDialog>
  );
}
