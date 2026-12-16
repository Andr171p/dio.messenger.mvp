import { ScheduledListButton } from "../features/composer/ScheduleDialog.js";
import { useEffect, useState } from "react";
import { photoUrl, useProfiles, userLabel } from "../features/conversation/profiles.js";
import { ProfileDialog } from "./ProfileDialog.js";
import { Avatar, Button, Icon, type IconName } from "@dio/messenger-ui";
import { useAuth } from "../app/providers/AuthProvider.js";
import { useUiStore, type NavItem } from "../stores/uiStore.js";
import styles from "./AppRail.module.css";

const NAV: { id: NavItem; icon: IconName; label: string }[] = [
  { id: "chats", icon: "chat", label: "Чаты" },
];

function isNewYearSeason(date: Date): boolean {
  const month = date.getMonth();
  const day = date.getDate();
  return (month === 11 && day >= 10) || (month === 0 && day <= 8);
}

export function AppRail() {
  const { session, logout } = useAuth();
  const [own, setOwn] = useState(false);
  const [newYearSeason, setNewYearSeason] = useState(() => isNewYearSeason(new Date()));
  const me = useProfiles([session?.userId]).get(session?.userId ?? "");
  const active = useUiStore((s) => s.navActive);
  const theme = useUiStore((s) => s.theme);
  const toggleTheme = useUiStore((s) => s.toggleTheme);

  useEffect(() => {
    let timer: number;
    const refresh = () => {
      window.clearTimeout(timer);
      const now = new Date();
      setNewYearSeason(isNewYearSeason(now));
      const midnight = new Date(now);
      midnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(refresh, midnight.getTime() - now.getTime());
    };

    refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("pageshow", refresh);
    };
  }, []);

  return (
    <nav className={styles.root} aria-label="Навигация DIO Chat">
      <div className={styles.brand} aria-hidden>
        <img
          className={styles.mark}
          src="/brand/dios-mark.png"
          alt=""
          width={28}
          height={28}
        />
        {newYearSeason && (
          <span className={styles.holidayHat} data-testid="holiday-hat" />
        )}
      </div>
      <ul className={styles.list}>
        {NAV.map((item) => (
          <li key={item.id}>
            <button
              type="button"
              className={[styles.navBtn, active === item.id ? styles.active : ""]
                .filter(Boolean)
                .join(" ")}
              title={item.label}
              aria-label={item.label}
              aria-current={active === item.id ? "page" : undefined}
              onClick={() => {
                const ui = useUiStore.getState();
                ui.setTopicsOpen(false);
                ui.setSearchPanelOpen(false);
                ui.setMobilePane("list");
              }}
            >
              <Icon name={item.icon} size={20} filled={active === item.id} />
            </button>
          </li>
        ))}
        <li>
          <ScheduledListButton />
        </li>
      </ul>
      <div className={styles.footer}>
        <Button
          variant="ghost"
          size="sm"
          className={styles.themeBtn}
          aria-label="Сменить тему"
          onClick={toggleTheme}
        >
          <Icon name={theme === "dark" ? "sun" : "moon"} size={18} />
        </Button>
        <button
          className={styles.navBtn}
          aria-label="Мой профиль"
          onClick={() => setOwn(true)}
        >
          <Avatar
            name={me ? userLabel(me) : (session?.displayName ?? "Вы")}
            src={photoUrl(me?.avatarUrl)}
            size="sm"
          />
        </button>
        {own && session && (
          <ProfileDialog
            initial={me ?? { id: session.userId, fullName: session.displayName }}
            onClose={() => setOwn(false)}
          />
        )}
        <Button
          variant="ghost"
          size="sm"
          aria-label="Выйти из аккаунта"
          onClick={() => void logout()}
        >
          <Icon name="logout" size={18} />
        </Button>
      </div>
    </nav>
  );
}
