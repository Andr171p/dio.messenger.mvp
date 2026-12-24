import type { AccountKey, SendMessageAck } from "../models/types.js";
import {
  extractBlocks,
  hasPendingMediaBlocks,
  parseComposerContent,
  toWireBlocks,
} from "../content/blocks.js";
import type { MessengerDatabase } from "../storage/database.js";
import { HttpClient, HttpError } from "../transport/httpClient.js";
import { reconcileSendAck } from "../sync/reconcileAck.js";
import { computeBackoffMs } from "./backoff.js";
import { finishMutation, rejectMutation } from "./messageMutation.js";

const LOCK_NAME = "dio-messenger-outbox";

export interface OutboxProcessorDeps {
  db: MessengerDatabase;
  accountKey: AccountKey;
  http: HttpClient;
  onFlush?: () => void;
  canFlush?: () => boolean;
  onFailure?: (kind: "outbox_retry" | "outbox_rejected") => void;
  onSendAck?: (durationMs: number) => void;
}

interface ServerMessageDTO {
  id: string;
  clientMessageId: string;
  createdSeq: number;
  eventSeq: number;
  revision: number;
  content?: unknown;
  editedAt?: string | number | null;
  deletedAt?: string | number | null;
}

export class OutboxProcessor {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private flushAgain = false;
  private stopRequested = false;

  constructor(private readonly deps: OutboxProcessorDeps) {}

  start(intervalMs = 2_000): void {
    if (this.timer) return;
    this.stopRequested = false;
    this.timer = setInterval(() => {
      this.requestFlush();
    }, intervalMs);
    this.requestFlush();
  }

