import { HttpError } from "@dio/messenger-core";
import { Avatar, Button } from "@dio/messenger-ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useAuth } from "../app/providers/AuthProvider.js";
import { useRuntime } from "../app/providers/RuntimeProvider.js";
import {
  fromDesk,
  openDirect,
  photoUrl,
  useProfiles,
  userLabel,
  type DeskUser,
  type Profile,
} from "../features/conversation/profiles.js";
import { BlockedConversations } from "./BlockedConversations.js";
import { ChatDialog } from "./ChatDialog.js";
import styles from "./NewChatModal.module.css";

export function ProfileDialog({
  initial,
  onClose,
  onOpenChat = onClose,
  groupRemoval,
}: {
  initial: Profile;
  onClose: () => void;
  onOpenChat?: () => void;
  groupRemoval?: {
    conversationId: string;
    onRemoved: () => void;
  };
}) {
  const { session } = useAuth();
  const { http, desk, db, accountKey, sync } = useRuntime();
  const queries = useQueryClient();
  const profile = useProfiles([initial.id], true).get(initial.id) ?? initial;
  const own = initial.id === session?.userId;
  const company = useQuery({
    queryKey: ["desk-company", accountKey, profile.counterpartyId],
    enabled: own && !!desk && !!profile.counterpartyId,
    queryFn: () =>
      desk!.get<{ name: string }>(
        `/api/v1/counterparties/${encodeURIComponent(profile.counterpartyId!)}`,
      ),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const name = userLabel(profile);

  async function updatePhoto(updated: Profile) {
    const queryKey = ["desk-profile", accountKey, updated.id];
    // Поздний ответ GET не должен восстановить фото после удаления или замены.
    await queries.cancelQueries({ queryKey });
    queries.setQueryData(queryKey, updated);
    for (const key of ["directory", "directory-profiles", "add-chat-members"]) {
      void queries.invalidateQueries({ queryKey: [key, accountKey] });
    }
  }

  async function removePhoto() {
    if (!desk || busy) return;
    setBusy(true);
    setError("");
    try {
      await updatePhoto(
        fromDesk(
          await desk.request<DeskUser>("/api/v1/users/me/avatar", { method: "DELETE" }),
        ),
      );
    } catch {
      setError("Не удалось удалить фото. Попробуйте ещё раз.");
    } finally {
      setBusy(false);
    }
  }

  async function upload(file?: File) {
    if (!file || !desk || busy) return;
    setError("");
    if (file.type && !["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      setError("Выберите JPEG, PNG или WebP.");
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setError("Выберите фото размером до 5 МБ.");
      return;
    }
    setBusy(true);
    try {
      const form = new FormData();
      form.append("file", file);
      const updated = fromDesk(
        await desk.request<DeskUser>("/api/v1/users/me/avatar", {
          method: "POST",
          body: form,
        }),
      );
      await updatePhoto(updated);
    } catch (error) {
      if (error instanceof HttpError && error.status === 413) {
        setError("Выберите фото размером до 5 МБ.");
      } else if (error instanceof HttpError && error.status === 422) {
        setError(
          "Не удалось прочитать фото. Выберите JPEG, PNG или WebP до 20 мегапикселей.",
        );
      } else {
        setError("Фото не сохранено. Проверьте подключение и попробуйте ещё раз.");
      }
    } finally {
      setBusy(false);
    }
  }
  async function message() {
    if (!http || !db || !accountKey) return;
    setBusy(true);
    setError("");
    try {
      await openDirect(http, db, accountKey, profile);
      void sync?.synchronize().catch(() => undefined);
      onOpenChat();
    } catch (error) {
      setError(
        error instanceof HttpError && error.status === 403
          ? "Личная переписка недоступна. Свои блокировки можно проверить в разделе «Мой профиль»."
          : "Не удалось открыть переписку. Проверьте подключение.",
      );
    } finally {
      setBusy(false);
    }
  }
  async function removeFromGroup() {
    if (!http || !groupRemoval || busy) return;
    if (!window.confirm(`Удалить участника ${name} из группы?`)) return;
    setBusy(true);
    setError("");
    try {
      await http.request(
        `/v1/conversations/${groupRemoval.conversationId}/members/${profile.id}`,
        { method: "DELETE" },
      );
      groupRemoval.onRemoved();
    } catch {
      setError("Не удалось удалить участника.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <ChatDialog title={own ? "Мой профиль" : "Профиль"} onClose={onClose} busy={busy}>
      <div className={styles.hero}>
        <Avatar name={name} src={photoUrl(profile.avatarUrl)} size="lg" />
        <h3>{name}</h3>
        {profile.username && <span>@{profile.username}</span>}
        {profile.email && profile.email !== name && <span>{profile.email}</span>}
        {own && profile.counterpartyId && (
          <span>
            Контрагент ·{" "}
            {company.data?.name ?? (company.isPending ? "Загружаем…" : "Недоступен")}
          </span>
        )}
      </div>
      {own ? (
        <>
          <input
            hidden
            ref={fileInput}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            onChange={(event) => {
              void upload(event.target.files?.[0]);
              event.target.value = "";
            }}
          />
          <Button
            disabled={busy || !desk}
            loading={busy}
            onClick={() => fileInput.current?.click()}
          >
            Изменить фото
          </Button>
          {profile.avatarUrl && (
            <Button
              variant="ghost"
              disabled={busy || !desk}
              onClick={() => void removePhoto()}
            >
              Удалить фото
            </Button>
          )}
          <BlockedConversations />
        </>
      ) : (
        <>
          <Button
            disabled={busy || !http}
            loading={busy}
            onClick={() => void message()}
          >
            Написать сообщение
          </Button>
          {groupRemoval && (
            <Button
              variant="secondary"
              disabled={busy || !http}
              onClick={() => void removeFromGroup()}
            >
              Удалить из группы
            </Button>
          )}
        </>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
    </ChatDialog>
  );
}
