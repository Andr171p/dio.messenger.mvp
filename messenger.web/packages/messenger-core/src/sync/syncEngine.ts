import type {
  AccountKey,
  BlockedConversation,
  ConversationEvent,
  PresenceState,
  SyncManifest,
  SyncStatus,
  TypingState,
  ConversationActivity,
} from "../models/types.js";
import type { MessengerDatabase } from "../storage/database.js";
import { OutboxProcessor } from "../outbox/outboxProcessor.js";
import { recomputeConversationPreview } from "../commands/conversationPreview.js";
import { enqueueDelete, tombstone } from "../commands/deleteMessage.js";
import { markConversationRead } from "../commands/readCursor.js";
import { refreshScheduled } from "../commands/scheduled.js";
import { HttpClient, HttpError } from "../transport/httpClient.js";
import { WebSocketClient } from "../transport/websocketClient.js";
import { applyEvent } from "./applyEvent.js";
import { SnapshotRequiredError, SyncGapError } from "./errors.js";
import { wipeConversation } from "./wipeConversation.js";
import { projectMessage, type ServerMessage } from "./projectMessage.js";

export interface SyncEngineOptions {
  onFailure?: (kind: "sync_failed" | "outbox_retry" | "outbox_rejected") => void;
  onTiming?: (kind: "send_ack" | "sync_recovery", durationMs: number) => void;
  db: MessengerDatabase;
  accountKey: AccountKey;
  userId?: string;
  onAccessRevoked?: (conversationId: string) => void;
  onMembershipChanged?: (conversationId: string) => void;
  onIncomingMessage?: (conversationId: string, messageId: string) => void;
  http: HttpClient;
  wsBaseUrl: string;
}

export interface SyncEngine {
  start(): Promise<void>;
  stop(): Promise<void>;
  requestFlush(): void;
  synchronize(): Promise<void>;
  hideConversation(conversationId: string, block?: boolean): Promise<void>;
  leaveConversation(
    conversationId: string,
    successorId?: string,
    block?: boolean,
  ): Promise<void>;
  unblockConversation(conversationId: string): Promise<void>;
  fetchBlockedConversations(): Promise<BlockedConversation[]>;
  pauseSending(): void;
  watchConversation(conversationId: string): () => void;
  loadHistory(
    conversationId: string,
    options?: {
      threadId?: string;
      mainOnly?: boolean;
      beforeSeq?: number;
      aroundMessageId?: string;
      refreshReactions?: boolean;
    },
  ): Promise<ServerMessage[]>;
  sendTyping(
    conversationId: string,
    started: boolean,
    activity?: ConversationActivity,
  ): void;
  getStatus(): SyncStatus;
  subscribe(listener: (status: SyncStatus) => void): () => void;
  getPresence(userId: string): PresenceState | undefined;
  getTyping(conversationId: string): TypingState | undefined;
  getRecordingAudio(conversationId: string): TypingState | undefined;
  subscribePresence(listener: () => void): () => void;
}

interface ApiConversation {
  peerId?: string;
  blockedByMe?: boolean;
  blockedByPeer?: boolean;
  historyFromSeq?: number;
  description?: string | null;
  avatarUrl?: string | null;
  id: string;
  title?: string | null;
  type?: string;
  hasExternalMembers?: boolean;
  lastEventSeq?: number;
  memberCount?: number;
}

interface SnapshotResponse {
  conversation: {
    id: string;
    type?: string;
    title?: string | null;
    lastEventSeq: number;
  };
  membership: {
    historyFromSeq?: number;
    lastReadMessageSeq?: number;
    lastDeliveredMessageSeq?: number;
  };
  messages: ServerMessage[];
  messagesTruncated?: boolean;
  snapshotEventSeq: number;
}

function mapConversationKind(type?: string): "direct" | "group" | undefined {
  if (!type) return undefined;
  const upper = type.toUpperCase();
  if (upper === "DIRECT") return "direct";
  if (upper === "GROUP") return "group";
  return undefined;
}

interface ApiEvent {
  id: string;
  conversationId: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  occurredAt?: string;
}

function toConversationEvent(raw: ApiEvent): ConversationEvent {
  return {
    conversationId: raw.conversationId,
    eventSeq: raw.seq,
    eventId: raw.id,
    type: raw.type as ConversationEvent["type"],
    payload: raw.payload ?? {},
  };
}

const EVENTS_PAGE_LIMIT = 50;

