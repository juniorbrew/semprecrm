"use client";

import Link from "next/link";
import { ChevronRight } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import {
  isNavActive,
  NAV_SECTION_ICONS,
  type NavGroup,
  type NavItem,
  type NavSectionId,
} from "@/components/layout/nav-config";
import { confirmDiscardChanges } from "@/lib/unsaved-changes";
import { cn } from "@/lib/utils";

/** Delay before a hover opens a panel (crossing the menu opens nothing). */
const HOVER_OPEN_MS = 110;
/** Grace period for the pointer to travel from the row to the panel. */
const HOVER_CLOSE_MS = 220;
const EXPANDED_KEY = "wacrm.nav.expanded";

interface FlyoutState {
  section: NavSectionId;
  top: number;
  left: number;
  /** Opened by hover: closes when the pointer leaves row + panel. */
  viaHover: boolean;
  focusFirst: boolean;
}

interface SidebarNavProps {
  groups: NavGroup[];
  pathname: string;
  sectionLabels: Record<NavSectionId, string>;
  collapsed: boolean;
  /** Count pills of a row (inbox unread, overdue tasks, …). */
  renderBadges: (item: NavItem) => ReactNode;
  /** Extra content under a row while it is the active one (inbox shortcuts). */
  renderActiveExtra?: (item: NavItem) => ReactNode;
  onNavigate?: () => void;
}

const ROW =
  "flex w-full items-center gap-[11px] rounded-lg px-2.5 py-2.5 text-[13.5px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-white/70 lg:py-[7px]";

function readExpanded(): Set<NavSectionId> | null {
  try {
    const raw = localStorage.getItem(EXPANDED_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is NavSectionId => typeof v === "string")) : null;
  } catch {
    return null;
  }
}

/**
 * Sidebar navigation with two independent behaviours on each parent
 * (section) row:
 *  - hover (mouse only) opens a floating panel to the right listing the
 *    section's items; it never navigates nor changes the menu;
 *  - click expands / collapses the section vertically (kept until the
 *    next click; remembered in this browser).
 * Collapsed sidebar: icons only; hover or click opens the panel.
 */
