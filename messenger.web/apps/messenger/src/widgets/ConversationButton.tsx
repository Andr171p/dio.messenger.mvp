import type { Conversation } from "@dio/messenger-core";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
} from "react";
import { createPortal } from "react-dom";
import { chatTitle } from "../features/conversation/profiles.js";
import {
  ConversationActionButtons,
  ConversationActionDialog,
  type ConversationAction,
} from "./ConversationActions.js";
import styles from "./ConversationActions.module.css";

type Point = { x: number; y: number };

export function ConversationButton({
  chat,
  onClick,
  ...props
}: ComponentPropsWithoutRef<"button"> & { chat: Conversation }) {
  const [menu, setMenu] = useState<Point>();
  const [action, setAction] = useState<ConversationAction>();
  const press = useRef<(Point & { timer: ReturnType<typeof setTimeout> }) | null>(null);

  function cancelPress() {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
  }
  useEffect(() => cancelPress, []);

  function openMenu(target: HTMLButtonElement, point: Point) {
    cancelPress();
    target.focus({ preventScroll: true });
    setMenu(point);
  }

  if (!chat.kind) return <button type="button" {...props} onClick={onClick} />;
  return (
    <>
      <button
        type="button"
        {...props}
        aria-haspopup="menu"
        aria-expanded={!!menu}
        aria-keyshortcuts="Shift+F10"
        onClick={(event) => {
          if (!menu && !action) onClick?.(event);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          openMenu(event.currentTarget, { x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => {
          if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))
            return;
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          openMenu(event.currentTarget, {
            x: rect.left + rect.width / 2,
            y: rect.bottom,
          });
        }}
        onPointerDown={(event) => {
          cancelPress();
          if (event.pointerType !== "touch" || !event.isPrimary) return;
          const { currentTarget, clientX: x, clientY: y } = event;
          press.current = {
            x,
            y,
            timer: setTimeout(() => openMenu(currentTarget, { x, y }), 550),
          };
        }}
        onPointerMove={(event) => {
          const start = press.current;
          if (
            start &&
            Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10
          )
            cancelPress();
        }}
        onPointerUp={cancelPress}
        onPointerCancel={cancelPress}
        onPointerLeave={cancelPress}
      />
      {menu &&
        createPortal(
          <ConversationMenu
            chat={chat}
            anchor={menu}
            onClose={() => setMenu(undefined)}
            onAction={(choice) => {
              setMenu(undefined);
              setAction(choice);
            }}
          />,
          document.body,
        )}
      {action &&
        createPortal(
          <ConversationActionDialog
            chat={chat}
            action={action}
            onClose={() => setAction(undefined)}
          />,
          document.body,
        )}
    </>
  );
}

function ConversationMenu({
  chat,
  anchor,
  onClose,
  onAction,
}: {
  chat: Conversation;
  anchor: Point;
  onClose: () => void;
  onAction: (action: ConversationAction) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const menu = ref.current!;
    menu.showModal();
    const position = () => {
      menu.style.left =
        Math.max(8, Math.min(anchor.x, window.innerWidth - menu.offsetWidth - 8)) +
        "px";
      menu.style.top =
        Math.max(8, Math.min(anchor.y, window.innerHeight - menu.offsetHeight - 8)) +
        "px";
    };
    position();
    window.addEventListener("resize", position);
    return () => {
      window.removeEventListener("resize", position);
      menu.close();
    };
  }, [anchor]);

  return (
    <dialog
      ref={ref}
      className={styles.popup}
      aria-label={chatTitle(chat)}
      onContextMenu={(event) => event.preventDefault()}
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={styles.menu}
        role="menu"
        aria-label="Действия чата"
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const step = event.key === "ArrowDown" ? 1 : -1;
          buttons[(index + step + buttons.length) % buttons.length]?.focus();
        }}
      >
        <strong>{chatTitle(chat)}</strong>
        <ConversationActionButtons chat={chat} menu onAction={onAction} />
      </div>
    </dialog>
  );
}