export function createSyncEngine(options: SyncEngineOptions): SyncEngine {
  const status: SyncStatus = {
    runtime: "idle",
    wsConnected: false,
  };
  const listeners = new Set<(s: SyncStatus) => void>();
  const presenceListeners = new Set<() => void>();
  const presenceByUser = new Map<string, PresenceState>();
  const typingByConversation = new Map<string, TypingState>();
  const recordingByConversation = new Map<string, TypingState>();
  const typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const delivered = new Map<string, number>();
  const pulling = new Map<string, Promise<void>>();
  const pendingPulls = new Map<string, number>();
  let syncing: Promise<void> | null = null;
  let stopped = false;
  let accessVerified = false;
  // Only a manifest requested after revocation can restore a conversation.
  const revoked = new Map<string, number>();
  let revision = 0;

  const notify = (patch: Partial<SyncStatus>) => {
    Object.assign(status, patch);
    for (const listener of listeners) {
      listener({ ...status });
    }
  };

  const notifyPresence = () => {
    for (const listener of presenceListeners) listener();
  };

  function clearTyping() {
    for (const timer of typingTimers.values()) clearTimeout(timer);
    typingTimers.clear();
    typingByConversation.clear();
    recordingByConversation.clear();
    notifyPresence();
  }

  function clearMemberActivity(conversationId: string, principalId: string) {
    let changed = false;
    for (const [prefix, states] of [
      ["typing.updated", typingByConversation],
      ["recording_audio.updated", recordingByConversation],
    ] as const) {
      const timerKey = `${prefix}:${conversationId}:${principalId}`;
      const timer = typingTimers.get(timerKey);
      if (timer) {
        clearTimeout(timer);
        typingTimers.delete(timerKey);
      }
      const state = states.get(conversationId);
      if (state && state.userIds.includes(principalId)) {
        const nextUserIds = state.userIds.filter((id) => id !== principalId);
        if (nextUserIds.length === 0) {
          states.delete(conversationId);
        } else {
          states.set(conversationId, {
            conversationId,
            userIds: nextUserIds,
            updatedAt: Date.now(),
          });
        }
        changed = true;
      }
    }
    if (changed) notifyPresence();
  }

  async function revokeConversation(conversationId: string) {
    const wasRevoked = revoked.has(conversationId);
    revoked.set(conversationId, ++revision);
    ws.unsubscribeConversation(conversationId);
    pendingPulls.delete(conversationId);
    delivered.delete(conversationId);
    for (const [key, timer] of typingTimers) {
      if (
        key.startsWith(`typing.updated:${conversationId}:`) ||
        key.startsWith(`recording_audio.updated:${conversationId}:`)
      ) {
        clearTimeout(timer);
        typingTimers.delete(key);
      }
    }
    const hadTyping = typingByConversation.delete(conversationId);
    const hadRecording = recordingByConversation.delete(conversationId);
    if (hadTyping || hadRecording) notifyPresence();
    if (!wasRevoked) options.onAccessRevoked?.(conversationId);
    await wipeConversation(options.db, options.accountKey, conversationId);
  }

  function refreshVisibility() {
    // A change may arrive while an older manifest is still being applied.
    const next = syncing ? syncing.then(synchronize, synchronize) : synchronize();
    void next.catch(() => undefined);
  }

  async function removeConversation(
    conversationId: string,
    action: "hide" | "leave",
    body: { block: boolean; successorId?: string },
  ) {
    await options.http.post<void>(
      `/v1/conversations/${conversationId}/${action}`,
      body,
    );
    await revokeConversation(conversationId);
    refreshVisibility();
  }

  async function acknowledgeDelivery(conversationId: string, seq: number) {
    const previous = delivered.get(conversationId) ?? 0;
    if (seq <= previous || stopped || revoked.has(conversationId)) return;
    delivered.set(conversationId, seq);
    try {
      await options.http.put(
        "/v1/conversations/" + conversationId + "/delivery-cursor",
        {
          lastDeliveredMessageSeq: seq,
        },
      );
    } catch {
      if (delivered.get(conversationId) === seq)
        delivered.set(conversationId, previous);
    }
  }

  const outbox = new OutboxProcessor({
    db: options.db,
    accountKey: options.accountKey,
    http: options.http,
    canFlush: () =>
      accessVerified && (typeof navigator === "undefined" || navigator.onLine),
    onFailure: options.onFailure,
    onSendAck: (durationMs) => options.onTiming?.("send_ack", durationMs),
  });

  const ws = new WebSocketClient({
    http: options.http,
    wsBaseUrl: options.wsBaseUrl,
    onConnectionChange: (connected) => {
      notify({
        wsConnected: connected,
        runtime:
          !connected && (status.runtime === "error" || syncing)
            ? status.runtime
            : connected
              ? "connected"
              : "disconnected",
      });
      if (connected) {
        void refreshScheduled(options.db, options.http).catch(() => undefined);
        void synchronize().catch(() => undefined);
      } else {
        clearTyping();
      }
    },
    onAccessRevoked: ({ conversationId }) => {
      void revokeConversation(conversationId).catch(() => undefined);
    },
    onEphemeral: ({ type, payload }) => {
      if (type === "conversation.visibility_changed") {
        refreshVisibility();
        return;
      }
      if (type.startsWith("scheduled_message.")) {
        void refreshScheduled(options.db, options.http).catch(() => undefined);
        return;
      }
      if (type === "typing.updated" || type === "recording_audio.updated") {
        const states =
          type === "typing.updated" ? typingByConversation : recordingByConversation;
        const conversationId =
          typeof payload.conversationId === "string" ? payload.conversationId : null;
        if (!conversationId || revoked.has(conversationId)) return;
        const userIds = Array.isArray(payload.userIds)
          ? payload.userIds.filter((u): u is string => typeof u === "string")
          : typeof payload.userId === "string"
            ? [payload.userId]
            : [];
        const active = payload.active !== false && payload.status !== "stopped";
        const prev = states.get(conversationId);
        const nextIds = new Set(prev?.userIds ?? []);
        for (const id of userIds) {
          const key = type + ":" + conversationId + ":" + id;
          clearTimeout(typingTimers.get(key));
          typingTimers.delete(key);
          if (!active) {
            nextIds.delete(id);
            continue;
          }
          nextIds.add(id);
          typingTimers.set(
            key,
            setTimeout(() => {
              typingTimers.delete(key);
              const state = states.get(conversationId);
              if (state) {
                state.userIds = state.userIds.filter((userId) => userId !== id);
                if (!state.userIds.length) states.delete(conversationId);
              }
              notifyPresence();
            }, 6_000),
          );
        }
        if (!nextIds.size) states.delete(conversationId);
        else
          states.set(conversationId, {
            conversationId,
            userIds: [...nextIds],
            updatedAt: Date.now(),
          });
        notifyPresence();
        return;
      }

      if (type === "presence.changed") {
        const userId = typeof payload.userId === "string" ? payload.userId : null;
        if (!userId) return;
        const online =
          payload.status === "online" ||
          payload.online === true ||
          payload.state === "online";
        presenceByUser.set(userId, {
          userId,
          status: online ? "online" : "offline",
          lastSeenAt:
            typeof payload.lastSeenAt === "string"
              ? Date.parse(payload.lastSeenAt)
              : typeof payload.lastSeenAt === "number"
                ? payload.lastSeenAt
                : Date.now(),
        });
        notifyPresence();
        return;
      }

      if (type === "receipt.delivered_updated") {
        const conversationId =
          typeof payload.conversationId === "string" ? payload.conversationId : null;
        const seq =
          typeof payload.lastDeliveredMessageSeq === "number"
            ? payload.lastDeliveredMessageSeq
            : typeof payload.messageSeq === "number"
              ? payload.messageSeq
              : null;
        if (!conversationId || seq === null) return;
        void options.db.messages
          .where("[accountKey+conversationId]")
          .equals([options.accountKey, conversationId])
          .modify((msg) => {
            if (
              msg.isOutgoing &&
              msg.createdSeq !== undefined &&
              msg.createdSeq <= seq &&
              msg.deliveryStatus !== "read"
            ) {
              msg.deliveryStatus = "delivered";
            }
          });
      }
    },
  });

  /** Compact WS hints: pull HTTP delta; never apply incomplete projection / advance cursor. */
  const refreshConversation = (conversationId: string, through?: number) => {
    void pullConversationUntilCaughtUp(conversationId, through).catch((error) => {
      if (error instanceof SnapshotRequiredError) {
        void applySnapshot(conversationId).catch(() => undefined);
      }
    });
  };
  const recentNotifications = new Set<string>();
  const handleWsEvent = (event: ConversationEvent) => {
    const { conversationId, eventSeq, payload } = event;
    const messageId = payload.messageId;
    if (
      event.type !== "message.created" ||
      typeof messageId !== "string" ||
      payload.senderId === options.userId ||
      !options.onIncomingMessage ||
      recentNotifications.has(messageId)
    ) {
      refreshConversation(conversationId, eventSeq);
      return;
    }

    recentNotifications.add(messageId);
    if (recentNotifications.size > 128) {
      const oldest = recentNotifications.values().next().value;
      if (oldest) recentNotifications.delete(oldest);
    }
    void pullConversationUntilCaughtUp(conversationId, eventSeq)
      .then(() => {
        if (!stopped && !revoked.has(conversationId))
          options.onIncomingMessage?.(conversationId, messageId);
      })
      .catch(() => {
        recentNotifications.delete(messageId);
        refreshConversation(conversationId, eventSeq);
      });
  };

  async function getConversationDirectory(): Promise<Map<string, ApiConversation>> {
    const list = await options.http.get<ApiConversation[]>("/v1/conversations");
    return new Map(list.map((row) => [row.id, row]));
  }

  async function applySnapshot(conversationId: string): Promise<void> {
    const snap = await options.http.get<SnapshotResponse>(
      `/v1/conversations/${conversationId}/snapshot?messageLimit=100`,
    );

    const historyFromSeq = snap.membership.historyFromSeq ?? 1;

    let flushAfterSnapshot = false;
    await options.db.transaction(
      "rw",
      [
        options.db.messages,
        options.db.conversations,
        options.db.syncCursors,
        options.db.polls,
        options.db.outbox,
      ],
      async () => {
        const existing = await options.db.conversations.get(conversationId);
        if (
          revoked.has(conversationId) ||
          !existing ||
          historyFromSeq < (existing.historyFromSeq ?? 1)
        )
          return;
        const cursor = await options.db.syncCursors.get([
          options.accountKey,
          conversationId,
        ]);
        if ((cursor?.eventSeq ?? 0) > snap.snapshotEventSeq) return;
        // Replace projection messages; keep outbox and pending optimistic mutations intact
        await options.db.messages
          .where("[accountKey+conversationId]")
          .equals([options.accountKey, conversationId])
          .filter(
            (m) =>
              (m.sendStatus === "sent" || m.serverId !== undefined) &&
              !m.pendingEditId &&
              !m.pendingDeleteId &&
              !m.cancelPending,
          )
          .delete();

        const messages = snap.messages
          .filter((message) => message.createdSeq >= historyFromSeq)
          .map((message) =>
            projectMessage(message, options.accountKey, conversationId, options.userId),
          );

        for (const message of messages) {
          const local =
            (await options.db.messages.get(message.localId)) ??
            (message.serverId
              ? await options.db.messages
                  .where("serverId")
                  .equals(message.serverId)
                  .first()
              : undefined);
          const localId = local?.localId ?? message.localId;
          const isOutgoing = message.isOutgoing || local?.isOutgoing === true;

          if (local?.cancelPending) {
            if (message.deletedAt) {
              if (local.pendingDeleteId) {
                await options.db.outbox.delete(local.pendingDeleteId);
              }
              await options.db.messages.put(
                tombstone({ ...local, ...message, localId, isOutgoing }),
              );
            } else if (message.serverId && !local.pendingDeleteId) {
              await enqueueDelete(options.db, {
                ...local,
                ...message,
                localId,
                isOutgoing,
              });
              flushAfterSnapshot = true;
            }
            continue;
          }

          if (local?.pendingDeleteId) {
            if (message.deletedAt) {
              await options.db.outbox.delete(local.pendingDeleteId);
              await options.db.messages.put(
                tombstone({ ...local, ...message, localId, isOutgoing }),
              );
            } else {
              await options.db.messages.put({
                ...local,
                serverId: message.serverId ?? local.serverId,
                createdSeq: message.createdSeq ?? local.createdSeq,
              });
            }
            continue;
          }

          if (local?.pendingEditId) {
            if (message.deletedAt) {
              await options.db.outbox.delete(local.pendingEditId);
              await options.db.messages.put(
                tombstone({ ...local, ...message, localId, isOutgoing }),
              );
            } else if (message.revision >= local.revision) {
              await options.db.messages.put({
                ...local,
                ...message,
                localId,
                isOutgoing,
                pendingEditId: undefined,
                sendError: undefined,
              });
            } else {
              await options.db.messages.put({
                ...local,
                serverId: message.serverId ?? local.serverId,
                createdSeq: message.createdSeq ?? local.createdSeq,
                reactions: message.reactions ?? local.reactions,
                isOutgoing,
              });
            }
            continue;
          }

          await options.db.messages.put({
            ...local,
            ...message,
            localId,
            isOutgoing,
          });
          if (message.pollId && !message.deletedAt) {
            const existingPoll = await options.db.polls.get(message.pollId);
            await options.db.polls.put({
              ...existingPoll,
              id: message.pollId,
              conversationId,
              eventSeq: Math.max(existingPoll?.eventSeq ?? 0, snap.snapshotEventSeq),
            });
          }
        }

        const storedMessages = await options.db.messages
          .where("[accountKey+conversationId]")
          .equals([options.accountKey, conversationId])
          .toArray();
        await options.db.conversations.put({
          ...existing,
          title: snap.conversation.title?.trim() || existing?.title || "Беседа",
          unreadCount: storedMessages.filter(
            (message) =>
              !message.isOutgoing &&
              !message.deletedAt &&
              !message.cancelPending &&
              message.createdSeq !== undefined &&
              message.createdSeq > (snap.membership.lastReadMessageSeq ?? 0),
          ).length,
          lastReadMessageSeq: snap.membership.lastReadMessageSeq,
          isGuest: existing?.isGuest ?? false,
          hasExternalMembers: existing?.hasExternalMembers,
          kind: mapConversationKind(snap.conversation.type) ?? existing?.kind,
          memberCount: existing?.memberCount,
          isPinned: existing?.isPinned ?? false,
          updatedAt: existing?.updatedAt ?? Date.now(),
        });
        await recomputeConversationPreview(
          options.db,
          options.accountKey,
          conversationId,
        );

        await options.db.syncCursors.put({
          accountKey: options.accountKey,
          conversationId,
          eventSeq: snap.snapshotEventSeq,
        });
      },
    );
    if (flushAfterSnapshot) {
      outbox.requestFlush();
    }

    // Catch any events after snapshot
    delivered.set(
      conversationId,
      Math.max(
        delivered.get(conversationId) ?? 0,
        snap.membership.lastDeliveredMessageSeq ?? 0,
      ),
    );
    const newestIncoming = snap.messages.reduce(
      (latest, message) =>
        message.senderId !== options.userId &&
        !message.deletedAt &&
        message.createdSeq >= historyFromSeq
          ? Math.max(latest, message.createdSeq)
          : latest,
      0,
    );
    void acknowledgeDelivery(conversationId, newestIncoming);
    await pullConversationUntilCaughtUp(conversationId);
  }

  async function applyManifest(
    manifest: SyncManifest,
    startRevision: number,
  ): Promise<void> {
    const allowed = new Set(manifest.conversations.map((c) => c.conversationId));

    const localConversations = await options.db.conversations
      .where("accountKey")
      .equals(options.accountKey)
      .toArray();

    for (const local of localConversations) {
      if (!allowed.has(local.id)) {
        await revokeConversation(local.id);
      }
    }

    const directory = await getConversationDirectory();
    for (const entry of manifest.conversations) {
      const conversationId = entry.conversationId;
      if ((revoked.get(conversationId) ?? 0) > startRevision) continue;
      revoked.delete(conversationId);
      const meta = directory.get(conversationId);
      let existing = await options.db.conversations.get(conversationId);
      const historyFromSeq = Math.max(
        entry.historyFromSeq ?? 1,
        meta?.historyFromSeq ?? 1,
        existing?.historyFromSeq ?? 1,
      );
      const cursor = await options.db.syncCursors.get([
        options.accountKey,
        conversationId,
      ]);
      let afterSeq = cursor?.eventSeq ?? 0;
      // An offline device can miss both deletion and reopening. Its cursor may
      // already be at the new boundary, so a gap check alone is insufficient.
      // Older clients did not store the boundary. Groups could already have
      // one on joining, so keep their drafts when the cursor covers that join.
      const historyChanged =
        existing?.historyFromSeq !== undefined
          ? historyFromSeq > existing.historyFromSeq
          : historyFromSeq > 1 &&
            (existing?.kind === "direct" || afterSeq < historyFromSeq);
      if (existing && historyChanged) {
        options.onAccessRevoked?.(conversationId);
        await wipeConversation(options.db, options.accountKey, conversationId);
        existing = undefined;
        afterSeq = 0;
        void refreshScheduled(options.db, options.http).catch(() => undefined);
      }
      if (revoked.has(conversationId)) continue;
      await options.db.transaction("rw", options.db.conversations, async () => {
        if (revoked.has(conversationId)) return;
        const latest = await options.db.conversations.get(conversationId);
        const latestHistoryFromSeq = Math.max(
          historyFromSeq,
          latest?.historyFromSeq ?? 1,
        );
        await options.db.conversations.put({
          ...latest,
          accountKey: options.accountKey,
          id: conversationId,
          title:
            meta?.title?.trim() ||
            (latest?.title !== conversationId &&
              latest?.title !== meta?.peerId &&
              latest?.title) ||
            entry.title ||
            (meta?.type === "direct" ? "Личный чат" : "Беседа"),
          peerId: meta?.peerId ?? latest?.peerId,
          blockedByMe: meta?.blockedByMe ?? latest?.blockedByMe,
          blockedByPeer: meta?.blockedByPeer ?? latest?.blockedByPeer,
          historyFromSeq: latestHistoryFromSeq,
          avatarUrl:
            meta?.avatarUrl === null && meta.type?.toLowerCase() === "group"
              ? undefined
              : (meta?.avatarUrl ?? latest?.avatarUrl),
          description:
            meta?.description === null
              ? undefined
              : (meta?.description ?? latest?.description),
          lastMessagePreview: latest?.lastMessagePreview,
          lastMessageAt: latest?.lastMessageAt,
          unreadCount: latest?.unreadCount ?? 0,
          lastReadMessageSeq: Math.max(
            latest?.lastReadMessageSeq ?? 0,
            entry.lastReadMessageSeq ?? 0,
          ),
          isGuest:
            meta?.hasExternalMembers ?? entry.isGuest ?? latest?.isGuest ?? false,
          hasExternalMembers: meta?.hasExternalMembers ?? latest?.hasExternalMembers,
          kind: mapConversationKind(meta?.type) ?? latest?.kind,
          memberCount: meta?.memberCount ?? latest?.memberCount,
          isPinned: latest?.isPinned ?? false,
          updatedAt: latest?.updatedAt ?? Date.now(),
        });
      });

      if (revoked.has(conversationId)) continue;
      delivered.set(
        conversationId,
        Math.max(
          delivered.get(conversationId) ?? 0,
          entry.lastDeliveredMessageSeq ?? 0,
        ),
      );
      ws.subscribeConversation(conversationId);

      if (entry.lastEventSeq > afterSeq || afterSeq + 1 < historyFromSeq) {
        try {
          // Prefer snapshot for cold start on busy chats (avoids hundreds of delta pages).
          if (
            afterSeq + 1 < historyFromSeq ||
            (afterSeq === 0 && entry.lastEventSeq > 80)
          ) {
            await applySnapshot(conversationId);
          } else {
            await pullConversationUntilCaughtUp(conversationId, entry.lastEventSeq);
          }
        } catch (error) {
          if (error instanceof SnapshotRequiredError) {
            await applySnapshot(conversationId);
          } else {
            // Continue other conversations — one failure must not empty the list.
            notify({
              lastError: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      const latestIncoming = await options.db.messages
        .where("[accountKey+conversationId+createdSeq]")
        .between(
          [
            options.accountKey,
            conversationId,
            Math.max(historyFromSeq, (delivered.get(conversationId) ?? 0) + 1),
          ],
          [options.accountKey, conversationId, Number.MAX_SAFE_INTEGER],
          true,
          true,
        )
        .reverse()
        .filter((message) => !message.isOutgoing && !message.deletedAt)
        .first();
      if (latestIncoming?.createdSeq)
        void acknowledgeDelivery(conversationId, latestIncoming.createdSeq);
    }
  }

  async function pullConversationDelta(
    conversationId: string,
    afterSeq: number,
  ): Promise<number> {
    const page = await options.http.get<
      ApiEvent[] | { events: ApiEvent[]; snapshotRequired?: boolean }
    >(
      `/v1/conversations/${conversationId}/events?afterSeq=${afterSeq}&limit=${EVENTS_PAGE_LIMIT}`,
    );

    const events = Array.isArray(page) ? page : page.events;
    const snapshotRequired = Array.isArray(page)
      ? false
      : Boolean(page.snapshotRequired);

    if (snapshotRequired) {
      throw new SnapshotRequiredError(conversationId);
    }

    let lastApplied = afterSeq;
    let newestIncoming = 0;
    for (const raw of events) {
      if (stopped || revoked.has(conversationId)) break;
      if (raw.type === "member.removed") {
        const principalId =
          typeof raw.payload?.principalId === "string"
            ? raw.payload.principalId
            : typeof raw.payload?.userId === "string"
              ? raw.payload.userId
              : undefined;
        if (principalId) {
          clearMemberActivity(conversationId, principalId);
        }
        if (principalId && options.userId && principalId === options.userId) {
          await revokeConversation(conversationId);
          options.onMembershipChanged?.(conversationId);
          return lastApplied;
        }
      }
      await applyEvent(
        options.db,
        options.accountKey,
        toConversationEvent(raw),
        options.userId,
        true,
      );
      lastApplied = raw.seq;
      if (raw.type === "member.removed" || raw.type === "member.joined") {
        options.onMembershipChanged?.(conversationId);
      }
      if (
        raw.type === "message.created" &&
        raw.payload.senderId !== options.userId &&
        typeof raw.payload.senderId === "string" &&
        typeof raw.payload.createdSeq === "number"
      )
        newestIncoming = Math.max(newestIncoming, raw.payload.createdSeq);
    }
    void acknowledgeDelivery(conversationId, newestIncoming);
    return lastApplied;
  }

  function pullConversationUntilCaughtUp(
    conversationId: string,
    targetSeq?: number,
  ): Promise<void> {
    if (stopped || revoked.has(conversationId)) return Promise.resolve();
    pendingPulls.set(
      conversationId,
      Math.max(pendingPulls.get(conversationId) ?? 0, targetSeq ?? 0),
    );
    const active = pulling.get(conversationId);
    if (active) return active;
    const task = Promise.resolve().then(async () => {
      try {
        while (
          pendingPulls.has(conversationId) &&
          !stopped &&
          !revoked.has(conversationId)
        ) {
          const through = pendingPulls.get(conversationId);
          pendingPulls.delete(conversationId);
          await pullConversationPages(conversationId, through || undefined);
        }
      } finally {
        pendingPulls.delete(conversationId);
        pulling.delete(conversationId);
      }
    });
    pulling.set(conversationId, task);
    return task;
  }

  async function pullConversationPages(conversationId: string, targetSeq?: number) {
    try {
      for (let guard = 0; guard < 100; guard += 1) {
        const cursor = await options.db.syncCursors.get([
          options.accountKey,
          conversationId,
        ]);
        const afterSeq = cursor?.eventSeq ?? 0;
        if (targetSeq !== undefined && afterSeq >= targetSeq) return;

        const lastApplied = await pullConversationDelta(conversationId, afterSeq);

        if (lastApplied <= afterSeq) {
          // empty page
          return;
        }
        if (targetSeq !== undefined && lastApplied >= targetSeq) return;
        // if we got a full page, continue
        if (lastApplied - afterSeq < EVENTS_PAGE_LIMIT) return;
      }
    } catch (error) {
      if (
        !syncing &&
        !revoked.has(conversationId) &&
        error instanceof HttpError &&
        (error.status === 403 || error.status === 404)
      ) {
        // Verify lost access via the manifest if the WS notification was missed.
        refreshVisibility();
      }
      if (
        error instanceof SyncGapError ||
        (error instanceof HttpError && error.status === 409)
      )
        throw new SnapshotRequiredError(conversationId);
      throw error;
    }
  }

  async function runSync(): Promise<void> {
    const started = performance.now();
    accessVerified = false;
    const startRevision = revision;
    notify({ runtime: "syncing" });
    try {
      const manifest = await options.http.get<SyncManifest>("/v1/sync/manifest");
      await applyManifest(manifest, startRevision);
      if (stopped) return;
      accessVerified = true;
      const pendingReads = await options.db.conversations
        .filter(
          (conversation) =>
            (conversation.pendingReadMessageSeq ?? 0) >
            (conversation.lastReadMessageSeq ?? 0),
        )
        .toArray();
      await Promise.allSettled(
        pendingReads.map((conversation) =>
          markConversationRead(
            options.db,
            options.http,
            options.accountKey,
            conversation.id,
            conversation.pendingReadMessageSeq!,
          ),
        ),
      );
      options.onTiming?.("sync_recovery", performance.now() - started);
      outbox.requestFlush();
      notify({ runtime: "connected", lastSyncAt: Date.now(), lastError: undefined });
    } catch (error) {
      if (!stopped && (typeof navigator === "undefined" || navigator.onLine))
        options.onFailure?.("sync_failed");
      notify({
        runtime: "error",
        lastError: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  function synchronize(): Promise<void> {
    if (stopped) return Promise.resolve();
    syncing ??= runSync().finally(() => {
      syncing = null;
    });
    return syncing;
  }

  return {
    async start() {
      stopped = false;
      notify({ runtime: "starting" });
      ws.subscribe(handleWsEvent);
      void refreshScheduled(options.db, options.http).catch(() => undefined);
      outbox.start();
      // HTTP sync must not depend on WebSocket — empty UI if ticket/WS fails first.
      try {
        await synchronize();
      } catch (error) {
        notify({
          runtime: "error",
          lastError: error instanceof Error ? error.message : String(error),
        });
      }
      if (stopped) return;
      void ws.connect().catch((error) => {
        notify({
          lastError: error instanceof Error ? error.message : String(error),
          wsConnected: false,
          runtime: status.runtime === "error" ? "error" : "disconnected",
        });
      });
    },
    async stop() {
      stopped = true;
      accessVerified = false;
      ws.disconnect();
      clearTyping();
      outbox.stop();
      notify({ runtime: "idle", wsConnected: false });
    },
    requestFlush() {
      outbox.requestFlush();
    },
    synchronize,
    hideConversation(conversationId, block = false) {
      return removeConversation(conversationId, "hide", { block });
    },
    leaveConversation(conversationId, successorId, block = false) {
      return removeConversation(conversationId, "leave", { successorId, block });
    },
    async unblockConversation(conversationId) {
      await options.http.request<void>(`/v1/blocked-conversations/${conversationId}`, {
        method: "DELETE",
      });
      refreshVisibility();
    },
    fetchBlockedConversations() {
      return options.http.get<BlockedConversation[]>("/v1/blocked-conversations");
    },
    pauseSending() {
      accessVerified = false;
    },
    watchConversation(conversationId: string) {
      if (revoked.has(conversationId)) refreshVisibility();
      else ws.subscribeConversation(conversationId);
      const refresh = () => {
        if (
          !stopped &&
          !revoked.has(conversationId) &&
          (typeof document === "undefined" || document.visibilityState === "visible") &&
          (typeof navigator === "undefined" || navigator.onLine)
        )
          refreshConversation(conversationId);
      };
      refresh();
      const timer = setInterval(refresh, 5_000);
      return () => clearInterval(timer);
    },
    async loadHistory(
      conversationId,
      { beforeSeq, aroundMessageId, refreshReactions, threadId, mainOnly } = {},
    ) {
      const cursorKey = [options.accountKey, conversationId] as [AccountKey, string];
      const startCursor = (await options.db.syncCursors.get(cursorKey))?.eventSeq;
      const params = new URLSearchParams({ limit: "50" });
      if (threadId) params.set("threadId", threadId);
      if (mainOnly) params.set("mainOnly", "true");
      if (beforeSeq !== undefined) params.set("beforeSeq", String(beforeSeq));
      if (aroundMessageId) params.set("aroundMessageId", aroundMessageId);
      const page = await options.http.get<ServerMessage[]>(
        `/v1/conversations/${conversationId}/messages?${params}`,
      );
      return options.db.transaction(
        "rw",
        options.db.messages,
        options.db.conversations,
        options.db.syncCursors,
        options.db.outbox,
        async () => {
          const conversation = await options.db.conversations.get(conversationId);
          if (!conversation || revoked.has(conversationId)) return [];
          const messages = page.filter(
            (message) => message.createdSeq >= (conversation.historyFromSeq ?? 1),
          );
          const currentCursor = (await options.db.syncCursors.get(cursorKey))?.eventSeq;
          const pendingReactions = new Set<string>();
          const pending = await options.db.outbox
            .where("accountKey")
            .equals(options.accountKey)
            .toArray();
          for (const { command } of pending) {
            if (
              (command.type === "reaction.add" ||
                command.type === "reaction.remove" ||
                command.type === "reaction.toggle") &&
              command.payload.conversationId === conversationId
            )
              pendingReactions.add(command.payload.messageId);
          }
          let previewDirty = false;
          for (const entry of messages) {
            const message = projectMessage(
              entry,
              options.accountKey,
              conversationId,
              options.userId,
            );
            const existing =
              (await options.db.messages.get(message.localId)) ??
              (entry.id
                ? await options.db.messages
                    .where("serverId")
                    .equals(entry.id)
                    .first()
                : undefined);
            const hasPendingMutation = Boolean(
              existing?.pendingEditId ||
                existing?.pendingDeleteId ||
                existing?.cancelPending,
            );
            const shouldInsert =
              !existing && (!refreshReactions || startCursor === currentCursor);
            const shouldUpgrade =
              Boolean(existing) &&
              !hasPendingMutation &&
              (existing!.revision < message.revision ||
                (!existing!.deletedAt && Boolean(message.deletedAt)));
            if (shouldInsert || shouldUpgrade) {
              const reactions = message.deletedAt
                ? undefined
                : existing &&
                    (startCursor !== currentCursor ||
                      pendingReactions.has(entry.id ?? ""))
                  ? existing.reactions
                  : (message.reactions ?? existing?.reactions);
              await options.db.messages.put({
                ...existing,
                ...message,
                localId: existing?.localId ?? message.localId,
                isOutgoing: message.isOutgoing || existing?.isOutgoing === true,
                reactions,
              });
              previewDirty = true;
            } else if (
              existing &&
              !hasPendingMutation &&
              !existing.deletedAt &&
              startCursor === currentCursor &&
              (JSON.stringify(existing.mentions) !== JSON.stringify(message.mentions) ||
                existing.threadId !== message.threadId ||
                (!pendingReactions.has(entry.id ?? "") &&
                  message.reactions !== undefined &&
                  JSON.stringify(existing.reactions) !==
                    JSON.stringify(message.reactions)))
            ) {
              await options.db.messages.update(existing.localId, {
                threadId: message.threadId,
                mentions: message.mentions,
                ...(message.reactions !== undefined &&
                !pendingReactions.has(entry.id ?? "")
                  ? { reactions: message.reactions }
                  : {}),
              });
            }
          }
          if (previewDirty) {
            await recomputeConversationPreview(
              options.db,
              options.accountKey,
              conversationId,
            );
          }
          return messages;
        },
      );
    },
    sendTyping(conversationId, started, activity) {
      ws.sendTyping(conversationId, started, activity);
    },
    getStatus() {
      return { ...status };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getPresence(userId: string) {
      return presenceByUser.get(userId);
    },
    getTyping(conversationId: string) {
      return typingByConversation.get(conversationId);
    },
    getRecordingAudio(conversationId: string) {
      return recordingByConversation.get(conversationId);
    },
    subscribePresence(listener) {
      presenceListeners.add(listener);
      return () => presenceListeners.delete(listener);
    },
  };
}
