import {
  mentionHandle,
  useProfiles,
  userLabel,
} from "../features/conversation/profiles.js";
import {
  deleteMessage,
  readMessageBlocks,
  retryMessageMediaUploads,
  toggleReaction,
  type ContentBlock,
  type LocalMessage,
} from "@dio/messenger-core";
import { Badge, Icon } from "@dio/messenger-ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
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

export const MessageBubble = memo(function MessageBubble(props: {
  message: LocalMessage;
  authorDisplayName?: string;
  status: string;
  grouped?: boolean;
  onOpenMenu: (e: React.MouseEvent | React.KeyboardEvent, message: LocalMessage) => void;
  onPreview: (media: MediaSelection) => void;
  replyPreview?: string;
  replyTargetDeleted?: boolean;
  receiptCount?: { seen: number; total: number; delivered: boolean };
  db: ReturnType<typeof useRuntime>["db"];
  accountKey: string | null;
  conversationId: string;
  userId?: string;
  readOnly?: boolean;
  sync: ReturnType<typeof useRuntime>["sync"];
}) {
  const { message, status, grouped, onOpenMenu, onPreview } = props;
  const authorDisplayName = props.authorDisplayName ?? message.authorDisplayName;
  const { content, contentBlocks, deletedAt } = message;
  const blocks = useMemo(
    () => (deletedAt ? [] : readMessageBlocks({ content, contentBlocks })),
    [contentBlocks, content, deletedAt],
  );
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
    message.isOutgoing &&
    !message.serverId &&
    props.db &&
    props.accountKey &&
    props.userId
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
  const originalAuthorId = message.forwardedFrom?.authorId;
  const mentionedUsers = useProfiles([...(message.mentions ?? []), originalAuthorId]);
  const originalAuthor = originalAuthorId && mentionedUsers.get(originalAuthorId);
  function resolveMention(handle: string) {
    const candidates = [...mentionedUsers.values()].filter((user) => {
      if (!message.mentions?.includes(user.id)) return false;
      const base = "@" + mentionHandle(user).toLowerCase();
      const qualified = base + "-" + user.id.slice(0, 8);
      if (handle.toLowerCase() === qualified) return true;
      return (
        handle.toLowerCase() === base &&
        !message.content.toLowerCase().includes(qualified)
      );
    });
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
  const suppressClickRef = useRef(false);
  const cancelPress = () => {
    if (press.current) clearTimeout(press.current.timer);
    press.current = undefined;
  };
  useEffect(() => cancelPress, []);
  const handlePreviewMedia = useCallback(
    (
      file: Pick<MediaSelection, "filename" | "contentType">,
      assetId: string,
    ) => {
      onPreview({
        ...file,
        assetId,
        messageId: message.serverId,
        conversationId: props.conversationId,
        authorName: message.isOutgoing ? "Вы" : (authorDisplayName ?? "Участник"),
        sentAt: message.createdAt,
      });
    },
    [
      onPreview,
      message.serverId,
      message.isOutgoing,
      message.createdAt,
      props.conversationId,
      authorDisplayName,
    ],
  );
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
      onContextMenu={(event) => onOpenMenu(event, message)}
      onClickCapture={(event) => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false;
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onPointerDown={(event) => {
        suppressClickRef.current = false;
        if (
          event.pointerType !== "touch" ||
          !event.isPrimary ||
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
            suppressClickRef.current = true;
            window.getSelection()?.removeAllRanges();
            target.dispatchEvent(
              new MouseEvent("contextmenu", {
                bubbles: true,
                cancelable: true,
                clientX: x,
                clientY: y,
              }),
            );
          }, 480),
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
          onOpenMenu(event, message);
      }}
    >
      {ticketsOnly && !message.isOutgoing && !grouped ? (
        <span className={styles.ticketSender}>
          {authorDisplayName ?? "Участник"}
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
            {authorDisplayName ?? "Участник"}
          </span>
        ) : null}
        {message.forwardedFrom && !message.deletedAt ? (
          <span className={styles.forwarded}>
            {originalAuthor
              ? `Переслано от: ${userLabel(originalAuthor)}`
              : "Переслано"}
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
            {props.replyTargetDeleted
              ? "Сообщение удалено"
              : message.quoteText
                ? `«${message.quoteText}»`
                : maskSpoilers(
                    (props.replyPreview || message.replyPreview || "").trim(),
                  ) || "К исходному сообщению"}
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
              onPreview={(assetId, file) => handlePreviewMedia(file, assetId)}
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
                onPreview={handlePreviewMedia}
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
});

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
    media: Pick<MediaSelection, "filename" | "contentType">,
    assetId: string,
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
              onPreview={onPreview}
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
