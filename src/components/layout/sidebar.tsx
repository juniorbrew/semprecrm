"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { cn } from "@/lib/utils";
import { useAuth, useEntitlements } from "@/hooks/use-auth";
import { useLanguage } from "@/hooks/use-language";
import { useBranding } from "@/hooks/use-branding";
import { useTotalUnread } from "@/hooks/use-total-unread";
import { useOverdueTasks } from "@/hooks/use-overdue-tasks";
import { useChatUnread } from "@/hooks/use-chat-unread";
import { useUpcomingEvents } from "@/hooks/use-upcoming-events";
import { useInboxNav } from "@/hooks/use-inbox-nav";
import {
  Crown,
  LogOut,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  Shield,
  ShieldCheck,
  User,
  UserCog,
  UsersRound,
  X,
} from "lucide-react";
import type { AccountRole } from "@/lib/auth/roles";
import { AppearanceMenu } from "@/components/layout/appearance-menu";
import { SidebarNav } from "@/components/layout/sidebar-nav";
import type { ThemeId } from "@/lib/themes";
import type { NavItem } from "@/components/layout/nav-config";
import {
  activeInboxShortcut,
  INBOX_SHORTCUTS,
  NAV_COPY,
  NAV_ITEMS,
  navGroups,
} from "@/components/layout/nav-config";

// Per-role chip metadata used in the sidebar's account strip + the
// Members tab roster. Keeping this near both consumers in a single
// place avoids drift between the two surfaces — when a designer
// wants to recolour "agent" rows, this is the one diff.
const ROLE_CHIP: Record<
  AccountRole,
  { icon: typeof Crown; label: string; className: string }
> = {
  owner: {
    icon: Crown,
    label: "Proprietário",
    // Amber: scarce, immutable, "the boss" — gets visual emphasis.
    className:
      "border-amber-500/40 bg-amber-500/10 text-amber-300",
  },
  admin: {
    icon: Shield,
    label: "Administrador",
    // Primary-tinted: significant but not as scarce as owner.
    className:
      "border-primary/40 bg-primary/10 text-primary",
  },
  agent: {
    icon: UserCog,
    label: "Agente",
    // Neutral slate: the operational default.
    className:
      "border-border bg-muted text-foreground",
  },
  viewer: {
    icon: User,
    label: "Visualizador",
    // Muted slate: read-only role; visually quieter than agent.
    className:
      "border-border bg-card text-muted-foreground",
  },
};
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@/components/ui/avatar";
import {
  AvailabilityDot,
  AvailabilityToggle,
} from "@/components/layout/availability-toggle";

/** Count pill shared by the nav rows and the inbox shortcuts. */
const PILL =
  "inline-flex min-w-5 shrink-0 items-center justify-center rounded-full px-[7px] text-[11px] font-bold leading-[18px] tabular-nums";

/** "Ana Ribeiro" → "AR"; falls back to the email's first letter. */
function initials(name: string | null | undefined, email: string | null | undefined): string {
  const words = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length > 1) return (words[0][0] + words[words.length - 1][0]).toUpperCase();
  return (words[0]?.[0] ?? email?.[0] ?? "U").toUpperCase();
}
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

interface SidebarProps {
  /** Controlled on mobile by the Header's hamburger button. Ignored on lg+. */
  open?: boolean;
  onClose?: () => void;
  /** Icons-only sidebar (lg+ only). */
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  /** `<account>:<user>` whose saved color the appearance menu edits. */
  themeOwner?: string | null;
  savedTheme?: ThemeId | null;
  onSavedThemeChange?: () => void;
}

