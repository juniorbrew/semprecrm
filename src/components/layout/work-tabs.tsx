"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ChevronLeft, ChevronRight, List, X } from "lucide-react";

import { isNavActive, type NavItem } from "@/components/layout/nav-config";
import { confirmDiscardChanges } from "@/lib/unsaved-changes";
import { cn } from "@/lib/utils";
import {
  neighborAfterClose,
  readTabs,
  tabHrefFor,
  upsertTab,
  writeTabs,
  type WorkTab,
} from "@/lib/work-tabs";

interface MenuState {
  top: number;
  left: number;
  /** null = the "all tabs" list; else the tab whose context menu is open. */
  key: string | null;
}

const MENU_ITEM =
  "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] outline-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-45 aria-[current=page]:font-semibold aria-[current=page]:text-primary-readable";

/** Item whose route is the current one (longest match wins: /ai/uso over /ai). */
export function findActiveItem(items: NavItem[], pathname: string): NavItem | null {
  return (
    items
      .filter((item) => isNavActive(pathname, item.href))
      .sort((a, b) => b.href.length - a.href.length)[0] ?? null
  );
}

/**
 * Work tabs at the top of the work area. Every sidebar item opened becomes
 * a tab; the home item (Painel) is fixed. The active tab is always the
 * current URL's item, so back/forward, deep links and the sidebar stay in
 * sync. Tabs keep their last address; pages are not kept mounted (the App
 * Router renders only the current route) — see docs.
 */
