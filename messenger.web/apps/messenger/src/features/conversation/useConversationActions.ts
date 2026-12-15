import { HttpError, type Conversation } from "@dio/messenger-core";
import { useQueryClient } from "@tanstack/react-query";
import { useRuntime } from "../../app/providers/RuntimeProvider.js";

export type ConversationAction = "delete" | "block" | "unblock" | "leave";

export function useConversationActions(chat: Conversation) {
  const { sync, accountKey } = useRuntime();
  const queries = useQueryClient();

  async function execute(
    action: ConversationAction,
    successorId?: string,
    block = false,
  ) {
    if (!sync || accountKey !== chat.accountKey) {
      throw new Error("Подключение к чату ещё не установлено.");
    }
    try {
      if (action === "leave") {
        await sync.leaveConversation(chat.id, successorId, block);
      } else if (action === "unblock") {
        await sync.unblockConversation(chat.id);
      } else {
        await sync.hideConversation(chat.id, action === "block");
      }
      void queries.invalidateQueries({
        queryKey: ["blocked-conversations", accountKey],
      });
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status === 409)
          throw new Error(
            "Сообщение уже отправляется. Повторите действие через несколько секунд.",
          );
        if (error.status === 403 && action === "leave")
          throw new Error("Проверьте состав группы и права нового владельца.");
        if (error.status === 404) {
          void sync.synchronize().catch(() => undefined);
          throw new Error("Чат уже недоступен.");
        }
      }
      throw new Error(
        "Не удалось выполнить действие. Проверьте подключение и попробуйте ещё раз.",
      );
    }
  }

  return { execute };
}
