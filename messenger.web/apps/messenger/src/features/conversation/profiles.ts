import type { Conversation, HttpClient, MessengerDatabase } from "@dio/messenger-core";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useAuth } from "../../app/providers/AuthProvider.js";
import { useRuntime } from "../../app/providers/RuntimeProvider.js";
import { getRuntimeConfig } from "../../app/runtimeConfig.js";
import { useUiStore } from "../../stores/uiStore.js";

export interface Profile {
  id: string;
  email?: string;
  fullName?: string | null;
  username?: string | null;
  avatarUrl?: string | null;
  counterpartyId?: string | null;
  principalKind?: string;
}

export interface DeskUser {
  id: string;
  email: string;
  full_name?: string | null;
  username?: string | null;
  avatar_url?: string | null;
  counterparty_id?: string | null;
}

export function fromDesk(user: DeskUser): Profile {
  return {
    id: user.id,
    email: user.email,
    fullName: user.full_name,
    username: user.username,
    avatarUrl: user.avatar_url,
    counterpartyId: user.counterparty_id,
  };
}

export function photoUrl(url?: string | null) {
  if (!url) return undefined;
  if (url.startsWith("data:image/")) return url;
  try {
    const base = new URL(getRuntimeConfig().deskApi + "/", location.origin);
    const image = new URL(url, base);
    return ["https:", "http:"].includes(image.protocol) ? image.href : undefined;
  } catch {
    return undefined;
  }
}

export function userLabel(profile?: Profile) {
  return (
    profile?.fullName?.trim() ||
    profile?.username?.trim() ||
    profile?.email ||
    "Участник"
  );
}

export function chatTitle(chat?: Conversation | null) {
  if (chat?.title && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(chat.title))
    return chat.title;
  return chat?.kind === "direct" ? "Личный чат" : "Беседа";
}

export function mentionHandle(profile: Profile) {
  const handle = profile.username?.trim() || profile.email?.split("@")[0];
  return handle && /^[\p{L}\p{N}_.-]+$/u.test(handle) && !/[.-]$/.test(handle)
    ? handle
    : profile.id;
}

// A large group's participant list should not saturate Desk or the connection pool.
const waiting: Array<() => void> = [];
let slots = 6;

async function loadProfile(desk: HttpClient, path: string, signal: AbortSignal) {
  if (slots > 0) slots--;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    signal.throwIfAborted();
    return fromDesk(await desk.request<DeskUser>(path, { signal }));
  } finally {
    const next = waiting.shift();
    if (next) next();
    else slots++;
  }
}

export function useProfileResults(ids: (string | undefined)[], refreshOnOpen = false) {
  const { db, desk, accountKey } = useRuntime();
  const { session } = useAuth();
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))].sort();
  const results = useQueries({
    queries: unique.map((id) => ({
      queryKey: ["desk-profile", accountKey, id],
      enabled: !!desk,
      staleTime: refreshOnOpen ? 0 : 120_000,
      refetchOnWindowFocus: id === session?.userId ? ("always" as const) : true,
      retry: false,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const profile = await loadProfile(
          desk!,
          id === session?.userId
            ? "/api/v1/users/me"
            : `/api/v1/users/${encodeURIComponent(id)}`,
          signal,
        );
        if (db && accountKey && !signal.aborted && profile.id === id) {
          // Keep only what is needed to render names and mentions offline.
          void db.profiles.put({
            accountKey,
            id,
            fullName: userLabel(profile),
            username: profile.username?.trim() || undefined,
          }).catch(() => undefined);
        }
        return profile;
      },
    })),
  });
  const local = useQuery({
    queryKey: ["offline-profiles", accountKey, unique],
    enabled: !!db && !!accountKey && results.some((result) => !result.data),
    networkMode: "always",
    placeholderData: (prev) => prev,
    staleTime: 0,
    gcTime: 60_000,
    retry: false,
    queryFn: () => db!.profiles.bulkGet(unique.map((id) => [accountKey!, id])),
  });
  const profiles = new Map<string, Profile>();
  for (const row of local.data ?? []) {
    if (row && row.accountKey === accountKey) profiles.set(row.id, row);
  }
  for (const { data } of results) {
    if (data) profiles.set(data.id, data);
  }
  return {
    profiles,
    loading: local.isFetching || results.some((result) => result.isLoading),
    incomplete: profiles.size < unique.length,
  };
}

export function useProfiles(ids: (string | undefined)[], refreshOnOpen = false) {
  return useProfileResults(ids, refreshOnOpen).profiles;
}

export interface ChatDto {
  id: string;
  type: "group" | "direct";
  title?: string | null;
  description?: string;
  avatarUrl?: string;
  peerId?: string;
  hasExternalMembers?: boolean;
  historyFromSeq?: number;
  blockedByMe?: boolean;
  blockedByPeer?: boolean;
}

export async function openChat(
  db: MessengerDatabase,
  accountKey: string,
  chat: ChatDto,
  peer?: Profile,
) {
  await db.transaction("rw", db.conversations, async () => {
    const existing = await db.conversations.get(chat.id);
    await db.conversations.put({
      unreadCount: 0,
      isPinned: false,
      updatedAt: Date.now(),
      ...existing,
      accountKey,
      id: chat.id,
      kind: chat.type,
      peerId: peer?.id ?? chat.peerId,
      title: chat.title || (peer ? userLabel(peer) : chatTitle(existing)),
      description: chat.description,
      avatarUrl: chat.avatarUrl ?? peer?.avatarUrl ?? undefined,
      isGuest: !!chat.hasExternalMembers,
      hasExternalMembers: chat.hasExternalMembers,
      historyFromSeq: existing ? existing.historyFromSeq : chat.historyFromSeq,
      blockedByMe: chat.blockedByMe ?? existing?.blockedByMe,
      blockedByPeer: chat.blockedByPeer ?? existing?.blockedByPeer,
    });
  });
  useUiStore.getState().setSelectedConversation(chat.id);
}

export async function openDirect(
  http: HttpClient,
  db: MessengerDatabase,
  account: string,
  peer: Profile,
) {
  const chat = await http.post<ChatDto>("/v1/conversations/direct", {
    peerId: peer.id,
  });
  await openChat(db, account, chat, peer);
}
