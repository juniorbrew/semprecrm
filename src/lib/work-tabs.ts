/**
 * Work tabs (top bar) — pure logic, no React.
 *
 * Each tab is a sidebar item (`key` = the item's href) and remembers the
 * last address visited inside it (`href`), so going back to the tab lands
 * where the user was (filters in the URL, an open record). Only internal
 * app paths are kept, in sessionStorage per `<account>:<user>`, cleared on
 * sign-out; one-shot params (OAuth returns, "open this…") never are.
 * Ported from SempreDesk VISUAL-MODERNIZATION-001 (work-tabs.ts).
 */
export interface WorkTab {
  key: string;
  href: string;
}

const STORAGE_PREFIX = "wacrm.worktabs:";
const MAX_TABS = 30;
const MAX_HREF = 512;

/** Consumed once by the page: replaying them would repeat the action. */
const TRANSIENT_PARAMS = ["code", "state", "error", "error_description", "token", "integration", "provider", "pending", "reason", "new"];

/** `/x`, `/x/…` or `/x?…` — no `//`, backslash, `..` or control char. */
export function isSafeHref(href: unknown): href is string {
  return (
    typeof href === "string" &&
    href.length <= MAX_HREF &&
    /^\/[a-z]/i.test(href) &&
    !/[\\\u0000-\u001f]|\.\./.test(href)
  );
}

const basePath = (href: string) => href.split(/[?#]/)[0];

/** The address belongs to the tab's item (same base route). */
export function belongsTo(key: string, href: string): boolean {
  const base = basePath(key);
  const path = basePath(href);
  return path === base || path.startsWith(`${base}/`);
}

/** Address to keep in the tab for the current URL; `null` if not keepable. */
export function tabHrefFor(key: string, pathname: string, query: string): string | null {
  const params = new URLSearchParams(query);
  TRANSIENT_PARAMS.forEach((name) => params.delete(name));
  const rest = params.toString();
  const href = rest ? `${pathname}?${rest}` : pathname;
  return isSafeHref(href) && belongsTo(key, href) ? href : null;
}

export function readTabs(owner: string | null): WorkTab[] {
  if (!owner) return [];
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(STORAGE_PREFIX + owner) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (t): t is WorkTab =>
          !!t && isSafeHref((t as WorkTab).key) && isSafeHref((t as WorkTab).href) && belongsTo((t as WorkTab).key, (t as WorkTab).href),
      )
      .slice(0, MAX_TABS);
  } catch {
    return [];
  }
}

export function writeTabs(owner: string | null, tabs: WorkTab[]): void {
  if (!owner) return;
  try {
    sessionStorage.setItem(STORAGE_PREFIX + owner, JSON.stringify(tabs));
  } catch {
    // storage full / disabled: tabs still work for this page
  }
}

/** Sign-out: drop every stored tab list in this browser tab. */
export function clearAllStoredTabs(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(STORAGE_PREFIX)) keys.push(key);
    }
    keys.forEach((key) => sessionStorage.removeItem(key));
  } catch {
    // nothing to clear
  }
}

/** Opens (or just activates) the item's tab with the current address. The home tab never enters the list. */
export function upsertTab(tabs: WorkTab[], key: string, href: string, homeKey: string | null): WorkTab[] {
  if (key === homeKey || !isSafeHref(href) || !belongsTo(key, href)) return tabs;
  const index = tabs.findIndex((t) => t.key === key);
  if (index >= 0) {
    if (tabs[index].href === href) return tabs;
    const next = tabs.slice();
    next[index] = { key, href };
    return next;
  }
  // past the cap the oldest (leftmost) leaves: the bar never grows forever
  return [...tabs, { key, href }].slice(-MAX_TABS);
}

/** Tab that takes over when the active one closes: the right one, else the left one, else home. */
export function neighborAfterClose(tabs: ReadonlyArray<{ key: string }>, key: string, homeKey: string | null): string | null {
  const index = tabs.findIndex((t) => t.key === key);
  const right = tabs[index + 1];
  const left = tabs[index - 1];
  return (right ?? left)?.key ?? homeKey;
}
