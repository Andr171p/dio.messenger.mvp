import {
  conversationKey,
  editMessage,
  getInlineMediaPresentation,
  readMessageBlocks,
  parseComposerContent,
  toWireBlocks,
  savePendingMediaUpload,
  sendMessage,
  upsertDraft,
  type ContentBlock,
  type Draft,
  type LocalMediaMeta,
  type MediaPresentation,
} from "@dio/messenger-core";
import { Icon, IconButton } from "@dio/messenger-ui";
import { useLiveQuery } from "dexie-react-hooks";
import {
  type ClipboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useAuth } from "../../app/providers/AuthProvider.js";
import { useRuntime } from "../../app/providers/RuntimeProvider.js";
import { useConversationPolicy } from "../conversation/useConversationPolicy.js";
import { PollComposer } from "../polls/PollComposer.js";
import { useConversationMembers } from "../read/useConversationMembers.js";
import { AttachmentDialog, type FileDimensions } from "./AttachmentDialog.js";
import { MentionTicketPicker } from "./MentionTicketPicker.js";
import { ScheduleButton, type ScheduleRequest } from "./ScheduleDialog.js";
import { VoiceRecorder } from "./VoiceRecorder.js";
import { useUiStore } from "../../stores/uiStore.js";
import { maskSpoilers } from "../../widgets/MessageFormatting.js";
import styles from "./MessageComposer.module.css";

const formats = [
  ["Жирный", "**", "b"],
  ["Курсив", "*", "i"],
  ["Подчёркнутый", "__", "u"],
  ["Зачёркнутый", "~~", "x"],
  ["Скрытый текст", "||", "s"],
  ["Моноширинный", "\x60", "m"],
] as const;
type ComposerTool = "mention" | "ticket" | "emoji" | "attach" | "format";
type Attachments = NonNullable<Draft["attachments"]>;
const maxFiles = 10;

export function MessageComposer() {
  const conversationId = useUiStore((state) => state.selectedConversationId);
  const threadId = useUiStore((s) => s.selectedThreadId);
  const { accountKey } = useRuntime();
  if (!conversationId || !accountKey) return null;
  return (
    <ConversationComposer
      key={JSON.stringify([accountKey, conversationId, threadId])}
      conversationId={conversationId}
      threadId={threadId}
    />
  );
}