export function WorkTabs({
  items,
  homeHref,
  owner,
}: {
  /** Visible sidebar items (plan + role gates already applied). */
  items: NavItem[];
  homeHref: string | null;
  /** `<account>:<user>` — tabs are never reused across users/accounts. */
  owner: string | null;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const query = searchParams?.toString() ?? "";

  const itemByHref = useMemo(() => new Map(items.map((item) => [item.href, item])), [items]);
  const activeKey = useMemo(() => findActiveItem(items, pathname)?.href ?? null, [items, pathname]);
  const homeItem = homeHref ? itemByHref.get(homeHref) ?? null : null;

  const [state, setState] = useState<{ owner: string | null; tabs: WorkTab[]; sync: string }>({
    owner: null,
    tabs: [],
    sync: "",
  });
  // Adjusted while rendering (not in an effect): a new owner loads its stored tabs, and the
  // current URL opens / activates its item's tab (menu, panel, palette, link or history).
  const syncKey = `${owner}|${activeKey}|${pathname}|${query}|${homeHref}`;
  if (state.sync !== syncKey) {
    let next = state.owner === owner ? state.tabs : readTabs(owner);
    const href = activeKey ? tabHrefFor(activeKey, pathname, query) : null;
    if (activeKey && href) next = upsertTab(next, activeKey, href, homeHref);
    setState({ owner, tabs: next, sync: syncKey });
  }
  const tabs = state.tabs;

  useEffect(() => {
    if (state.owner === owner) writeTabs(owner, tabs);
  }, [owner, state.owner, tabs]);

  // Tabs of items the user can no longer see (module off, role change) are hidden.
  const visibleTabs = useMemo(
    () =>
      tabs.flatMap((tab) => {
        const item = itemByHref.get(tab.key);
        return item ? [{ ...tab, item }] : [];
      }),
    [tabs, itemByHref],
  );

  // ── scroll of the work area, kept per tab + path (memory only) ──
  const scrollByTab = useRef(new Map<string, number>());
  const scrollKey = activeKey ? `${activeKey}|${pathname}` : null;
  const scrollKeyRef = useRef<{ key: string | null; path: string | null }>({ key: null, path: null });
  useEffect(() => {
    scrollByTab.current.clear();
  }, [owner]);
  useEffect(() => {
    const main = document.getElementById("main-content");
    if (!main) return;
    const onScroll = () => {
      const { key, path } = scrollKeyRef.current;
      if (key && path === window.location.pathname) scrollByTab.current.set(key, main.scrollTop);
    };
    main.addEventListener("scroll", onScroll, { passive: true });
    return () => main.removeEventListener("scroll", onScroll);
  }, []);
  useEffect(() => {
    scrollKeyRef.current = { key: scrollKey, path: pathname };
    const main = document.getElementById("main-content");
    const target = scrollKey ? scrollByTab.current.get(scrollKey) ?? 0 : 0;
    if (!main || target <= 0) return;
    // data loads after the page: retry for ~1.5 s, stop on the first user input
    let tries = 0;
    let frame = 0;
    const stop = () => cancelAnimationFrame(frame);
    const apply = () => {
      main.scrollTop = target;
      if (Math.abs(main.scrollTop - target) > 2 && tries++ < 90) frame = requestAnimationFrame(apply);
    };
    frame = requestAnimationFrame(apply);
    const events = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
    events.forEach((name) => main.addEventListener(name, stop, { passive: true, once: true }));
    return () => {
      stop();
      events.forEach((name) => main.removeEventListener(name, stop));
    };
  }, [scrollKey, pathname]);

  const go = (key: string) => {
    if (key !== activeKey && !confirmDiscardChanges()) return;
    const tab = tabs.find((t) => t.key === key);
    router.push(tab?.href ?? key);
  };

  const closeKeys = (keys: string[]) => {
    if (!keys.length) return;
    const drop = new Set(keys);
    // Closing the open screen leaves it: ask first if it has unsaved edits.
    if (activeKey && drop.has(activeKey) && !confirmDiscardChanges()) return;
    keys.forEach((key) =>
      scrollByTab.current.forEach((_, id) => {
        if (id.startsWith(`${key}|`)) scrollByTab.current.delete(id);
      }),
    );
    setState((prev) => ({ ...prev, tabs: prev.tabs.filter((t) => !drop.has(t.key)) }));
    if (activeKey && drop.has(activeKey)) {
      const remaining = visibleTabs.filter((t) => !drop.has(t.key));
      let target = neighborAfterClose(visibleTabs, activeKey, homeHref);
      if (target && target !== homeHref && drop.has(target)) target = remaining[remaining.length - 1]?.key ?? homeHref;
      if (target) router.push(target === homeHref ? target : visibleTabs.find((t) => t.key === target)?.href ?? target);
    }
  };

  // ── strip overflow: arrows + list when it does not fit ──
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);
  useLayoutEffect(() => {
    measure();
    const el = scrollerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [visibleTabs.length, measure]);
  useEffect(() => {
    scrollerRef.current
      ?.querySelector<HTMLElement>('[data-active="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeKey, visibleTabs.length]);
  const scrollBy = (dx: number) => scrollerRef.current?.scrollBy({ left: dx, behavior: "smooth" });

  // ── menus: all-tabs list, and per-tab actions (right click, Menu key, Shift+F10) ──
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const closeMenu = useCallback((returnFocus: boolean) => {
    setMenu(null);
    if (returnFocus) menuTriggerRef.current?.focus();
  }, []);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLElement>("button:not([disabled])")?.focus();
    const onPointer = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) closeMenu(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu(true);
      }
    };
    const onResize = () => closeMenu(false);
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [menu, closeMenu]);
  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not([disabled])"));
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home" ? 0
      : event.key === "End" ? buttons.length - 1
      : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };
  const openContextAt = (top: number, left: number, key: string, trigger: HTMLElement) => {
    menuTriggerRef.current = trigger;
    setMenu({ top, left: Math.max(8, Math.min(left, window.innerWidth - 248)), key });
  };
  const openList = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    menuTriggerRef.current = event.currentTarget;
    setMenu((prev) =>
      prev && prev.key === null ? null : { top: rect.bottom + 6, left: Math.max(8, rect.right - 248), key: null },
    );
  };
  const pick = (action: () => void) => {
    closeMenu(false);
    action();
  };

  if (!owner || (!homeItem && visibleTabs.length === 0)) return null;

  const onHome = !!homeHref && activeKey === homeHref;
  const refKey = menu?.key ?? activeKey;
  const refIndex = refKey ? visibleTabs.findIndex((t) => t.key === refKey) : -1;
  const total = visibleTabs.length + (homeItem ? 1 : 0);
  const showArrows = overflow.left || overflow.right;

  const tabClass = (active: boolean) =>
    cn(
      "group relative flex h-9 shrink-0 items-center rounded-lg border text-[13px] font-medium transition-[background,color,box-shadow] duration-150",
      active
        ? "border-transparent bg-[image:var(--tab-active-bg)] text-[var(--tab-active-fg)] shadow-[var(--tab-active-glow)]"
        : "border-[var(--tab-border)] bg-[var(--tab-bg)] text-[var(--tab-fg)] hover:border-primary/40 hover:text-foreground",
    );
  const linkClass =
    "flex h-full items-center gap-2 rounded-lg pl-3 pr-2 outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-1 focus-visible:ring-offset-background";
  const navButton =
    "flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-35";

  const onLinkClick = (key: string) => (event: ReactMouseEvent<HTMLAnchorElement>) => {
    // Ctrl/Cmd/Shift-click keeps the browser's "open in new tab/window".
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    go(key);
  };

  return (
    <nav aria-label="Abas de trabalho" className="app-worktabs flex min-w-0 flex-1 items-center gap-1.5">
      {homeItem ? (
        <div className={tabClass(onHome)} data-active={onHome ? "true" : "false"}>
          <a
            href={homeItem.href}
            className={cn(linkClass, "pr-3")}
            aria-current={onHome ? "page" : undefined}
            title={`${homeItem.label} (aba fixa)`}
            onClick={onLinkClick(homeItem.href)}
          >
            <homeItem.icon className="size-[15px]" aria-hidden />
            <span>Visão geral</span>
          </a>
        </div>
      ) : null}
      {showArrows ? (
        <button type="button" className={navButton} aria-label="Rolar abas para a esquerda" disabled={!overflow.left} onClick={() => scrollBy(-240)}>
          <ChevronLeft className="size-4" aria-hidden />
        </button>
      ) : null}
      <div
        ref={scrollerRef}
        onScroll={measure}
        className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {visibleTabs.map((tab) => {
          const active = tab.key === activeKey;
          const Icon = tab.item.icon;
          return (
            <div
              key={tab.key}
              className={tabClass(active)}
              data-active={active ? "true" : "false"}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  closeKeys([tab.key]);
                }
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                openContextAt(event.clientY, event.clientX, tab.key, event.currentTarget.querySelector("a") ?? event.currentTarget);
              }}
            >
              <a
                href={tab.href}
                className={linkClass}
                aria-current={active ? "page" : undefined}
                title={tab.item.label}
                onClick={onLinkClick(tab.key)}
                onKeyDown={(event) => {
                  if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    openContextAt(rect.bottom + 6, rect.left, tab.key, event.currentTarget);
                  }
                }}
              >
                <Icon className="size-[15px]" aria-hidden />
                <span className="max-w-40 truncate">{tab.item.label}</span>
              </a>
              <button
                type="button"
                aria-label={`Fechar aba ${tab.item.label}`}
                title="Fechar aba"
                onClick={() => closeKeys([tab.key])}
                className={cn(
                  "mr-1.5 flex size-5 items-center justify-center rounded opacity-70 outline-none transition hover:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/60",
                  active ? "hover:bg-black/10" : "hover:bg-muted",
                )}
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </div>
          );
        })}
      </div>
      {showArrows ? (
        <button type="button" className={navButton} aria-label="Rolar abas para a direita" disabled={!overflow.right} onClick={() => scrollBy(240)}>
          <ChevronRight className="size-4" aria-hidden />
        </button>
      ) : null}
      {visibleTabs.length > 0 ? (
        <button
          type="button"
          className={cn(navButton, "w-auto gap-1 px-2 text-xs font-semibold tabular-nums")}
          aria-haspopup="menu"
          aria-expanded={menu?.key === null}
          aria-label={`Todas as abas abertas (${total})`}
          title="Todas as abas abertas"
          onClick={openList}
        >
          <List className="size-4" aria-hidden />
          {total}
        </button>
      ) : null}

      {menu ? (
        <div
          ref={menuRef}
          role="menu"
          aria-label={menu.key ? "Ações da aba" : "Abas abertas"}
          onKeyDown={onMenuKeyDown}
          onBlur={(event) => {
            // Tab / Shift+Tab out of the menu closes it.
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) closeMenu(false);
          }}
          style={{ top: menu.top, left: menu.left }}
          className="fixed z-50 w-60 rounded-xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg"
        >
          {menu.key === null ? (
            <>
              {homeItem ? (
                <button type="button" role="menuitem" className={MENU_ITEM} aria-current={onHome ? "page" : undefined} onClick={() => pick(() => go(homeItem.href))}>
                  <homeItem.icon className="size-4" aria-hidden /> Visão geral
                </button>
              ) : null}
              {visibleTabs.map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  role="menuitem"
                  className={MENU_ITEM}
                  aria-current={tab.key === activeKey ? "page" : undefined}
                  onClick={() => pick(() => go(tab.key))}
                >
                  <tab.item.icon className="size-4" aria-hidden /> {tab.item.label}
                </button>
              ))}
              <hr className="my-1.5 border-border" />
            </>
          ) : (
            <button type="button" role="menuitem" className={MENU_ITEM} onClick={() => pick(() => closeKeys([menu.key!]))}>
              Fechar aba
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className={MENU_ITEM}
            disabled={refIndex < 0 || visibleTabs.length < 2}
            onClick={() => pick(() => closeKeys(visibleTabs.filter((t) => t.key !== refKey).map((t) => t.key)))}
          >
            Fechar outras abas
          </button>
          <button
            type="button"
            role="menuitem"
            className={MENU_ITEM}
            disabled={refIndex < 0 || refIndex === visibleTabs.length - 1}
            onClick={() => pick(() => closeKeys(visibleTabs.slice(refIndex + 1).map((t) => t.key)))}
          >
            Fechar abas à direita
          </button>
          <button type="button" role="menuitem" className={MENU_ITEM} onClick={() => pick(() => closeKeys(visibleTabs.map((t) => t.key)))}>
            Fechar todas, exceto a inicial
          </button>
        </div>
      ) : null}
    </nav>
  );
}
