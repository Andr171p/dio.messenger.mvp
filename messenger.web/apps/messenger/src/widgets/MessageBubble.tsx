import { useProfiles } from "../features/conversation/profiles.js";
import {
  deleteMessage,
  retryMessageMediaUploads,
  toggleReaction,
  type ContentBlock,
  type LocalMessage,
} from "@dio/messenger-core";
import { Badge, Icon } from "@dio/messenger-ui";
import { useEffect, useRef, useState } from "react";
import { useRuntime } from "../app/providers/RuntimeProvider.js";
import { useUiStore } from "../stores/uiStore.js";
import { MessageMedia } from "./MessageMedia.js";
import { firstLink, maskSpoilers, MessageFormatting } from "./MessageFormatting.js";
import type { MediaSelection } from "./MediaViewer.js";
import { LinkPreviewCard } from "./LinkPreviewCard.js";
import { TicketCard } from "./TicketCard.js";
import { PollCard } from "../features/polls/PollCard.js";
import styles from "./MessageTimeline.module.css";

function formatClock(ts: number): string {
  return new Intl.DateTimeFormat("ru-RU", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(ts);
}

export function MessageBubble(props: {
  message: LocalMessage;
  status: string;
  blocks: ContentBlock[];
  grouped?: boolean;
  openMenu: (e: React.MouseEvent | React.KeyboardEvent) => void;
  onPreview: (media: MediaSelection) => void;
  replyPreview?: string;
  receiptCount?: { seen: number; total: number; delivered: boolean };
  db: ReturnType<typeof useRuntime>["db"];
  accountKey: string | null;
  conversationId: string;
  userId?: string;
  readOnly?: boolean;
  sync: ReturnType<typeof useRuntime>["sync"];
}) {
  const { message, status, blocks, grouped } = props;
  const { media } = useRuntime();
  const hasVisualMedia = blocks.some(
    (b) =>
      b.type === "media" &&
      b.presentation !== "file" &&
      b.presentation !== "voice" &&
      (b.presentation === "image" ||
        b.presentation === "video" ||
        /^(image|video)\//.test(b.localMeta?.contentType ?? "")),
  );
  const hasPendingUpload = blocks.some(
    (b) => b.type === "media" && (!b.assetId || !!b.localUploadId),
  );
  const suppressFooterBadge =
    (hasVisualMedia &&
      (message.sendStatus === "uploading" ||
        message.sendStatus === "queued" ||
        message.sendStatus === "sending")) ||
    (hasPendingUpload && message.sendStatus === "failed");
  const footerStatus = suppressFooterBadge ? "" : status;
  const handleCancelUpload =
    message.isOutgoing && !message.serverId && props.db && props.accountKey && props.userId
      ? () => {
          void deleteMessage(props.db!, props.accountKey!, {
            conversationId: props.conversationId,
            localId: message.localId,
            authorId: props.userId!,
            media: media ?? undefined,
          });
        }
      : undefined;
  const handleRetryUpload =
    message.isOutgoing && !message.serverId && props.db && props.accountKey && media
      ? () => {
          void retryMessageMediaUploads(
            props.db!,
            props.accountKey!,
            media,
            message.localId,
          ).then((state) => {
            if (state === "flush") props.sync?.requestFlush();
          });
        }
      : undefined;
  const mentionedUsers = useProfiles(message.mentions ?? []);
  function resolveMention(handle: string) {
    const candidates = [...mentionedUsers.values()].filter(
      (user) =>
        "@" + (user.username?.trim() || user.email?.split("@")[0])?.toLowerCase() ===
        handle.toLowerCase(),
    );
    const user = candidates.length === 1 ? candidates[0] : undefined;
    return user ? () => useUiStore.getState().setMentionProfile(user.id) : undefined;
  }
  const resources = message.deletedAt
    ? []
    : blocks.filter((block) => block.type === "resource");
  const ticketsOnly =
    resources.length > 0 &&
    resources.length === blocks.length &&
    !message.forwardedFrom &&
    !message.replyToId;
  const [receiptOpen, setReceiptOpen] = useState(false);
  const press = useRef<
    { timer: ReturnType<typeof setTimeout>; x: number; y: number } | undefined
  >(undefined);
  const cancelPress = () => {
    if (press.current) clearTimeout(press.current.timer);
    press.current = undefined;
  };
  useEffect(() => cancelPress, []);
  const seen = props.receiptCount?.seen ?? 0;
  const read = seen > 0 || message.deliveryStatus === "read";
  const delivered =
    props.receiptCount?.delivered || message.deliveryStatus === "delivered";
  const receiptLabel = seen
    ? `Прочитали ${seen} из ${props.receiptCount?.total}`
    : read
      ? "Прочитано"
      : delivered
        ? "Доставлено"
        : "Принято сервером";
  const receipt =
    message.isOutgoing && message.sendStatus === "sent" ? (
      <button
        type="button"
        className={styles.receipt}
        aria-label={receiptLabel}
        title={receiptLabel}
        aria-expanded={seen ? receiptOpen : undefined}
        onClick={() => {
          if (seen) setReceiptOpen((open) => !open);
        }}
        disabled={!seen}
      >
        <Icon
          name={read || delivered ? "check-double" : "check"}
          context="status"
          className={read ? styles.checksRead : styles.checks}
        />
      </button>
    ) : message.isOutgoing &&
      message.sendStatus !== "sent" &&
      message.sendStatus !== "failed" ? (
      <span className={styles.receipt} aria-label="Отправляется" title="Отправляется">
        <Icon name="clock" context="status" className={styles.checks} />
      </span>
    ) : null;
  const attachments = resources.length ? (
    <div className={styles.ticketStack} role="group" aria-label="Прикреплённые заявки">
      {resources.map((block, index) => (
        <TicketCard
          key={index}
          uuid={block.resourceId}
          number={block.number}
          conversationId={props.conversationId}
        />
      ))}
    </div>
  ) : null;

  return (
    <div
      className={[
        styles.messageStack,
        resources.length ? styles.messageStackWithTickets : "",
      ].join(" ")}
      tabIndex={0}
      aria-keyshortcuts="Shift+F10"
      onContextMenu={props.openMenu}
      onPointerDown={(event) => {
        if (
          event.pointerType !== "touch" ||
          (event.target instanceof Element && event.target.closest("button, a"))
        )
          return;
        cancelPress();
        const target = event.currentTarget;
        const { clientX: x, clientY: y } = event;
        press.current = {
          x,
          y,
          timer: setTimeout(() => {
            cancelPress();
            target.dispatchEvent(
              new MouseEvent("contextmenu", {
                bubbles: true,
                cancelable: true,
                clientX: x,
                clientY: y,
              }),
            );
          }, 550),
        };
      }}
      onPointerMove={(event) => {
        const start = press.current;
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10)
          cancelPress();
      }}
      onPointerUp={cancelPress}
      onPointerCancel={cancelPress}
      onPointerLeave={cancelPress}
      onKeyDown={(event) => {
        if ((event.shiftKey && event.key === "F10") || event.key === "ContextMenu")
          props.openMenu(event);
      }}
    >
      {ticketsOnly && !message.isOutgoing && !grouped ? (
        <span className={styles.ticketSender}>
          {message.authorDisplayName ?? "Участник"}
        </span>
      ) : null}
      {ticketsOnly ? attachments : null}
      <div
        className={
          ticketsOnly
            ? styles.ticketOnlyMeta
            : [
                styles.bubble,
                "dio-message-text",
                message.isOutgoing ? styles.outgoing : styles.incoming,
                message.deletedAt ? styles.deleted : "",
                message.isPinned ? styles.pinned : "",
              ].join(" ")
        }
      >
        {!ticketsOnly && !message.isOutgoing && !message.deletedAt && !grouped ? (
          <span className={styles.author}>
            {message.authorDisplayName ?? "Участник"}
          </span>
        ) : null}
        {message.forwardedFrom && !message.deletedAt ? (
          <span className={styles.forwarded}>
            Переслано
            {message.forwardedFrom.text
              ? ` · ${maskSpoilers(message.forwardedFrom.text).slice(0, 80)}`
              : ""}
          </span>
        ) : null}
        {message.replyToId && !message.deletedAt ? (
          <button
            type="button"
            className={styles.reply}
            onClick={() =>
              useUiStore.getState().setMessageTarget({ id: message.replyToId! })
            }
          >
            {message.quoteText
              ? `«${message.quoteText}»`
              : maskSpoilers(
                  props.replyPreview ?? message.replyPreview ?? "К исходному сообщению",
                )}
          </button>
        ) : null}
        {!message.deletedAt ? (
          message.pollId ? (
            <PollCard
              key={message.pollId}
              id={message.pollId}
              conversationId={props.conversationId}
              userId={props.userId}
              readOnly={props.readOnly}
              question={message.content}
              onPreview={(assetId, file) =>
                props.onPreview({
                  ...file,
                  assetId,
                  messageId: message.serverId,
                  conversationId: props.conversationId,
                  authorName: message.isOutgoing
                    ? "Вы"
                    : (message.authorDisplayName ?? "Участник"),
                  sentAt: message.createdAt,
                })
              }
            />
          ) : (
            !ticketsOnly && (
              <MessageBody
                blocks={blocks}
                mention={resolveMention}
                messageFailed={message.sendStatus === "failed"}
                messageError={message.sendError}
                onCancelUpload={handleCancelUpload}
                onRetryUpload={handleRetryUpload}
                onPreview={(assetId, media) =>
                  props.onPreview({
                    ...media,
                    assetId,
                    messageId: message.serverId,
                    conversationId: props.conversationId,
                    authorName: message.isOutgoing
                      ? "Вы"
                      : (message.authorDisplayName ?? "Участник"),
                    sentAt: message.createdAt,
                  })
                }
              />
            )
          )
        ) : (
          <p className={styles.text}>Сообщение удалено</p>
        )}
        <div className={styles.footer}>
          {footerStatus ? (
            <Badge tone="neutral">{message.sendError ?? footerStatus}</Badge>
          ) : null}
          {message.reactions
            ? Object.entries(message.reactions).map(([emoji, users]) => {
                const mine = !!props.userId && users.includes(props.userId);
                const disabled = Boolean(props.readOnly && !mine);
                return (
                  <button
                    type="button"
                    key={emoji}
                    className={styles.reaction}
                    title={users.join(", ")}
                    disabled={disabled}
                    onClick={() => {
                      if (disabled || !props.db || !props.accountKey || !props.userId)
                        return;
                      void toggleReaction(props.db, props.accountKey, {
                        conversationId: props.conversationId,
                        localId: message.localId,
                        emoji,
                        userId: props.userId,
                      }).then(() => props.sync?.requestFlush());
                    }}
                  >
                    {emoji} {users.length}
                  </button>
                );
              })
            : null}
          <span className={styles.meta}>
            <time dateTime={new Date(message.createdAt).toISOString()}>
              {formatClock(message.createdAt)}
            </time>
            {receipt}
          </span>
        </div>
        {receiptOpen && seen ? (
          <p className={styles.receiptCount}>
            Прочитали {seen} из {props.receiptCount?.total}
          </p>
        ) : null}
      </div>
      {!ticketsOnly ? attachments : null}
    </div>
  );
}

function MessageBody({
  blocks,
  mention,
  messageFailed,
  messageError,
  onCancelUpload,
  onRetryUpload,
  onPreview,
}: {
  blocks: ContentBlock[];
  mention: (handle: string) => (() => void) | undefined;
  messageFailed?: boolean;
  messageError?: string;
  onCancelUpload?: () => void;
  onRetryUpload?: () => void;
  onPreview: (
    assetId: string,
    media: Pick<MediaSelection, "filename" | "contentType">,
  ) => void;
}) {
  const mediaBlocks = blocks.filter((block) => block.type === "media");
  const ordered = [...mediaBlocks, ...blocks.filter((block) => block.type !== "media")];
  const previewUrl = mediaBlocks.length
    ? null
    : firstLink(
        blocks
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("\n"),
      );
  return (
    <div className={styles.blockStack}>
      {ordered.map((block, index) => {
        if (block.type === "text") {
          return (
            <div key={`t-${index}`} className={styles.text}>
              <MessageFormatting
                text={block.text}
                mention={mention}
                openTicket={(number) => {
                  const resource = blocks.find(
                    (item) =>
                      item.type === "resource" &&
                      item.number?.toUpperCase() === number.toUpperCase(),
                  );
                  useUiStore
                    .getState()
                    .setContextResource(
                      number,
                      resource?.type === "resource" ? resource.resourceId : undefined,
                    );
                }}
              />
            </div>
          );
        }
        if (block.type === "media") {
          return (
            <MessageMedia
              key={`m-${block.localUploadId ?? block.assetId ?? index}`}
              assetId={block.assetId}
              presentation={block.presentation}
              localUploadId={block.localUploadId}
              localMeta={block.localMeta}
              messageFailed={messageFailed}
              messageError={messageError}
              onCancelUpload={onCancelUpload}
              onRetryUpload={onRetryUpload}
              onPreview={(media) => onPreview(block.assetId, media)}
            />
          );
        }
        if (block.type === "quote") {
          return (
            <blockquote key={`q-${index}`} className={styles.quoteBlock}>
              {block.text}
            </blockquote>
          );
        }
        return null;
      })}
      {previewUrl ? <LinkPreviewCard url={previewUrl} /> : null}
    </div>
  );
}
