import type { HttpClient } from "@dio/messenger-core";
import { DIODESK_PROVIDER } from "@dio/messenger-core";
import { Avatar, Spinner } from "@dio/messenger-ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { mentionHandle, photoUrl, useProfileResults, userLabel } from "../conversation/profiles.js";
import { useConversationMembers } from "../read/useConversationMembers.js";
import styles from "./MentionTicketPicker.module.css";

export type MentionTicketPickerMode = "mention" | "ticket";

interface PickerRow {
  id: string;
  label: string;
  sub?: string;
  token: string;
  avatarUrl?: string | null;
}

interface ResourcePreview {
  number?: string;
  title?: string;
  ref?: { resourceId?: string };
}

interface MentionTicketPickerProps {
  mode: MentionTicketPickerMode;
  conversationId: string;
  http: HttpClient | null;
  query: string;
  showSearch?: boolean;
  autoFocusSearch?: boolean;
  onPick: (token: string, id: string) => void;
  onClose: () => void;
}

function extractMentionQuery(text: string): string {
  const match = /@([\p{L}\p{N}_.-]*)$/u.exec(text);
  return match ? match[1]! : "";
}

function extractTicketQuery(text: string): string {
  const match = /#([\p{L}\p{N}_-]*)$/u.exec(text);
  return match ? match[1]! : "";
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function MentionTicketPicker({
  mode,
  conversationId,
  http,
  query,
  showSearch = false,
  autoFocusSearch = false,
  onPick,
  onClose,
}: MentionTicketPickerProps) {
  const listRef = useRef<HTMLUListElement>(null);
  const [activeId, setActiveId] = useState<string>();
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (showSearch && autoFocusSearch) {
      searchRef.current?.focus({ preventScroll: true });
    }
  }, [showSearch, autoFocusSearch]);

  const mentionQ = showSearch ? search.trim() : extractMentionQuery(query);
  const ticketQ = showSearch ? search.trim() : extractTicketQuery(query);
  const [ticketTerm, setTicketTerm] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setTicketTerm(ticketQ), 250);
    return () => clearTimeout(timer);
  }, [ticketQ]);

  const ticketSearch = useQuery({
    queryKey: ["picker-tickets", conversationId, ticketTerm],
    enabled:
      mode === "ticket" &&
      !!http &&
      (ticketTerm.length === 0 || ticketTerm.length >= 3) &&
      !UUID_RE.test(ticketTerm),
    queryFn: () => {
      const params = new URLSearchParams({ conversationId, q: ticketTerm });
      return http!.get<ResourcePreview[]>(`/v1/resources/tickets/search?${params}`);
    },
    retry: false,
  });

  // Threads share membership with their conversation. Filter this complete list
  // locally instead of intersecting it with one page of the invitation catalog.
  const members = useConversationMembers(mode === "mention" ? conversationId : null);
  const memberIds = members.data?.map((member) => member.principalId) ?? [];
  const { profiles, loading: loadingProfiles, incomplete } = useProfileResults(memberIds);

  const ticketPreview = useQuery({
    queryKey: ["picker-ticket-preview", conversationId, ticketQ],
    enabled:
      mode === "ticket" && !!http && ticketQ.length >= 2 && UUID_RE.test(ticketQ),
    queryFn: async () => {
      const params = new URLSearchParams({
        provider: DIODESK_PROVIDER,
        resourceType: "ticket",
        resourceId: ticketQ,
        conversationId,
      });
      try {
        return await http!.get<ResourcePreview>(`/v1/resources/preview?${params}`);
      } catch {
        return null;
      }
    },
    retry: false,
  });

  const contextLink = useQuery({
    queryKey: ["picker-context-link", conversationId],
    enabled: mode === "ticket" && !!http,
    queryFn: async () => {
      try {
        return await http!.get<{ resourceId?: string; number?: string }>(
          `/v1/conversations/${conversationId}/context-link`,
        );
      } catch {
        return null;
      }
    },
    retry: false,
  });

  const ticketItems = useMemo(() => {
    if (mode !== "ticket") return [] as { id: string; label: string; sub?: string }[];

    const items: { id: string; label: string; sub?: string }[] = [];
    const needle = ticketQ.toLowerCase();
    if (ticketQ === ticketTerm) {
      for (const ticket of ticketSearch.data ?? []) {
        if (
          ticket.number &&
          ticket.ref?.resourceId &&
          UUID_RE.test(ticket.ref.resourceId)
        ) {
          items.push({
            id: ticket.ref.resourceId,
            label: `#${ticket.number}`,
            sub: ticket.title,
          });
        }
      }
    }

    if (
      ticketPreview.data?.number &&
      UUID_RE.test(ticketPreview.data.ref?.resourceId ?? ticketQ)
    ) {
      const id = ticketPreview.data.ref?.resourceId ?? ticketQ;
      const num = ticketPreview.data.number ?? `#${ticketQ}`;
      items.push({
        id,
        label: num.startsWith("#") ? num : `#${num}`,
        sub: ticketPreview.data.title,
      });
    }

    const link = contextLink.data;
    if (link?.resourceId && UUID_RE.test(link.resourceId)) {
      const label = link.number ?? link.resourceId ?? "";
      if (
        (!needle || label.toLowerCase().includes(needle)) &&
        !items.some((row) => row.id === link.resourceId)
      ) {
        items.push({
          id: link.resourceId,
          label: label.startsWith("#") ? label : `#${label}`,
          sub: "Контекст беседы",
        });
      }
    }

    return items;
  }, [
    mode,
    ticketQ,
    ticketTerm,
    ticketSearch.data,
    ticketPreview.data,
    contextLink.data,
  ]);

  const needle = mentionQ.replace(/^@/, "").toLowerCase();
  const mentionItems = memberIds.flatMap((id) => {
    const user = profiles.get(id);
    if (!user) return [];
    const label = userLabel(user);
    const token = "@" + mentionHandle(user);
    if (
      ![label, token, user.username, user.email].some((value) =>
        value?.toLowerCase().includes(needle),
      )
    )
      return [];
    return [{ id, label, sub: user.email ?? token, token, avatarUrl: user.avatarUrl }];
  });

  const rows: PickerRow[] =
    mode === "mention"
      ? mentionItems
      : ticketItems.map((t) => ({
          id: t.id,
          label: t.label,
          sub: t.sub,
          token: t.label.startsWith("#") ? t.label : `#${t.label}`,
        }));

  const activeIndex = Math.max(0, rows.findIndex((row) => row.id === activeId));
  useEffect(() => {
    setActiveId(undefined);
  }, [mode, mentionQ, ticketQ]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.isComposing ||
        (!(e.target instanceof HTMLTextAreaElement) && e.target !== searchRef.current)
      )
        return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (!rows.length) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveId(rows[Math.min(activeIndex + 1, rows.length - 1)]?.id);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveId(rows[Math.max(activeIndex - 1, 0)]?.id);
      } else if (e.key === "Enter" && (e.target === searchRef.current || !e.shiftKey)) {
        e.preventDefault();
        const row = rows[activeIndex];
        if (row) onPick(row.token, row.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [rows, activeIndex, onPick, onClose]);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const active = list.querySelector(`[data-active="true"]`);
    active?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const loading =
    (mode === "mention" && (loadingProfiles || members.isLoading)) ||
    (mode === "ticket" &&
      (ticketPreview.isFetching || contextLink.isFetching || ticketSearch.isFetching));

  return (
    <div className={styles.root}>
      {showSearch ? (
        <input
          ref={searchRef}
          className={styles.search}
          value={search}
          maxLength={100}
          aria-label={mode === "mention" ? "Поиск участника" : "Поиск заявки"}
          placeholder={
            mode === "mention" ? "Поиск участника" : "Номер или название заявки"
          }
          onChange={(event) => setSearch(event.target.value)}
        />
      ) : null}
      {loading ? (
        <>
          <p className={styles.hint}>
            {mode === "mention" ? "Поиск сотрудников…" : "Поиск заявок ITSM…"}
          </p>
          <Spinner size="sm" />
        </>
      ) : null}
      {!rows.length && !loading ? (
        <p className={styles.empty}>
          {mode === "mention"
            ? members.isError || members.isPaused || incomplete
              ? "Не удалось загрузить всех участников"
              : "Участники не найдены"
            : ticketSearch.isError
              ? "Поиск заявок недоступен"
              : ticketQ.length < 3
                ? "Введите название заявки или её UUID"
                : "Заявки не найдены"}
        </p>
      ) : (
        <ul
          className={styles.list}
          ref={listRef}
          role="listbox"
          aria-label={mode === "mention" ? "Упоминания" : "Заявки"}
        >
          {rows.map((row, index) => (
            <li key={row.id}>
              <button
                type="button"
                role="option"
                aria-selected={index === activeIndex}
                data-active={index === activeIndex ? "true" : undefined}
                className={[
                  styles.row,
                  mode === "mention" ? styles.mentionRow : "",
                  index === activeIndex ? styles.rowActive : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                onMouseEnter={() => setActiveId(row.id)}
                onClick={() => onPick(row.token, row.id)}
              >
                {mode === "mention" ? (
                  <span aria-hidden="true" className={styles.rowAvatar}>
                    <Avatar name={row.label} src={photoUrl(row.avatarUrl)} size="sm" />
                  </span>
                ) : null}
                <span className={styles.rowText}>
                  <span className={styles.label}>{row.label}</span>
                  {row.sub ? <span className={styles.sub}>{row.sub}</span> : null}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
