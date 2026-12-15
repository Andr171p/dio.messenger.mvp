import { Avatar, Button, Icon } from "@dio/messenger-ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useRuntime } from "../app/providers/RuntimeProvider.js";
import { photoUrl, useProfiles, userLabel } from "../features/conversation/profiles.js";
import styles from "./BlockedConversations.module.css";

export function BlockedConversations() {
  const { sync, accountKey } = useRuntime();
  const [expanded, setExpanded] = useState(false);
  const queries = useQueryClient();
  const queryKey = ["blocked-conversations", accountKey];
  const list = useQuery({
    queryKey,
    queryFn: () => sync!.fetchBlockedConversations(),
    enabled: expanded && !!sync,
    staleTime: 0,
    retry: false,
  });
  const profiles = useProfiles(
    expanded ? (list.data ?? []).map((row) => row.peerId ?? undefined) : [],
  );
  const unblock = useMutation({
    mutationFn: (id: string) => sync!.unblockConversation(id),
    onSettled: () => queries.invalidateQueries({ queryKey }),
  });

  return (
    <section className={styles.section}>
      <button
        type="button"
        className={styles.toggle}
        disabled={!sync}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Icon name="block" size={18} />
        Заблокированные чаты
        <Icon name="next" size={16} />
      </button>
      {expanded && (
        <>
          {list.isPending ? (
            <p role="status">Загружаем список…</p>
          ) : list.isError ? (
            <Button variant="ghost" onClick={() => void list.refetch()}>
              Загрузить повторно
            </Button>
          ) : !list.data.length ? (
            <p role="status">Заблокированных чатов нет.</p>
          ) : (
            <>
              <p>
                После разблокировки вам снова смогут писать или добавить вас в группу.
                Прежняя история не восстановится.
              </p>
              <ul>
                {list.data.map((chat) => {
                  const peer = chat.peerId ? profiles.get(chat.peerId) : undefined;
                  const label = peer
                    ? userLabel(peer)
                    : chat.title ||
                      (chat.type === "group"
                        ? "Группа"
                        : "Пользователь " + chat.peerId?.slice(0, 8));
                  return (
                    <li key={chat.conversationId}>
                      <Avatar name={label} src={photoUrl(peer?.avatarUrl)} size="sm" />
                      <span>
                        {label}
                        <small>
                          {chat.type === "direct" ? "Личный чат" : "Группа"}
                        </small>
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={unblock.isPending || !sync}
                        loading={
                          unblock.isPending && unblock.variables === chat.conversationId
                        }
                        aria-label={"Разблокировать " + label}
                        onClick={() => unblock.mutate(chat.conversationId)}
                      >
                        Разблокировать
                      </Button>
                    </li>
                  );
                })}
              </ul>
              {unblock.isError && (
                <p role="alert">Не удалось снять блокировку. Повторите попытку.</p>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