function ConversationComposer({
  conversationId,
  threadId,
}: {
  conversationId: string;
  threadId?: string;
}) {
  const { db, sync, accountKey, media, http } = useRuntime();
  const { data: policy } = useConversationPolicy(conversationId);
  const { session } = useAuth();
  const members = useConversationMembers(conversationId);
  const role = members.data?.find(
    (member) => member.principalId === session?.userId,
  )?.role;
  const canCreatePoll = !!role && role !== "guest";
  const [pollOpen, setPollOpen] = useState(false);
  const reply = useUiStore((s) => s.replyTarget);
  const clearReply = useUiStore((s) => s.setReplyTarget);
  const editingId = useUiStore((s) => s.editingMessageId);
  const setEditing = useUiStore((s) => s.setEditingMessageId);
  const [text, setText] = useState("");
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const [failedUpload, setFailedUpload] = useState<string | null>(null);
  const [attachmentDialogOpen, setAttachmentDialogOpen] = useState(false);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [pickerMode, setPickerMode] = useState<"mention" | "ticket" | null>(null);
  const [pickerQuery, setPickerQuery] = useState("");
  const [tool, setTool] = useState<ComposerTool | null>(null);
  const [focusPopupSearch, setFocusPopupSearch] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hoverOpened = useRef(false);
  const dismissedInlineCaret = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [draftText, setDraftText] = useState("");
  const [hydrated, setHydrated] = useState(false);
  const [attachments, setAttachments] = useState<Attachments>([]);
  const stagedJobs = useRef(new Map<File, string>());
  const pendingFiles = useRef<File[]>([]);
  const [stagedUploadIds, setStagedUploadIds] = useState<ReadonlyMap<File, string>>(
    () => new Map(),
  );
  const savedMedia = attachments.filter(({ block }) => block.type === "media");
  const otherAttachments = attachments.filter(({ block }) => block.type !== "media");
  const [mentions, setMentions] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const sendLock = useRef(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTyping = useRef(0);
  const reportVoiceRecording = useCallback(
    (active: boolean) => sync?.sendTyping(conversationId, active, "recording_audio"),
    [sync, conversationId],
  );

  const resizeInput = () => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const max = 5 * 22 + 18;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
  };

  useEffect(() => {
    resizeInput();
  }, [text]);

  const draft = useLiveQuery(async () => {
    if (!db || !accountKey || !conversationId) return null;
    const stored = await db.drafts.get(
      conversationKey(accountKey, conversationId, threadId),
    );
    if (!stored) return null;
    if (stored.draftReply || !stored.replyToId) return stored;
    const source = await db.messages.get(stored.replyToId);
    if (source?.conversationId !== conversationId) return stored;
    return {
      ...stored,
      draftReply: {
        localId: source.localId,
        serverId: source.serverId,
        preview: source.deletedAt ? "Сообщение удалено" : source.content,
      },
    };
  }, [db, accountKey, conversationId, threadId]);

  const liveReplyTarget = useLiveQuery(async () => {
    if (!db || !reply) return null;
    if (reply.localId) {
      const byLocal = await db.messages.get(reply.localId);
      if (byLocal) return byLocal;
    }
    if (reply.serverId && accountKey) {
      return (
        (await db.messages
          .where("serverId")
          .equals(reply.serverId)
          .filter((m) => m.accountKey === accountKey)
          .first()) ?? null
      );
    }
    return null;
  }, [db, accountKey, reply?.localId, reply?.serverId]);

  const replyTargetDeleted = Boolean(liveReplyTarget?.deletedAt);
  const effectiveReplyPreview = replyTargetDeleted
    ? "Сообщение удалено"
    : liveReplyTarget?.content || reply?.preview || undefined;
  const effectiveReplyQuote = replyTargetDeleted ? undefined : reply?.quoteText;

  const editingMessage = useLiveQuery(
    async () =>
      db && editingId ? ((await db.messages.get(editingId)) ?? null) : undefined,
    [db, editingId],
  );
  useEffect(() => {
    if (!editingId || editingMessage === undefined) return;
    if (!editingMessage || editingMessage.deletedAt) {
      setEditing(null);
      setText(draftText);
    }
  }, [editingId, editingMessage, setEditing, draftText]);

  const previousReply = useRef(reply);
  useEffect(() => {
    if (hydrated || draft === undefined || !db) return;
    setText(draft?.content ?? "");
    setDraftText(draft?.content ?? "");
    setAttachments(draft?.attachments ?? []);
    setMentions(draft?.mentionTokens ?? {});
    if (draft?.draftReply && !useUiStore.getState().replyTarget) {
      previousReply.current = draft.draftReply;
      clearReply(draft.draftReply);
    }
    setHydrated(true);
  }, [draft, hydrated, db, clearReply]);

  useLayoutEffect(() => {
    if (reply && reply !== previousReply.current)
      inputRef.current?.focus({ preventScroll: true });
    previousReply.current = reply;
  }, [reply]);

  useEffect(() => {
    if (!db || !accountKey || !hydrated || editingId || sending) return;
    void upsertDraft(
      db,
      accountKey,
      conversationId,
      draftText,
      reply?.localId,
      reply ?? undefined,
      attachments,
      mentions,
      threadId,
    ).catch(() => setSendError("Не удалось сохранить черновик"));
  }, [
    db,
    accountKey,
    conversationId,
    draftText,
    threadId,
    reply,
    editingId,
    hydrated,
    sending,
    attachments,
    mentions,
  ]);

  useEffect(() => {
    if (!editingId || !db) return;
    let cancelled = false;
    void db.messages.get(editingId).then((row) => {
      if (!cancelled && row) {
        setText(
          readMessageBlocks(row)
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("\n"),
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [editingId, db]);

  useEffect(() => {
    return () => {
      if (!typingTimer.current) return;
      clearTimeout(typingTimer.current);
      typingTimer.current = null;
      sync?.sendTyping(conversationId, false);
    };
  }, [conversationId, sync]);

  async function schedule(
    request: ScheduleRequest,
    blocks: ContentBlock[],
    mentionIds: string[] = [],
  ) {
    if (!db || !http) throw new Error("Нет подключения");
    const replyToId =
      reply?.serverId ??
      (reply?.localId ? (await db.messages.get(reply.localId))?.serverId : undefined);
    if (reply && !replyToId) throw new Error("Дождитесь отправки исходного сообщения");
    await http.request("/v1/conversations/" + conversationId + "/scheduled-messages", {
      method: "POST",
      json: {
        sendAt: request.sendAt,
        message: {
          clientMessageId: request.clientMessageId,
          blocks: toWireBlocks(blocks),
          threadId,
          replyToId,
          quoteText: reply?.quoteText,
          mentions: mentionIds,
        },
      },
    });
  }

  const onSend = async (
    items = attachments,
    later?: ScheduleRequest,
  ): Promise<boolean> => {
    if (!db || !accountKey || !session || !hydrated || sendLock.current) return false;
    if (!text.trim() && (!items.length || editingId)) return false;
    if (!attachmentDialogOpen) inputRef.current?.focus({ preventScroll: true });
    sendLock.current = true;
    setSending(true);
    setSendError(null);
    if (!editingId) {
      if (!later) {
        setText("");
        setDraftText("");
      }
      setPickerMode(null);
      if (typingTimer.current) {
        clearTimeout(typingTimer.current);
        typingTimer.current = null;
        sync?.sendTyping(conversationId, false);
      }
    }

    try {
      if (editingId) {
        await editMessage(db, accountKey, {
          conversationId,
          localId: editingId,
          content: text.trim(),
        });
        if (useUiStore.getState().editingMessageId === editingId) setEditing(null);
        setText(draftText);
        sync?.requestFlush();
        return true;
      }

      const usedMentions = new Set(
        text
          .match(/@[\p{L}\p{N}_.-]+/gu)
          ?.map((handle) => handle.replace(/[.-]+$/, "")),
      );
      const mentionIds = [
        ...new Set(
          Object.entries(mentions)
            .filter(([token]) => usedMentions.has(token))
            .map(([, id]) => id),
        ),
      ];
      if (later) {
        await schedule(
          later,
          [
            ...(text.trim() ? parseComposerContent(text.trim()) : []),
            ...items.map((item) => item.block),
          ],
          mentionIds,
        );
        setText("");
        setDraftText("");
        await db.drafts
          .delete(conversationKey(accountKey, conversationId, threadId))
          .catch(() => undefined);
      } else
        await sendMessage(db, accountKey, {
          conversationId,
          threadId,
          clearConversationDraft: true,
          content: text.trim(),
          authorId: session.userId,
          extraBlocks: items.map((attachment): ContentBlock => attachment.block),
          mentions: mentionIds,
          ...(reply
            ? {
                replyToLocalId: reply.localId,
                replyToId: reply.serverId,
                replyPreview: effectiveReplyPreview,
                quoteText: effectiveReplyQuote,
              }
            : {}),
        });
      setAttachments([]);
      setMentions({});
      if (
        useUiStore.getState().selectedConversationId === conversationId &&
        useUiStore.getState().selectedThreadId === threadId
      ) {
        clearReply(null);
      }
      sync?.requestFlush();
      return true;
    } catch {
      if (!editingId && !later) {
        const restore = (current: string) => (current ? text + "\n" + current : text);
        setText(restore);
        setDraftText(restore);
      }
      setSendError("Не удалось сохранить сообщение для отправки");
      return false;
    } finally {
      sendLock.current = false;
      setSending(false);
    }
  };

  useEffect(() => {
    const jobs = stagedJobs.current;
    return () => {
      for (const id of jobs.values()) {
        media?.cancel(id);
      }
      jobs.clear();
    };
  }, [media]);

  function onAttach(input: HTMLInputElement) {
    addFiles(Array.from(input.files ?? []));
    input.value = "";
  }

  function pasteFiles(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.files);
    if (addFiles(files)) event.preventDefault();
  }

  function addFiles(files: File[]) {
    if (!files.length) return false;
    // The hidden file input is already in the DOM while the draft is hydrating.
    // Queue those files instead of dropping them: WebKit can deliver the change
    // event before the composer becomes enabled.
    if (!hydrated || !media) {
      pendingFiles.current.push(...files);
      return true;
    }
    if (disabled || editingId || policy?.allowAttachments === false) return false;
    const limit = policy?.maxAttachmentBytes ?? Infinity;
    const available = Math.max(0, maxFiles - savedMedia.length - selectedFiles.length);
    const valid = files.filter((file) => file.size <= limit);
    setSelectionError(
      valid.length !== files.length
        ? "Размер одного или нескольких файлов превышает лимит беседы"
        : valid.length > available
          ? `К одному сообщению можно прикрепить до ${maxFiles} файлов`
          : null,
    );
    const added = valid.slice(0, available);
    for (const file of added) {
      const id = crypto.randomUUID();
      stagedJobs.current.set(file, id);
      void media.enqueue(file, conversationId, {
        id,
        staged: true,
        threadId,
        presentation: getInlineMediaPresentation(file.type),
      });
    }
    setStagedUploadIds(new Map(stagedJobs.current));
    setSelectedFiles((current) => [...current, ...added]);
    closeTools();
    setAttachmentDialogOpen(true);
    return true;
  }

  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;
  useEffect(() => {
    if (!hydrated || !media || pendingFiles.current.length === 0) return;
    const queued = pendingFiles.current;
    pendingFiles.current = [];
    addFilesRef.current(queued);
  }, [hydrated, media]);

  function closeAttachmentDialog() {
    setAttachmentDialogOpen(false);
    setSelectedFiles([]);
    setSelectionError(null);
    setStagedUploadIds(new Map());
    pendingFiles.current = [];
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  }

  function cancelAttachmentDialog() {
    for (const id of stagedJobs.current.values()) {
      media?.cancel(id);
    }
    stagedJobs.current.clear();
    closeAttachmentDialog();
  }

  async function scheduleAttachments(asDocument: boolean, request: ScheduleRequest) {
    if (!media || policy?.allowAttachments === false) return false;
    const files: Attachments = [];
    for (const file of selectedFiles) {
      const id = stagedJobs.current.get(file);
      const job = id ? media.getJob(id) : undefined;
      if (job?.status !== "ready" || !job.assetId) return false;
      files.push({
        label: file.name,
        block: {
          type: "media",
          assetId: job.assetId,
          presentation: asDocument ? "file" : getInlineMediaPresentation(file.type),
        },
      });
    }
    if (!(await onSend([...attachments, ...files], request))) return false;
    for (const id of stagedJobs.current.values()) media.dismiss(id);
    stagedJobs.current.clear();
    closeAttachmentDialog();
    return true;
  }

  async function onSendAttachments({
    asDocument,
    dimensions,
  }: {
    asDocument: boolean;
    dimensions: ReadonlyMap<File, FileDimensions>;
  }): Promise<boolean> {
    if (
      !db ||
      !accountKey ||
      !session ||
      !hydrated ||
      !media ||
      sendLock.current ||
      policy?.allowAttachments === false
    ) {
      return false;
    }
    const filesToSend = [...selectedFiles];
    const savedToSend = [...savedMedia];
    const otherToSend = [...otherAttachments];
    if (!filesToSend.length && !savedToSend.length) return false;

    const captionText = text.trim();
    const currentMentions = mentions;
    const currentReply = reply;
    const fileJobIds = new Map<File, string>();
    for (const file of filesToSend) {
      const id = stagedJobs.current.get(file) ?? crypto.randomUUID();
      stagedJobs.current.delete(file);
      fileJobIds.set(file, id);
    }
    // Отменяем любые оставшиеся staged-загрузки, если они не вошли в отправку.
    for (const orphanId of stagedJobs.current.values()) {
      media.cancel(orphanId);
    }
    stagedJobs.current.clear();

    sendLock.current = true;
    setSending(true);
    setSendError(null);
    setText("");
    setDraftText("");
    setPickerMode(null);
    if (typingTimer.current) {
      clearTimeout(typingTimer.current);
      typingTimer.current = null;
      sync?.sendTyping(conversationId, false);
    }
    // Мгновенно закрываем модалку — пользователь сразу возвращается к чату.
    closeAttachmentDialog();

    const clientMessageId = crypto.randomUUID();
    const pendingEntries: Array<{
      id: string;
      file: File;
      presentation?: MediaPresentation;
      localMeta: LocalMediaMeta;
      hadJob: boolean;
    }> = [];
    const readyJobIdsToDismiss: string[] = [];
    const fileBlocks: ContentBlock[] = filesToSend.map((file) => {
      const id = fileJobIds.get(file)!;
      const presentation: MediaPresentation | undefined = asDocument
        ? "file"
        : getInlineMediaPresentation(file.type);
      const dim = !asDocument ? dimensions.get(file) : undefined;
      const localMeta: LocalMediaMeta = {
        filename: file.name,
        contentType: file.type || "application/octet-stream",
        size: file.size,
        ...(dim ? { width: dim.width, height: dim.height } : {}),
      };
      const existingJob = media.getJob(id);
      if (existingJob?.status === "ready" && existingJob.assetId) {
        media.attachToMessage(id, { clientMessageId, presentation, localMeta });
        readyJobIdsToDismiss.push(id);
        return {
          type: "media",
          assetId: existingJob.assetId,
          ...(presentation ? { presentation } : {}),
          localMeta,
        };
      }
      pendingEntries.push({
        id,
        file,
        presentation,
        localMeta,
        hadJob: !!existingJob,
      });
      return {
        type: "media",
        assetId: "",
        localUploadId: id,
        ...(presentation ? { presentation } : {}),
        localMeta,
      };
    });

    try {
      const usedMentions = new Set(
        captionText
          .match(/@[\p{L}\p{N}_.-]+/gu)
          ?.map((handle) => handle.replace(/[.-]+$/, "")),
      );
      await sendMessage(db, accountKey, {
        clientMessageId,
        conversationId,
        threadId,
        clearConversationDraft: true,
        content: captionText,
        authorId: session.userId,
        extraBlocks: [
          ...savedToSend.map((item) => item.block),
          ...fileBlocks,
          ...otherToSend.map((item) => item.block),
        ],
        mentions: [
          ...new Set(
            Object.entries(currentMentions)
              .filter(([token]) => usedMentions.has(token))
              .map(([, id]) => id),
          ),
        ],
        ...(currentReply
          ? {
              replyToLocalId: currentReply.localId,
              replyToId: currentReply.serverId,
              replyPreview: replyTargetDeleted
                ? "Сообщение удалено"
                : liveReplyTarget?.content || currentReply.preview || undefined,
              quoteText: replyTargetDeleted ? undefined : currentReply.quoteText,
            }
          : {}),
      });

      setAttachments([]);
      setMentions({});
      if (
        useUiStore.getState().selectedConversationId === conversationId &&
        useUiStore.getState().selectedThreadId === threadId
      ) {
        clearReply(null);
      }

      for (const readyId of readyJobIdsToDismiss) {
        media.dismiss(readyId);
      }

      if (pendingEntries.length === 0) {
        sync?.requestFlush();
      } else {
        await Promise.all(
          pendingEntries.map((entry) =>
            savePendingMediaUpload(db, accountKey, {
              id: entry.id,
              conversationId,
              threadId,
              clientMessageId,
              blob: entry.file,
              contentType: entry.file.type || "application/octet-stream",
              filename: entry.file.name,
              presentation: entry.presentation,
              localMeta: entry.localMeta,
            }),
          ),
        );
        for (const entry of pendingEntries) {
          if (entry.hadJob && media.getJob(entry.id)) {
            media.attachToMessage(entry.id, {
              clientMessageId,
              presentation: entry.presentation,
              localMeta: entry.localMeta,
            });
          } else {
            await media.enqueue(entry.file, conversationId, {
              id: entry.id,
              clientMessageId,
              sendAsMessage: true,
              threadId,
              presentation: entry.presentation,
              localMeta: entry.localMeta,
            });
          }
        }
      }
      return true;
    } catch {
      const restore = (current: string) =>
        current ? captionText + "\n" + current : captionText;
      if (captionText) {
        setText(restore);
        setDraftText(restore);
      }
      for (const entry of pendingEntries) {
        media.cancel(entry.id);
      }
      setSendError("Не удалось сохранить сообщение для отправки");
      return false;
    } finally {
      sendLock.current = false;
      setSending(false);
    }
  }

  const onVoiceRecording = async (
    file: File,
    meta?: { durationMs: number; waveform: number[] },
    later?: ScheduleRequest,
  ) => {
    if (
      !db ||
      !accountKey ||
      !media ||
      !session ||
      policy?.allowAttachments === false
    ) {
      throw new Error("Голосовое сообщение недоступно в этой беседе.");
    }
    const clientMessageId = crypto.randomUUID();
    const localUploadId = crypto.randomUUID();
    const currentReply = reply;
    const localMeta: LocalMediaMeta = {
      filename: file.name,
      contentType: file.type || "audio/webm",
      size: file.size,
      ...(meta ? { durationMs: meta.durationMs, waveform: meta.waveform } : {}),
    };
    if (later) {
      const id = await media.enqueue(file, conversationId, {
        staged: true,
        threadId,
        presentation: "voice",
        localMeta,
      });
      try {
        const assetId = await new Promise<string>((resolve, reject) => {
          const check = () => {
            const job = media.getJob(id);
            if (job?.status === "ready" && job.assetId) {
              stop();
              resolve(job.assetId);
            }
            if (!job || job.status === "failed") {
              stop();
              reject(new Error("Не удалось загрузить запись"));
            }
          };
          const stop = media.subscribe(check);
          check();
        });
        await schedule(later, [{ type: "media", assetId, presentation: "voice" }]);
        if (
          useUiStore.getState().selectedConversationId === conversationId &&
          useUiStore.getState().selectedThreadId === threadId
        )
          clearReply(null);
      } finally {
        media.dismiss(id);
      }
      return;
    }
    try {
      await sendMessage(db, accountKey, {
        clientMessageId,
        conversationId,
        threadId,
        clearConversationDraft: false,
        content: "",
        authorId: session.userId,
        extraBlocks: [
          {
            type: "media",
            assetId: "",
            localUploadId,
            presentation: "voice",
            localMeta,
          },
        ],
        ...(currentReply
          ? {
              replyToLocalId: currentReply.localId,
              replyToId: currentReply.serverId,
              replyPreview: replyTargetDeleted
                ? "Сообщение удалено"
                : liveReplyTarget?.content || currentReply.preview || undefined,
              quoteText: replyTargetDeleted ? undefined : currentReply.quoteText,
            }
          : {}),
      });
    } catch {
      throw new Error("Не удалось сохранить голосовое для отправки.");
    }
    if (currentReply && useUiStore.getState().replyTarget === currentReply) {
      clearReply(null);
    }
    await savePendingMediaUpload(db, accountKey, {
      id: localUploadId,
      conversationId,
      threadId,
      clientMessageId,
      blob: file,
      contentType: file.type || "audio/webm",
      filename: file.name,
      presentation: "voice",
      localMeta,
    });
    await media.enqueue(file, conversationId, {
      id: localUploadId,
      clientMessageId,
      presentation: "voice",
      localMeta,
      threadId,
      sendAsMessage: true,
    });
  };

  useEffect(() => {
    if (!media || !hydrated || editingId || sending || attachmentDialogOpen) return;
    const updateJobs = () => {
      for (const job of media.getJobs()) {
        if (job.conversationId !== conversationId || job.threadId !== threadId)
          continue;
        if (job.staged || job.sendAsMessage || job.clientMessageId) continue;
        if (job.status === "ready" && job.assetId) {
          const assetId = job.assetId;
          media.dismiss(job.id);
          const block = job.presentation
            ? { type: "media" as const, assetId, presentation: job.presentation }
            : { type: "media" as const, assetId };
          setAttachments((items) =>
            items.some(
              ({ block }) => block.type === "media" && block.assetId === assetId,
            )
              ? items
              : [...items, { label: job.file.name, block }],
          );
          setUploadNote(null);
          setFailedUpload((current) => (current === job.id ? null : current));
        } else if (job.status === "failed") {
          setUploadNote(job.error ?? "Ошибка загрузки");
          setFailedUpload(job.retryable ? job.id : null);
        } else if (job.status === "scanning" || job.status === "completing") {
          setUploadNote(`Проверка файла ${job.file.name}…`);
        } else if (job.status === "uploading") {
          setUploadNote(`Загрузка ${job.file.name}…`);
        }
      }
    };
    updateJobs();
    return media.subscribe(updateJobs);
  }, [
    media,
    conversationId,
    threadId,
    hydrated,
    editingId,
    sending,
    attachmentDialogOpen,
  ]);

  function updateText(value: string) {
    setText(value);
    if (!editingId) setDraftText(value);
    if (!sync || editingId) return;
    if (typingTimer.current) clearTimeout(typingTimer.current);
    if (!value.trim()) {
      if (typingTimer.current) sync.sendTyping(conversationId, false);
      typingTimer.current = null;
      return;
    }
    if (!typingTimer.current || Date.now() - lastTyping.current >= 3_000) {
      lastTyping.current = Date.now();
      sync.sendTyping(conversationId, true);
    }
    typingTimer.current = setTimeout(() => {
      typingTimer.current = null;
      sync.sendTyping(conversationId, false);
    }, 2_500);
  }

  function closeTools() {
    clearTimeout(closeTimer.current);
    setPickerMode(null);
    setTool(null);
    setFocusPopupSearch(false);
  }

  function syncInlinePicker(el: HTMLTextAreaElement) {
    if (tool) return;
    if (editingId || el.selectionStart !== el.selectionEnd) {
      setPickerQuery("");
      setPickerMode(null);
      return;
    }
    if (dismissedInlineCaret.current === el.selectionStart) {
      return;
    }
    dismissedInlineCaret.current = null;
    const before = el.value.slice(0, el.selectionStart);
    if (/(?:^|\s)@[\p{L}\p{N}_.-]*$/u.test(before)) {
      setPickerQuery(before);
      setPickerMode("mention");
    } else if (/(?:^|\s)#[\p{L}\p{N}_-]*$/u.test(before)) {
      setPickerQuery(before);
      setPickerMode("ticket");
    } else {
      setPickerQuery("");
      setPickerMode(null);
    }
  }

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target))
        closeTools();
    };
    document.addEventListener("pointerdown", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      clearTimeout(closeTimer.current);
    };
  }, []);

  function openTool(next: ComposerTool, hover: boolean) {
    clearTimeout(closeTimer.current);
    hoverOpened.current = hover;
    setFocusPopupSearch(!hover);
    setTool(next);
    setPickerMode(next === "mention" || next === "ticket" ? next : null);
  }

  function activateTool(next: ComposerTool, event: React.MouseEvent) {
    openTool(next, false);
    if (next === "mention" || next === "ticket" || event.detail === 0) {
      const selector =
        next === "mention" || next === "ticket"
          ? "[data-composer-popup] input"
          : "[data-composer-popup] input, [data-composer-popup] button";
      rootRef.current
        ?.querySelector<HTMLElement>(selector)
        ?.focus({ preventScroll: true });
      requestAnimationFrame(() =>
        rootRef.current
          ?.querySelector<HTMLElement>(selector)
          ?.focus({ preventScroll: true }),
      );
    }
  }

  function scheduleClose(event: React.PointerEvent) {
    if (event.pointerType !== "mouse" || !hoverOpened.current) return;
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(closeTools, 180);
  }

  const popupHover = {
    "data-composer-popup": true,
    onPointerEnter: () => clearTimeout(closeTimer.current),
    onPointerLeave: scheduleClose,
  };

  function hoverTool(next: ComposerTool, disabled = false) {
    return {
      onPointerEnter: (event: React.PointerEvent) => {
        if (event.pointerType === "mouse" && !disabled) openTool(next, true);
      },
      onPointerLeave: scheduleClose,
    };
  }

  function replaceSelection(
    value: string,
    suffix?: RegExp,
    after = "",
    select = false,
  ) {
    const input = inputRef.current;
    const end = input?.selectionEnd ?? text.length;
    let start = input?.selectionStart ?? end;
    if (suffix) start -= suffix.exec(text.slice(0, start))?.[0].length ?? 0;
    const body = select ? text.slice(start, end) : "";
    updateText(text.slice(0, start) + value + body + after + text.slice(end));
    requestAnimationFrame(() => {
      input?.focus({ preventScroll: true });
      input?.setSelectionRange(
        start + value.length,
        start + value.length + body.length,
      );
    });
  }

  function chooseFile(accept = "") {
    closeTools();
    if (!fileInputRef.current) return;
    fileInputRef.current.accept = accept;
    fileInputRef.current.click();
  }

  function sendFromComposer() {
    if (
      savedMedia.length &&
      !editingId &&
      media &&
      policy?.allowAttachments !== false
    ) {
      closeTools();
      setAttachmentDialogOpen(true);
    } else {
      void onSend();
    }
  }

  const disabled = !hydrated || sending;
  const attachDisabled =
    disabled || !!editingId || (!canCreatePoll && policy?.allowAttachments === false);

  return (
    <div
      className={styles.root}
      ref={rootRef}
      onPointerEnter={() => clearTimeout(closeTimer.current)}
      onPointerLeave={scheduleClose}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && !event.currentTarget.contains(next)) closeTools();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && (tool || pickerMode)) {
          event.preventDefault();
          event.stopPropagation();
          if (!tool && pickerMode) {
            dismissedInlineCaret.current = inputRef.current?.selectionStart ?? null;
          }
          closeTools();
          inputRef.current?.focus({ preventScroll: true });
        }
      }}
    >
      {reply ? (
        <div className={styles.replyBar}>
          <Icon name="reply" size={16} />
          <span className={styles.replyText}>
            {replyTargetDeleted
              ? "Сообщение удалено"
              : reply.quoteText
                ? `«${reply.quoteText}»`
                : maskSpoilers((effectiveReplyPreview ?? "").trim()) ||
                  "К исходному сообщению"}
          </span>
          <IconButton
            icon="close"
            size="sm"
            label={reply.quoteText ? "Отменить цитирование" : "Отменить ответ"}
            onClick={() => {
              clearReply(null);
              inputRef.current?.focus({ preventScroll: true });
            }}
          />
        </div>
      ) : null}
      {editingId ? (
        <div className={styles.editBar}>
          <Icon name="edit" size={14} /> Редактирование
          <button
            type="button"
            onClick={() => {
              setEditing(null);
              setText(draftText);
            }}
          >
            Отмена
          </button>
        </div>
      ) : null}
      {pickerMode ? (
        <div className={styles.pickerPopup} {...popupHover}>
          <MentionTicketPicker
            key={pickerMode}
            mode={pickerMode}
            conversationId={conversationId}
            http={http}
            query={tool ? "" : pickerQuery}
            showSearch={!!tool}
            autoFocusSearch={!!tool && focusPopupSearch}
            onPick={(token, id) => {
              if (pickerMode === "mention") {
                const input = inputRef.current;
                const selEnd = input?.selectionEnd ?? text.length;
                let selStart = input?.selectionStart ?? selEnd;
                if (!tool) {
                  selStart -=
                    /@[\p{L}\p{N}_.-]*$/u.exec(text.slice(0, selStart))?.[0].length ??
                    0;
                }
                const remainingText =
                  text.slice(0, selStart) + " " + text.slice(selEnd);
                const activeMentions = new Set(
                  remainingText
                    .match(/@[\p{L}\p{N}_.-]+/gu)
                    ?.map((h) => h.replace(/[.-]+$/, "").toLowerCase()),
                );
                // Email-derived handles can coincide across domains. Never silently
                // replace the first mention's recipient when picking the second.
                const collision = Object.entries(mentions).some(
                  ([handle, recipient]) =>
                    recipient !== id &&
                    activeMentions.has(handle.toLowerCase()) &&
                    handle.toLowerCase() === token.toLowerCase(),
                );
                const handle = collision ? token + "-" + id.slice(0, 8) : token;
                if (!tool) {
                  replaceSelection(handle + " ", /@[\p{L}\p{N}_.-]*$/u);
                } else {
                  const caret = input?.selectionStart ?? text.length;
                  const prefix = caret > 0 && !/\s/u.test(text[caret - 1]!) ? " " : "";
                  replaceSelection(prefix + handle + " ");
                }
                setMentions((current) => ({ ...current, [handle]: id }));
              } else {
                if (!tool) replaceSelection("", /#[\p{L}\p{N}_-]*$/u);
                setAttachments((items) =>
                  items.some(
                    ({ block }) => block.type === "resource" && block.resourceId === id,
                  )
                    ? items
                    : [
                        ...items,
                        {
                          label: token,
                          block: {
                            type: "resource",
                            provider: "dio-desk",
                            resourceType: "ticket",
                            resourceId: id,
                            number: token.slice(1),
                          },
                        },
                      ],
                );
              }
              closeTools();
            }}
            onClose={closeTools}
          />
        </div>
      ) : null}
      {!editingId
        ? otherAttachments.map((attachment, index) => (
            <button
              key={index}
              type="button"
              className={styles.attachment}
              aria-label={`Убрать ${attachment.label}`}
              onClick={() =>
                setAttachments((items) => items.filter((item) => item !== attachment))
              }
            >
              {attachment.label} ×
            </button>
          ))
        : null}
      <VoiceRecorder
        onStart={() => {
          closeTools();
          if (typingTimer.current) {
            clearTimeout(typingTimer.current);
            typingTimer.current = null;
            sync?.sendTyping(conversationId, false);
          }
        }}
        onRecording={reportVoiceRecording}
        onSubmit={onVoiceRecording}
        maxBytes={policy?.maxAttachmentBytes ?? 50 * 1024 * 1024}
        disabled={attachDisabled || !media}
        idleSend={
          text.trim() || attachments.length || editingId ? (
            <div className={styles.sendSlot}>
              {!editingId && (
                <ScheduleButton
                  disabled={disabled}
                  onSchedule={(request) => onSend(attachments, request)}
                />
              )}
              <IconButton
                label="Отправить"
                onMouseDown={(event) => event.preventDefault()}
                icon="send"
                variant="send"
                iconSize={18}
                onClick={sendFromComposer}
                disabled={
                  disabled || (!text.trim() && (!attachments.length || !!editingId))
                }
              />
            </div>
          ) : null
        }
      >
        <div className={styles.composerRow}>
          <input
            ref={fileInputRef}
            type="file"
            hidden
            multiple
            disabled={attachDisabled}
            onChange={(event) => onAttach(event.currentTarget)}
          />
          <span {...hoverTool("attach", attachDisabled)}>
            <IconButton
              label={
                !canCreatePoll && policy?.allowAttachments === false
                  ? "Вложения запрещены правилами беседы"
                  : "Вложение"
              }
              icon="attach"
              size="sm"
              iconSize={20}
              disabled={attachDisabled}
              aria-expanded={tool === "attach"}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown") return;
                event.preventDefault();
                openTool("attach", false);
                requestAnimationFrame(() =>
                  rootRef.current
                    ?.querySelector<HTMLButtonElement>("[data-composer-popup] button")
                    ?.focus({ preventScroll: true }),
                );
              }}
              onClick={() => openTool("attach", false)}
            />
          </span>
          {!editingId && savedMedia.length > 0 ? (
            <button
              type="button"
              className={styles.savedMedia}
              aria-label={`Вложения · ${savedMedia.length}`}
              disabled={attachDisabled}
              onClick={() => {
                closeTools();
                setAttachmentDialogOpen(true);
              }}
            >
              <Icon name="file" size={15} />
              <span>Вложения · {savedMedia.length}</span>
            </button>
          ) : null}
          <textarea
            ref={inputRef}
            className={[styles.input, "dio-scroll"].join(" ")}
            value={text}
            rows={1}
            disabled={!hydrated}
            readOnly={sending && !!editingId}
            aria-label="Текст сообщения"
            placeholder="Написать сообщение…"
            onPaste={pasteFiles}
            onChange={(e) => {
              const value = e.target.value;
              updateText(value);
              dismissedInlineCaret.current = null;
              setTool(null);
              setFocusPopupSearch(false);
              hoverOpened.current = false;
              syncInlinePicker(e.currentTarget);
            }}
            onClick={(e) => syncInlinePicker(e.currentTarget)}
            onSelect={(e) => syncInlinePicker(e.currentTarget)}
            onKeyUp={(e) => {
              if (
                e.key === "Escape" ||
                e.key === "Enter" ||
                (pickerMode && (e.key === "ArrowDown" || e.key === "ArrowUp"))
              ) {
                return;
              }
              syncInlinePicker(e.currentTarget);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if ((e.ctrlKey || e.metaKey) && !e.altKey) {
                const key = e.key.toLowerCase();
                const format = formats.find(
                  ([, , shortcut]) =>
                    shortcut === key && e.shiftKey === ["x", "s", "m"].includes(key),
                );
                if (format) {
                  e.preventDefault();
                  closeTools();
                  replaceSelection(format[1], undefined, format[1], true);
                  return;
                }
              }
              if (
                pickerMode &&
                (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Escape")
              ) {
                return;
              }
              if (e.key === "Enter" && !e.shiftKey && !pickerMode) {
                e.preventDefault();
                sendFromComposer();
              }
            }}
          />
          <div className={styles.toolsTrailing}>
            <span {...hoverTool("format", disabled)}>
              <button
                type="button"
                className={styles.formatButton}
                aria-label="Форматирование"
                aria-expanded={tool === "format"}
                disabled={disabled}
                onClick={(event) => activateTool("format", event)}
              >
                Aa
              </button>
            </span>
            <span {...hoverTool("emoji", disabled)}>
              <IconButton
                label="Эмодзи"
                icon="emoji"
                size="sm"
                iconSize={20}
                aria-expanded={tool === "emoji"}
                onClick={(event) => activateTool("emoji", event)}
                disabled={!hydrated || sending}
              />
            </span>
            <span {...hoverTool("mention", disabled || !!editingId)}>
              <IconButton
                label="Упомянуть участника"
                icon="mention"
                size="sm"
                iconSize={20}
                disabled={!hydrated || sending || !!editingId}
                aria-expanded={tool === "mention"}
                onClick={(event) => activateTool("mention", event)}
              />
            </span>
            <span {...hoverTool("ticket", disabled || !!editingId)}>
              <IconButton
                label="Заявка"
                icon="hash"
                size="sm"
                iconSize={20}
                disabled={!hydrated || sending || !!editingId}
                aria-expanded={tool === "ticket"}
                onClick={(event) => activateTool("ticket", event)}
              />
            </span>
          </div>
        </div>
      </VoiceRecorder>
      {tool === "emoji" ? (
        <div
          className={styles.emojiPicker}
          role="group"
          aria-label="Выбрать эмодзи"
          {...popupHover}
        >
          {["😊", "👍", "❤️", "🎉", "👀", "🤝", "✅", "🔥"].map((emoji) => (
            <button
              type="button"
              key={emoji}
              onClick={() => {
                replaceSelection(emoji);
                closeTools();
              }}
            >
              {emoji}
            </button>
          ))}
        </div>
      ) : null}
      {tool === "attach" ? (
        <div
          className={styles.filePicker}
          role="group"
          aria-label="Тип вложения"
          {...popupHover}
        >
          {policy?.allowAttachments !== false &&
            [
              ["Документ", ".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.zip"],
              ["Фото или видео", "image/*,video/*"],
              ["Статья", ".md,.txt,.pdf"],
              ["Музыка", "audio/*"],
            ].map(([label, accept]) => (
              <button type="button" key={label} onClick={() => chooseFile(accept)}>
                {label}
              </button>
            ))}
          {canCreatePoll && (
            <button
              type="button"
              onClick={() => {
                closeTools();
                setPollOpen(true);
              }}
            >
              Опрос
            </button>
          )}
        </div>
      ) : null}
      {tool === "format" ? (
        <div
          className={styles.formatPicker}
          role="group"
          aria-label="Формат текста"
          {...popupHover}
        >
          {formats.map(([label, delimiter]) => (
            <button
              type="button"
              key={label}
              onClick={() => {
                replaceSelection(delimiter, undefined, delimiter, true);
                closeTools();
              }}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}
      {uploadNote ? (
        <p className={styles.note} role="status">
          {uploadNote}{" "}
          {failedUpload ? (
            <button
              type="button"
              onClick={() => {
                media?.retry(failedUpload);
                setFailedUpload(null);
                setUploadNote("Повторная загрузка…");
              }}
            >
              Повторить
            </button>
          ) : null}
        </p>
      ) : null}
      {sendError ? (
        <p role="alert" className={styles.note}>
          {sendError}
        </p>
      ) : null}
      {attachmentDialogOpen && media ? (
        <AttachmentDialog
          media={media}
          files={selectedFiles}
          stagedUploadIds={stagedUploadIds}
          saved={savedMedia}
          caption={text}
          selectionError={selectionError}
          onCaptionChange={updateText}
          onFileSelection={onAttach}
          onPaste={pasteFiles}
          onRemoveFile={(file) => {
            const jobId = stagedJobs.current.get(file);
            if (jobId) {
              stagedJobs.current.delete(file);
              media.cancel(jobId);
              setStagedUploadIds(new Map(stagedJobs.current));
            }
            setSelectedFiles((current) => current.filter((item) => item !== file));
            setSelectionError(null);
          }}
          onRemoveSaved={(attachment) =>
            setAttachments((items) => items.filter((item) => item !== attachment))
          }
          onCancel={cancelAttachmentDialog}
          onSchedule={scheduleAttachments}
          onSend={onSendAttachments}
        />
      ) : null}
      {pollOpen && (
        <PollComposer
          conversationId={conversationId}
          threadId={threadId}
          onClose={() => setPollOpen(false)}
        />
      )}
    </div>
  );
}