export function Sidebar({
  open = false,
  onClose,
  collapsed: collapsedProp = false,
  onToggleCollapsed,
  themeOwner = null,
  savedTheme = null,
  onSavedThemeChange = () => {},
}: SidebarProps) {
  // The mobile drawer is always full width.
  const collapsed = collapsedProp && !open;
  const pathname = usePathname();
  const { t, language } = useLanguage();
  const navCopy = NAV_COPY[language] ?? NAV_COPY["pt-BR"];
  const { profile, profileLoading, account, accountRole, signOut, isPlatformAdmin } =
    useAuth();
  const { ready: entitlementsReady, modules } = useEntitlements();
  // White-label (spec round 2 §6): app name + logo when the module is on.
  const branding = useBranding();
  const totalUnread = useTotalUnread();
  // Red count on Tarefas: my open tasks past their due date (realtime).
  const overdueTasks = useOverdueTasks(!entitlementsReady || modules.tasks);
  // Unread internal-chat messages (realtime on chat_messages).
  const chatUnread = useChatUnread(!entitlementsReady || modules.internal_chat);
  // Count on Agenda: my appointments starting in the next two hours (realtime).
  const upcomingEvents = useUpcomingEvents(!entitlementsReady || modules.calendar);
  // Hide rows for modules the plan (or a platform override) turned
  // off. Until the entitlements settle we show everything — a row
  // that appears late is less jarring than the whole menu reflowing
  // after a disabled module briefly showed up and vanished.
  const groups = navGroups(NAV_ITEMS, { entitlementsReady, modules, accountRole });
  // Inbox shortcuts: only while the inbox is open (its list publishes the
  // tab / Radar / counts they mirror).
  const inboxNav = useInboxNav();
  const activeShortcut = activeInboxShortcut(inboxNav);

  // Count pills of a nav row — same rules as before the flyout menu.
  const renderBadges = (item: NavItem) => {
    const pill = (count: number, label: string, tone: string, testId?: string) => (
      <span data-testid={testId} aria-label={`${count} ${label}`} title={`${count} ${label}`} className={cn(PILL, tone)}>
        {count > 99 ? "99+" : count}
      </span>
    );
    if (item.href === "/tasks" && overdueTasks > 0)
      return pill(overdueTasks, t(overdueTasks === 1 ? "task past due" : "tasks past due"), "bg-white/15 text-current");
    if (item.href === "/chat" && chatUnread > 0)
      return pill(chatUnread, t(chatUnread === 1 ? "unread message" : "unread messages"), "bg-[var(--th-highlight)] text-[#0b1220]");
    if (item.href === "/agenda" && upcomingEvents > 0)
      return pill(upcomingEvents, t(upcomingEvents === 1 ? "appointment in the next 2 h" : "appointments in the next 2 h"), "bg-white/15 text-current");
    if (item.href === "/inbox" && totalUnread > 0)
      return pill(totalUnread, t(totalUnread === 1 ? "unread conversation" : "unread conversations"), "bg-[var(--th-highlight)] text-[#0b1220]", "nav-inbox-unread");
    return null;
  };

  // Inbox shortcuts under the active Caixa de entrada row.
  const renderInboxShortcuts = (item: NavItem) => {
    if (item.href !== "/inbox") return null;
    return (
      <ul
        aria-label={navCopy.inboxViews}
        data-no-translate
        className="mb-1 ml-[19px] mt-0.5 flex flex-col gap-px border-l border-[var(--nav-border)] pl-2.5"
      >
        {INBOX_SHORTCUTS.map((shortcut) => {
          const current = activeShortcut === shortcut.id;
          const count = inboxNav?.counts ? shortcut.count(inboxNav.counts) : 0;
          return (
            <li key={shortcut.id}>
              <Link
                href={shortcut.href}
                scroll={false}
                // Same pathname: the route-change effect won't close the drawer.
                onClick={onClose}
                aria-current={current ? "true" : undefined}
                className={cn(
                  "flex items-center gap-2 rounded-md px-2.5 py-2 text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-white/70 lg:py-[5px]",
                  current
                    ? "bg-[var(--nav-hover)] font-medium text-[var(--nav-fg)]"
                    : "text-[var(--nav-fg-muted)] hover:bg-[var(--nav-hover)] hover:text-[var(--nav-fg)]",
                )}
              >
                <span className="flex-1">{navCopy.shortcuts[shortcut.id]}</span>
                {count > 0 ? (
                  <span
                    data-testid={`inbox-shortcut-count-${shortcut.id}`}
                    className={cn(PILL, shortcut.alert ? "bg-destructive text-white" : "bg-white/15 text-current")}
                  >
                    {count > 99 ? "99+" : count}
                  </span>
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
    );
  };
  // The logo link should never point at a hidden module.
  const homeHref =
    entitlementsReady && !modules.dashboard ? "/inbox" : "/dashboard";
  // Only surface the account-name strip when it actually carries
  // information. A solo user's personal account is named after them
  // (the 017 signup trigger seeds it from `full_name`), so showing it
  // here would just duplicate the user name in the footer below. Once
  // the account is renamed or the user joins a shared account, the
  // name diverges and the strip becomes meaningful — that's the signal
  // we gate on. Wait for the profile fetch to settle first, otherwise
  // the strip flashes in once the row resolves (a layout jump).
  const showAccountStrip =
    !profileLoading &&
    !!account?.name &&
    account.name !== profile?.full_name;

  // Close the drawer when route changes — users opened it to navigate,
  // so once they pick a destination the drawer should get out of the way.
  useEffect(() => {
    onClose?.();
    // Only pathname drives this — onClose identity doesn't need to re-run it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  // Lock body scroll and allow Escape to close while the drawer is open on
  // mobile. No-ops on desktop because the sidebar isn't positioned there.
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose?.();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  return (
    <>
      {/* Backdrop — only exists on mobile and only when open. Clicking
          it closes the drawer. Hidden from lg+ since the sidebar is
          part of the main flex row there. */}
      <button
        type="button"
        aria-label="Fechar menu"
        onClick={onClose}
        className={cn(
          "fixed inset-0 z-30 bg-background/70 backdrop-blur-sm transition-opacity lg:hidden",
          open
            ? "pointer-events-auto opacity-100"
            : "pointer-events-none opacity-0",
        )}
      />

      <aside
        className={cn(
          // Mobile: fixed drawer that slides in from the left.
          "app-nav fixed inset-y-0 left-0 z-40 flex h-full w-64 flex-col",
          "transition-transform duration-200 ease-out will-change-transform",
          open ? "translate-x-0" : "-translate-x-full",
          // Desktop: static, always visible — reset all the mobile framing.
          "lg:static lg:z-0 lg:translate-x-0 lg:transition-[width] lg:duration-150",
          collapsed ? "lg:w-[68px]" : "lg:w-60",
        )}
        aria-label={t("Main navigation")}
      >
        {/* Logo row. On mobile we put a close button here; on desktop the
            close button is hidden since the sidebar is always-visible. */}
        <div
          className={cn(
            "flex h-14 shrink-0 items-center gap-1 pt-2",
            collapsed ? "justify-center px-2" : "justify-between px-3",
          )}
        >
          <AppearanceMenu
            owner={themeOwner}
            savedTheme={savedTheme}
            onSavedThemeChange={onSavedThemeChange}
            homeHref={homeHref}
            collapsed={collapsed}
          >
            {branding.logo_url ? (
              // eslint-disable-next-line @next/next/no-img-element -- remote, user-uploaded; no fixed dimensions
              <img
                src={branding.logo_url}
                alt={branding.app_name}
                className="size-[30px] shrink-0 rounded-[10px] object-contain"
              />
            ) : (
              <span className="flex size-[30px] shrink-0 items-center justify-center rounded-[10px] bg-white/15 text-white ring-1 ring-white/20">
                <MessageSquare className="size-4" />
              </span>
            )}
            {collapsed ? null : (
              <span
                className="truncate text-base font-extrabold tracking-[-0.01em]"
                title={branding.app_name}
              >
                {branding.app_name}
              </span>
            )}
          </AppearanceMenu>
          {collapsed ? null : (
            <button
              type="button"
              onClick={onToggleCollapsed}
              aria-label="Recolher menu"
              title="Recolher menu"
              className="hidden size-8 shrink-0 items-center justify-center rounded-md text-[var(--nav-fg-muted)] transition-colors hover:bg-[var(--nav-hover)] hover:text-[var(--nav-fg)] lg:flex"
            >
              <PanelLeftClose className="size-4" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar menu"
            className="flex h-9 w-9 items-center justify-center rounded-md text-[var(--nav-fg-muted)] hover:bg-[var(--nav-hover)] hover:text-[var(--nav-fg)] lg:hidden"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        {collapsed ? (
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-label="Expandir menu"
            title="Expandir menu"
            className="mx-auto mb-1 hidden size-8 shrink-0 items-center justify-center rounded-md text-[var(--nav-fg-muted)] transition-colors hover:bg-[var(--nav-hover)] hover:text-[var(--nav-fg)] lg:flex"
          >
            <PanelLeftOpen className="size-4" />
          </button>
        ) : null}

        <SidebarNav
          groups={groups}
          pathname={pathname}
          sectionLabels={navCopy.sections}
          collapsed={collapsed}
          renderBadges={renderBadges}
          renderActiveExtra={renderInboxShortcuts}
          onNavigate={onClose}
        />

        {/* User section */}
        <div className="shrink-0 p-3 pt-1">
          {/* Account name display — surfaced only when the account
              name differs from the user's own name (see
              `showAccountStrip`). For a default solo account the two
              match, so we hide it to avoid duplicating the user name
              below; for renamed or shared accounts it tells the user
              which account they're acting in. */}
          {showAccountStrip && account?.name && !collapsed ? (
            <div className="mb-2 flex items-center gap-2 px-3 text-xs text-[var(--nav-fg-muted)]">
              <UsersRound className="size-3.5 shrink-0" />
              {/* `title=` exposes the full name on hover when it
                  gets truncated (long account names + narrow
                  sidebars). Cheap a11y win. */}
              <span className="truncate" title={account.name}>
                {account.name}
              </span>
              {accountRole ? (
                // Always render the chip — owners used to be
                // invisible here, which made them indistinguishable
                // from admins at a glance. Now everyone sees their
                // role (with a colour cue) regardless of tier.
                (() => {
                  const meta = ROLE_CHIP[accountRole];
                  const Icon = meta.icon;
                  return (
                    <span
                      className={`ml-auto inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider ${meta.className}`}
                    >
                      <Icon className="size-3" />
                      {meta.label}
                    </span>
                  );
                })()
              ) : null}
            </div>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger
              title={profile?.email ?? undefined}
              className={cn(
                "flex w-full items-center gap-2.5 rounded-[14px] border border-[var(--nav-border)] p-2.5 text-left text-[var(--nav-fg)] outline-none transition-colors hover:bg-[var(--nav-hover)] focus-visible:ring-2 focus-visible:ring-white/70 data-popup-open:bg-[var(--nav-hover)]",
                collapsed && "justify-center border-transparent p-1.5",
              )}
            >
              <span className="relative shrink-0">
                <Avatar className="size-8">
                  {profile?.avatar_url ? (
                    <AvatarImage
                      src={profile.avatar_url}
                      alt={profile.full_name ?? "Avatar"}
                    />
                  ) : null}
                  <AvatarFallback className="bg-white/20 text-[11px] font-bold text-white">
                    {initials(profile?.full_name, profile?.email)}
                  </AvatarFallback>
                </Avatar>
                <AvailabilityDot
                  availability={profile?.availability}
                  className="absolute -bottom-0.5 -right-0.5 ring-[var(--th-grad-to)]"
                />
              </span>
              <span className={cn("min-w-0 flex-1", collapsed && "sr-only")}>
                <span className="block truncate text-sm font-bold">
                  {profile?.full_name ?? "Usuário"}
                </span>
                <span className="block truncate text-xs text-[var(--nav-fg-muted)]">
                  {profile?.availability === "away" ? t("Away") : t("Available")}
                </span>
              </span>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              side="top"
              sideOffset={6}
              className="min-w-56 bg-popover text-popover-foreground ring-border"
            >
              <div className="p-1">
                <AvailabilityToggle />
              </div>
              <DropdownMenuSeparator className="bg-border" />
              <DropdownMenuItem
                render={
                  <Link
                    href="/settings?tab=profile"
                    onClick={onClose}
                    className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
                  />
                }
              >
                <User className="size-4" />
                Profile
              </DropdownMenuItem>
              <DropdownMenuItem
                render={
                  <Link
                    href="/settings?tab=whatsapp"
                    onClick={onClose}
                    className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
                  />
                }
              >
                <Settings className="size-4" />
                Settings
              </DropdownMenuItem>
              {isPlatformAdmin ? (
                <DropdownMenuItem
                  render={
                    <Link
                      href="/platform"
                      prefetch={false}
                      onClick={onClose}
                      className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
                    />
                  }
                >
                  <ShieldCheck className="size-4" />
                  Platform
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator className="bg-border" />
              <DropdownMenuItem
                onClick={signOut}
                className="text-popover-foreground focus:bg-accent focus:text-accent-foreground"
              >
                <LogOut className="size-4" />
                Sign out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </aside>
    </>
  );
}