export function SidebarNav({
  groups,
  pathname,
  sectionLabels,
  collapsed,
  renderBadges,
  renderActiveExtra,
  onNavigate,
}: SidebarNavProps) {
  const activeSection =
    groups.find((g) => g.section && g.items.some((item) => isNavActive(pathname, item.href)))?.section ?? null;

  // Saved state, else the active section open. The sidebar renders only
  // on the client (behind auth), so storage is readable here.
  const [expanded, setExpanded] = useState<Set<NavSectionId>>(
    () => (typeof window === "undefined" ? null : readExpanded()) ?? new Set(activeSection ? [activeSection] : []),
  );
  useEffect(() => {
    try {
      localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded]));
    } catch {
      // private browsing: state still works for this tab
    }
  }, [expanded]);

  const [flyoutState, setFlyout] = useState<(FlyoutState & { path: string; collapsed: boolean }) | null>(null);
  // Navigation or collapse toggle: any open panel goes away (derived, no effect).
  const flyout =
    flyoutState && flyoutState.path === pathname && flyoutState.collapsed === collapsed ? flyoutState : null;
  // Route or collapse changed: forget the panel so it can't pop back later.
  if (flyoutState && !flyout) setFlyout(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const clearTimer = () => window.clearTimeout(timerRef.current);

  const closeFlyout = (returnFocus = false) => {
    window.clearTimeout(timerRef.current);
    setFlyout(null);
    if (returnFocus) triggerRef.current?.focus();
  };

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const openFlyout = (section: NavSectionId, button: HTMLButtonElement, viaHover: boolean, focusFirst: boolean) => {
    const row = button.getBoundingClientRect();
    const aside = button.closest("aside")?.getBoundingClientRect();
    triggerRef.current = button;
    setFlyout({ section, top: row.top - 6, left: (aside?.right ?? row.right) + 6, viaHover, focusFirst, path: pathname, collapsed });
  };

  // Keep the panel inside the viewport (flip up near the bottom edge).
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!flyout || !panel) return;
    const maxTop = window.innerHeight - panel.offsetHeight - 8;
    const top = Math.max(8, Math.min(flyout.top, maxTop));
    if (top !== flyout.top) setFlyout((prev) => (prev ? { ...prev, top } : prev));
    if (flyout.focusFirst) {
      panel.querySelector<HTMLElement>("a")?.focus();
      setFlyout((prev) => (prev ? { ...prev, focusFirst: false } : prev));
    }
  }, [flyout]);

  // Click outside / Escape / resize / scroll close a panel.
  useEffect(() => {
    if (!flyout) return;
    const inside = (target: EventTarget | null) =>
      target instanceof Node && (panelRef.current?.contains(target) || triggerRef.current?.contains(target));
    const onPointer = (event: PointerEvent) => {
      if (!inside(event.target)) setFlyout(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setFlyout(null);
        triggerRef.current?.focus();
      }
    };
    const onResize = () => setFlyout(null);
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [flyout]);

  const onRowEnter = (section: NavSectionId) => (event: ReactPointerEvent<HTMLButtonElement>) => {
    // Hover is a mouse thing; touch follows the click.
    if (event.pointerType !== "mouse") return;
    clearTimer();
    // A section already open in the menu shows its items there: no duplicate panel.
    if (!collapsed && expanded.has(section)) {
      if (flyout?.viaHover) setFlyout(null);
      return;
    }
    if (flyout?.section === section) return;
    const button = event.currentTarget;
    // From one panel to the next: no wait.
    timerRef.current = window.setTimeout(() => openFlyout(section, button, true, false), flyout ? 0 : HOVER_OPEN_MS);
  };
  const scheduleClose = (event: ReactPointerEvent) => {
    if (event.pointerType !== "mouse") return;
    clearTimer();
    timerRef.current = window.setTimeout(() => {
      // A panel opened by click / keyboard stays; the hover one closes.
      setFlyout((prev) => (prev && prev.viaHover ? null : prev));
    }, HOVER_CLOSE_MS);
  };

  const onRowClick = (section: NavSectionId, button: HTMLButtonElement, byKeyboard: boolean) => {
    // A hover open still pending would show the panel over the section just expanded.
    clearTimer();
    if (collapsed) {
      if (flyout?.section === section && !flyout.viaHover) closeFlyout();
      else openFlyout(section, button, false, byKeyboard);
      return;
    }
    if (flyout?.section === section) setFlyout(null);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(section)) next.delete(section);
      else next.add(section);
      return next;
    });
  };

  const onPanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const links = Array.from(event.currentTarget.querySelectorAll<HTMLAnchorElement>("a"));
    const index = links.indexOf(document.activeElement as HTMLAnchorElement);
    const next =
      event.key === "Home" ? 0
      : event.key === "End" ? links.length - 1
      : (index + (event.key === "ArrowDown" ? 1 : -1) + links.length) % links.length;
    links[next]?.focus();
  };

  const renderLink = (item: NavItem, opts: { nested?: boolean; iconOnly?: boolean; inPanel?: boolean } = {}) => {
    const isActive = isNavActive(pathname, item.href);
    return (
      <li key={item.href}>
        <Link
          href={item.href}
          aria-current={isActive ? "page" : undefined}
          title={opts.iconOnly ? item.label : undefined}
          onClick={(event) => {
            const newWindow = event.ctrlKey || event.metaKey || event.shiftKey;
            if (!newWindow && !isActive && !confirmDiscardChanges()) {
              event.preventDefault();
              return;
            }
            if (opts.inPanel) closeFlyout();
            onNavigate?.();
          }}
          data-active={isActive ? "true" : undefined}
          className={cn(
            ROW,
            opts.iconOnly && "relative justify-center px-0",
            opts.nested && "py-2 text-[13px] lg:py-[6px]",
            isActive
              ? "bg-[var(--nav-active-bg)] font-semibold text-[var(--nav-active-fg)] shadow-[var(--nav-active-glow)]"
              : "text-[var(--nav-fg-muted)] hover:bg-[var(--nav-hover)] hover:text-[var(--nav-fg)]",
          )}
        >
          <item.icon className={cn("size-[17px] shrink-0", !isActive && "opacity-85")} aria-hidden />
          {opts.iconOnly ? (
            <>
              <span className="sr-only">{item.label}</span>
              {/* Counts stay visible (and read out) with the icons-only menu. */}
              <span className="pointer-events-none absolute -right-1 -top-1 scale-[0.8]">{renderBadges(item)}</span>
            </>
          ) : (
            <>
              <span className="flex-1 truncate">{item.label}</span>
              {item.beta ? (
                <span
                  aria-label="Recurso beta"
                  className="rounded-full border border-amber-300/50 bg-amber-400/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-amber-200"
                >
                  Beta
                </span>
              ) : null}
              {renderBadges(item)}
            </>
          )}
        </Link>
        {!opts.iconOnly && !opts.inPanel && isActive ? renderActiveExtra?.(item) : null}
      </li>
    );
  };

  const flyoutGroup = flyout ? groups.find((g) => g.section === flyout.section) : undefined;
  const FlyoutIcon = flyout ? NAV_SECTION_ICONS[flyout.section] : null;

  return (
    <>
      <nav
        aria-label="Menu principal"
        className={cn("flex-1 overflow-y-auto overflow-x-hidden pb-3 pt-1", collapsed ? "px-2" : "px-3")}
      >
        {groups.map((group) => {
          if (!group.section) {
            return (
              <ul key="top" className="mb-1 flex flex-col gap-0.5">
                {group.items.map((item) => renderLink(item, { iconOnly: collapsed }))}
              </ul>
            );
          }
          const section = group.section;
          const Icon = NAV_SECTION_ICONS[section];
          const isOpen = !collapsed && expanded.has(section);
          const hasActive = section === activeSection;
          const panelOpen = flyout?.section === section;
          // Icons-only: a dot tells that an item inside has a count (unread, overdue…).
          const hiddenBadge = collapsed && group.items.some((item) => renderBadges(item) != null);
          const listId = `nav-section-${section}`;
          return (
            <div key={section} className={cn("mt-1", isOpen && "rounded-xl bg-[var(--nav-open)] pb-1")}>
              <button
                type="button"
                aria-expanded={collapsed ? panelOpen : isOpen}
                aria-controls={collapsed ? undefined : listId}
                aria-label={collapsed ? `${sectionLabels[section]}${hiddenBadge ? ", com novidades" : ""}` : undefined}
                title={collapsed ? sectionLabels[section] : undefined}
                data-section={section}
                data-has-active={hasActive ? "true" : undefined}
                onPointerEnter={onRowEnter(section)}
                onPointerLeave={scheduleClose}
                onClick={(event) => onRowClick(section, event.currentTarget, event.detail === 0)}
                className={cn(
                  ROW,
                  "text-[11.5px] font-bold uppercase tracking-[0.07em]",
                  collapsed && "relative justify-center px-0",
                  hasActive && (collapsed || !isOpen)
                    ? "bg-[var(--nav-hover)] text-[var(--nav-fg)] shadow-[inset_3px_0_0_var(--nav-active-bg)]"
                    : "text-[var(--nav-section)] hover:bg-[var(--nav-hover)] hover:text-[var(--nav-fg)]",
                  panelOpen && "bg-[var(--nav-hover)] text-[var(--nav-fg)]",
                )}
              >
                <Icon className="size-[17px] shrink-0" aria-hidden />
                {hiddenBadge ? (
                  <span aria-hidden className="absolute right-3 top-1.5 size-2 rounded-full bg-[var(--th-highlight)]" />
                ) : null}
                {collapsed ? null : (
                  <>
                    <span className="flex-1 truncate text-left">{sectionLabels[section]}</span>
                    <ChevronRight
                      className={cn("size-3.5 shrink-0 transition-transform duration-150", isOpen && "rotate-90")}
                      aria-hidden
                    />
                  </>
                )}
              </button>
              {isOpen ? (
                <ul id={listId} className="ml-[18px] mt-0.5 flex flex-col gap-0.5 border-l border-[var(--nav-border)] pl-2">
                  {group.items.map((item) => renderLink(item, { nested: true }))}
                </ul>
              ) : null}
            </div>
          );
        })}
      </nav>

      {flyout && flyoutGroup && FlyoutIcon && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={panelRef}
              data-testid="nav-flyout"
              className="app-nav-flyout fixed z-50 w-60 rounded-xl p-1.5 shadow-[0_18px_40px_-12px_rgb(0_0_0/0.55)] animate-in fade-in-0 slide-in-from-left-1 duration-100"
              style={{ top: flyout.top, left: flyout.left }}
              onPointerEnter={(event) => event.pointerType === "mouse" && clearTimer()}
              onPointerLeave={scheduleClose}
              onKeyDown={onPanelKeyDown}
            >
              <p className="flex items-center gap-2 border-b border-[var(--nav-border)] px-2.5 pb-2 pt-1.5 text-[11px] font-bold uppercase tracking-[0.08em] text-[var(--nav-section)]">
                <FlyoutIcon className="size-3.5" aria-hidden />
                {sectionLabels[flyout.section]}
              </p>
              <ul aria-label={sectionLabels[flyout.section]} className="mt-1 flex flex-col gap-0.5">
                {flyoutGroup.items.map((item) => renderLink(item, { inPanel: true }))}
              </ul>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
