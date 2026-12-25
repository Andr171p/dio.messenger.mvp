import { Avatar, Button, Input } from "@dio/messenger-ui";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRuntime } from "../app/providers/RuntimeProvider.js";
import {
  photoUrl,
  userLabel,
  type Profile,
} from "../features/conversation/profiles.js";
import { ChatDialog } from "./ChatDialog.js";
import styles from "./NewChatModal.module.css";

interface DirectoryProfile extends Profile {
  roles?: string[];
}

export function ChatMemberPicker({
  conversationId,
  members,
  onClose,
  onAdded,
}: {
  conversationId: string;
  members: string[];
  onClose: () => void;
  onAdded: () => void;
}) {
  const { http, accountKey } = useRuntime();
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const listRef = useRef<HTMLUListElement>(null);
  const trimmedQuery = query.trim();

  useEffect(() => {
    if (!trimmedQuery) {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmedQuery), 200);
    return () => window.clearTimeout(timer);
  }, [trimmedQuery]);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query]);

  const users = useInfiniteQuery({
    queryKey: ["directory", accountKey, debouncedQuery],
    enabled: !!http,
    initialPageParam: 1,
    placeholderData: keepPreviousData,
    queryFn: ({ pageParam }) =>
      http!.get<DirectoryProfile[]>(
        `/v1/directory/users?size=30&page=${pageParam}&q=${encodeURIComponent(debouncedQuery)}`,
      ),
    getNextPageParam: (last, pages) =>
      last.length === 30 ? pages.length + 1 : undefined,
  });

  const available = useMemo(() => {
    const memberSet = new Set(members);
    const seen = new Set<string>();
    const needle = trimmedQuery.toLowerCase();
    const list: DirectoryProfile[] = [];
    for (const user of users.data?.pages.flat() ?? []) {
      if (memberSet.has(user.id) || seen.has(user.id)) continue;
      if (needle) {
        const haystacks = [userLabel(user), user.username, user.email];
        if (!haystacks.some((value) => value?.toLowerCase().includes(needle))) {
          continue;
        }
      }
      seen.add(user.id);
      list.push(user);
    }
    return list;
  }, [users.data, members, trimmedQuery]);

  const searching =
    users.isFetching &&
    !users.isFetchingNextPage &&
    (users.isPlaceholderData || debouncedQuery !== trimmedQuery);

  return (
    <ChatDialog title="Добавить участника" onClose={onClose} busy={busy}>
      <Input
        label="Имя, логин или почта"
        value={query}
        maxLength={255}
        autoFocus
        onChange={(e) => setQuery(e.target.value)}
      />
      {users.isPending && !available.length ? (
        <p role="status">Загружаем контакты…</p>
      ) : users.isError ? (
        <p role="status">Каталог недоступен.</p>
      ) : searching ? (
        <p role="status">Ищем пользователей…</p>
      ) : (
        available.length === 0 && (
          <p role="status">
            {trimmedQuery ? "Подходящих пользователей нет." : "Доступных контактов пока нет."}
          </p>
        )
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      <ul
        ref={listRef}
        className={styles.users}
        onScroll={(event) => {
          const el = event.currentTarget;
          if (
            el.scrollHeight - el.clientHeight - el.scrollTop < 60 &&
            users.hasNextPage &&
            !users.isFetchingNextPage
          ) {
            void users.fetchNextPage();
          }
        }}
      >
        {available.map((user) => (
          <li key={user.id}>
            <button
              type="button"
              className={styles.userRow}
              disabled={busy}
              onClick={async () => {
                if (!http || busy) return;
                setBusy(true);
                setError("");
                try {
                  const roles = user.roles ?? [];
                  const guest =
                    user.principalKind === "customer" ||
                    (roles.length > 0 &&
                      roles.every(
                        (role) => role === "customer" || role === "customer_admin",
                      ));
                  await http.post(`/v1/conversations/${conversationId}/members`, {
                    principalId: user.id,
                    role: guest ? "guest" : "member",
                  });
                  onAdded();
                  onClose();
                } catch {
                  setError(
                    "Не удалось добавить участника. Проверьте настройки группы и подключение.",
                  );
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Avatar
                name={userLabel(user)}
                src={photoUrl(user.avatarUrl)}
                size="sm"
              />
              <span className={styles.userCopy}>
                <strong>{userLabel(user)}</strong>
                <small>{user.username ? "@" + user.username : user.email}</small>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {users.hasNextPage && (
        <Button
          variant="ghost"
          disabled={users.isFetchingNextPage}
          onClick={() => void users.fetchNextPage()}
        >
          Ещё контакты
        </Button>
      )}
    </ChatDialog>
  );
}