  stop(): void {
    this.stopRequested = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  requestFlush(): void {
    void this.flush().catch(() => undefined);
  }

  async flush(): Promise<void> {
    if (this.stopRequested || this.deps.canFlush?.() === false) return;
    if (this.running) {
      this.flushAgain = true;
      return;
    }

    const run = async () => {
      if (this.running || this.stopRequested) return;
      this.running = true;
      try {
        do {
          this.flushAgain = false;
          await this.processDueItems();
        } while (
          this.flushAgain &&
          !this.stopRequested &&
          this.deps.canFlush?.() !== false
        );
      } finally {
        this.running = false;
        this.deps.onFlush?.();
      }
    };

    if (typeof navigator !== "undefined" && navigator.locks?.request) {
      await navigator.locks.request(
        `${LOCK_NAME}:${this.deps.accountKey}`,
        { mode: "exclusive", ifAvailable: true },
        async (lock) => {
          if (!lock) return;
          await run();
        },
      );
    } else {
      await run();
    }
  }

  private async processDueItems(): Promise<void> {
    const now = Date.now();
    const items = await this.deps.db.outbox
      .where("accountKey")
      .equals(this.deps.accountKey)
      .filter((item) => {
        if (
          (item.status !== "pending" && item.status !== "processing") ||
          (item.leaseUntil ?? 0) > now ||
          item.nextAttemptAt > now
        ) {
          return false;
        }
        if (
          item.command.type === "message.send" &&
          item.command.payload.blocksJson &&
          hasUnresolvedMediaJson(item.command.payload.blocksJson)
        ) {
          return false;
        }
        return true;
      })
      .toArray();

    for (const item of items.slice(0, 5)) {
      if (this.stopRequested || this.deps.canFlush?.() === false) break;
      await this.processItem(item.id, now);
    }
  }

  private async resolveReplyServerId(
    replyToId: string | undefined,
    replyToLocalId: string | undefined,
  ): Promise<string | undefined> {
    if (replyToId && looksLikeUuid(replyToId)) {
      return replyToId;
    }
    const localKey = replyToLocalId ?? replyToId;
    if (!localKey) return undefined;
    const parent = await this.deps.db.messages.get(localKey);
    if (parent?.serverId) return parent.serverId;
    // Still pending ACK — defer
    return undefined;
  }

  private async processItem(id: string, now: number): Promise<void> {
    const item = await this.deps.db.transaction("rw", this.deps.db.outbox, async () => {
      const entry = await this.deps.db.outbox.get(id);
      if (
        !entry ||
        entry.accountKey !== this.deps.accountKey ||
        (entry.status !== "pending" && entry.status !== "processing") ||
        entry.nextAttemptAt > now ||
        (entry.leaseUntil ?? 0) > now
      )
        return undefined;
      // Covers both HTTP attempts and one refresh request in the runtime.
      await this.deps.db.outbox.update(id, {
        status: "processing",
        leaseUntil: Date.now() + 60_000,
      });
      return entry;
    });
    if (!item) return;

    try {
      if (item.type === "message.send" && item.command.type === "message.send") {
        const {
          conversationId,
          clientMessageId,
          content,
          replyToId,
          replyToLocalId,
          mentions,
          mentionAll,
          forwardedFrom,
          quoteText,
          blocksJson,
        } = item.command.payload;

        const resolvedReply = await this.resolveReplyServerId(
          replyToId,
          replyToLocalId,
        );
        if ((replyToId || replyToLocalId) && !resolvedReply) {
          // Wait for parent ACK
          await this.deps.db.outbox.update(id, {
            status: "pending",
            nextAttemptAt: Date.now() + 1_500,
            leaseUntil: undefined,
            lastError: "waiting_reply_ack",
          });
          return;
        }

        const parsedBlocks = blocksJson
          ? extractBlocks({ blocks: JSON.parse(blocksJson) as unknown })
          : parseComposerContent(content);

        if (hasPendingMediaBlocks(parsedBlocks)) {
          await this.deps.db.outbox.update(id, {
            status: "pending",
            leaseUntil: undefined,
          });
          return;
        }

        const readyToSend = await this.deps.db.transaction(
          "rw",
          this.deps.db.messages,
          this.deps.db.outbox,
          async () => {
            const currentOutbox = await this.deps.db.outbox.get(id);
            if (!currentOutbox) return false;
            const local = await this.deps.db.messages
              .where("[accountKey+clientMessageId]")
              .equals([this.deps.accountKey, clientMessageId])
              .first();
            if (!local || local.deletedAt || local.cancelPending) {
              await this.deps.db.outbox.delete(id);
              return false;
            }
            await this.deps.db.messages.update(local.localId, {
              sendStatus: "sending",
            });
            return true;
          },
        );
        if (!readyToSend) return;

        const blocks = toWireBlocks(parsedBlocks);

        const body: Record<string, unknown> = {
          clientMessageId,
          blocks,
        };
        if (item.command.payload.threadId)
          body.threadId = item.command.payload.threadId;
        if (resolvedReply) body.replyToId = resolvedReply;
        if (mentions?.length) body.mentions = mentions;
        if (mentionAll) body.mentionAll = true;
        if (forwardedFrom) {
          body.forwardedFrom = {
            conversationId: forwardedFrom.conversationId,
            messageId: forwardedFrom.messageId,
          };
        }
        if (quoteText) {
          body.quoteText = quoteText;
        }

        const started = performance.now();
        const dto = await this.deps.http.post<ServerMessageDTO>(
          `/v1/conversations/${conversationId}/messages`,
          body,
        );
        this.deps.onSendAck?.(performance.now() - started);

        const ack: SendMessageAck = {
          messageId: dto.id,
          clientMessageId: dto.clientMessageId,
          createdSeq: dto.createdSeq,
          eventSeq: dto.eventSeq,
          content: dto.content,
        };

        await reconcileSendAck(this.deps.db, this.deps.accountKey, ack, id);

        const localAfterAck = await this.deps.db.messages
          .where("[accountKey+clientMessageId]")
          .equals([this.deps.accountKey, ack.clientMessageId])
          .first();
        if (
          localAfterAck?.pendingDeleteId &&
          !this.stopRequested &&
          this.deps.canFlush?.() !== false
        ) {
          await this.processItem(localAfterAck.pendingDeleteId, Date.now());
        }
      } else if (item.type === "message.edit" && item.command.type === "message.edit") {
        const {
          conversationId,
          messageId,
          content,
          blocksJson,
          expectedRevision,
        } = item.command.payload;
        const parsedBlocks = blocksJson
          ? extractBlocks({ blocks: JSON.parse(blocksJson) as unknown })
          : [];
        const blocks = toWireBlocks(
          parsedBlocks.length ? parsedBlocks : parseComposerContent(content),
        );
        const dto = await this.deps.http.request<ServerMessageDTO | undefined>(
          `/v1/conversations/${conversationId}/messages/${messageId}`,
          {
            method: "PATCH",
            json: {
              blocks,
              expectedRevision,
            },
          },
        );
        await finishMutation(this.deps.db, item, { accepted: true, message: dto });
      } else if (
        item.type === "message.delete" &&
        item.command.type === "message.delete"
      ) {
        const { conversationId, messageId } = item.command.payload;
        const dto = await this.deps.http.request<ServerMessageDTO | undefined>(
          `/v1/conversations/${conversationId}/messages/${messageId}`,
          { method: "DELETE" },
        );
        await finishMutation(this.deps.db, item, { accepted: true, message: dto });
      } else if (
        (item.type === "reaction.toggle" ||
          item.type === "reaction.add" ||
          item.type === "reaction.remove") &&
        (item.command.type === "reaction.toggle" ||
          item.command.type === "reaction.add" ||
          item.command.type === "reaction.remove")
      ) {
        const { conversationId, messageId, emoji } = item.command.payload;
        const remove =
          item.command.type === "reaction.remove" ||
          (item.command.type === "reaction.toggle" &&
            "remove" in item.command.payload &&
            item.command.payload.remove);

        if (remove) {
          await this.deps.http.request(
            `/v1/conversations/${conversationId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`,
            { method: "DELETE" },
          );
        } else {
          await this.deps.http.post(`/v1/conversations/${conversationId}/reactions`, {
            messageId,
            emoji,
          });
        }
        await this.deps.db.outbox.delete(id);
      } else if (item.type === "message.pin" && item.command.type === "message.pin") {
        const { conversationId, messageId } = item.command.payload;
        await this.deps.http.post(`/v1/conversations/${conversationId}/pins`, {
          messageId,
        });
        await this.deps.db.outbox.delete(id);
      } else if (
        item.type === "message.unpin" &&
        item.command.type === "message.unpin"
      ) {
        const { conversationId, messageId } = item.command.payload;
        await this.deps.http.request(
          `/v1/conversations/${conversationId}/messages/${messageId}/pins`,
          { method: "DELETE" },
        );
        await this.deps.db.outbox.delete(id);
      } else {
        await this.deps.db.outbox.delete(id);
      }
    } catch (error) {
      const attempts = item.attempts + 1;
      const nextAttemptAt = Date.now() + computeBackoffMs(attempts);
      const message = error instanceof Error ? error.message : String(error);

      if (error instanceof HttpError && error.status === 401) {
        await this.deps.db.outbox.update(id, {
          status: "pending",
          attempts,
          nextAttemptAt: Date.now() + 60_000,
          lastError: "unauthorized",
          leaseUntil: undefined,
        });
        return;
      }

      if (
        error instanceof HttpError &&
        [400, 403, 404, 409, 410, 413, 422].includes(error.status)
      ) {
        this.deps.onFailure?.("outbox_rejected");
        if (
          item.command.type === "message.edit" ||
          item.command.type === "message.delete"
        ) {
          await rejectMutation(this.deps.db, this.deps.http, item);
          return;
        }
        if (item.command.type === "message.send") {
          const local = await this.deps.db.messages
            .where("[accountKey+clientMessageId]")
            .equals([this.deps.accountKey, item.command.payload.clientMessageId])
            .first();
          if (local?.cancelPending) {
            await this.deps.db.messages.delete(local.localId);
          } else if (local && !local.deletedAt) {
            await this.deps.db.messages.update(local.localId, {
              sendStatus: "failed",
              sendError:
                error.status === 404 &&
                (item.command.payload.replyToId ||
                  item.command.payload.forwardedFrom)
                  ? "Исходное сообщение недоступно"
                  : error.status === 422 && item.command.payload.quoteText
                    ? "Цитата не совпадает с исходным сообщением"
                    : "Сервер отклонил отправку",
            });
          }
        }
        await this.deps.db.outbox.update(id, {
          status: "failed",
          attempts,
          lastError: message,
          leaseUntil: undefined,
        });
        return;
      }

      this.deps.onFailure?.("outbox_retry");
      if (item.command.type === "message.send") {
        await this.deps.db.messages
          .where("[accountKey+clientMessageId]")
          .equals([this.deps.accountKey, item.command.payload.clientMessageId])
          .modify((msg) => {
            if (!msg.deletedAt && !msg.cancelPending) {
              msg.sendStatus = "retrying";
            }
          });
      }

      await this.deps.db.outbox.update(id, {
        status: "pending",
        attempts,
        nextAttemptAt,
        lastError: message,
        leaseUntil: undefined,
      });
    }
  }
}

function looksLikeUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function hasUnresolvedMediaJson(blocksJson: string): boolean {
  try {
    const parsed: unknown = JSON.parse(blocksJson);
    if (!Array.isArray(parsed)) return false;
    return hasPendingMediaBlocks(extractBlocks({ blocks: parsed }));
  } catch {
    return false;
  }
}
