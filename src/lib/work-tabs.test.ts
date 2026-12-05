import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  belongsTo,
  clearAllStoredTabs,
  isSafeHref,
  neighborAfterClose,
  readTabs,
  tabHrefFor,
  upsertTab,
  writeTabs,
} from "./work-tabs";

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
    clear: () => map.clear(),
  };
}

beforeEach(() => {
  vi.stubGlobal("sessionStorage", memoryStorage());
});

describe("isSafeHref", () => {
  it("accepts internal app paths only", () => {
    expect(isSafeHref("/contacts")).toBe(true);
    expect(isSafeHref("/contacts?q=ana")).toBe(true);
    for (const bad of ["//evil.com", "https://evil.com", "/x/../y", "/a\\b", "javascript:alert(1)", "/a\u0000", 42, null]) {
      expect(isSafeHref(bad)).toBe(false);
    }
    expect(isSafeHref(`/a${"x".repeat(600)}`)).toBe(false);
  });
});

describe("belongsTo / tabHrefFor", () => {
  it("matches the item's own route and its sub-routes, not look-alikes", () => {
    expect(belongsTo("/contacts", "/contacts/42")).toBe(true);
    expect(belongsTo("/contacts", "/contacts?q=a")).toBe(true);
    expect(belongsTo("/contacts", "/contactsx")).toBe(false);
  });

  it("drops one-shot params and keeps the rest", () => {
    expect(tabHrefFor("/settings", "/settings", "code=abc&state=x&tab=team")).toBe("/settings?tab=team");
    expect(tabHrefFor("/contacts", "/contacts", "new=1")).toBe("/contacts");
    expect(tabHrefFor("/contacts", "/inbox", "")).toBeNull();
  });
});

describe("upsertTab", () => {
  it("adds once, updates the address, never adds home", () => {
    let tabs = upsertTab([], "/contacts", "/contacts", "/dashboard");
    tabs = upsertTab(tabs, "/contacts", "/contacts/7", "/dashboard");
    expect(tabs).toEqual([{ key: "/contacts", href: "/contacts/7" }]);
    expect(upsertTab(tabs, "/dashboard", "/dashboard", "/dashboard")).toBe(tabs);
    expect(upsertTab(tabs, "/contacts", "/inbox", "/dashboard")).toBe(tabs);
  });

  it("caps the bar at 30 tabs, dropping the oldest", () => {
    let tabs: ReturnType<typeof upsertTab> = [];
    for (let i = 0; i < 35; i++) tabs = upsertTab(tabs, `/p${i}`, `/p${i}`, null);
    expect(tabs).toHaveLength(30);
    expect(tabs[0].key).toBe("/p5");
  });
});

describe("neighborAfterClose", () => {
  const tabs = [{ key: "/a" }, { key: "/b" }, { key: "/c" }];
  it("prefers the right tab, then the left, then home", () => {
    expect(neighborAfterClose(tabs, "/b", "/home")).toBe("/c");
    expect(neighborAfterClose(tabs, "/c", "/home")).toBe("/b");
    expect(neighborAfterClose([{ key: "/a" }], "/a", "/home")).toBe("/home");
  });
});

describe("storage", () => {
  it("keeps tabs per owner and clears all of them on sign-out", () => {
    writeTabs("acc1:u1", [{ key: "/contacts", href: "/contacts" }]);
    writeTabs("acc1:u2", [{ key: "/tasks", href: "/tasks" }]);
    sessionStorage.setItem("other", "keep");
    expect(readTabs("acc1:u1")).toEqual([{ key: "/contacts", href: "/contacts" }]);
    expect(readTabs("acc1:u2")).toEqual([{ key: "/tasks", href: "/tasks" }]);
    expect(readTabs(null)).toEqual([]);
    clearAllStoredTabs();
    expect(readTabs("acc1:u1")).toEqual([]);
    expect(readTabs("acc1:u2")).toEqual([]);
    expect(sessionStorage.getItem("other")).toBe("keep");
  });

  it("ignores tampered or broken stored data", () => {
    sessionStorage.setItem("wacrm.worktabs:o", "not json");
    expect(readTabs("o")).toEqual([]);
    sessionStorage.setItem(
      "wacrm.worktabs:o",
      JSON.stringify([
        { key: "/contacts", href: "//evil.com" },
        { key: "/contacts", href: "/inbox" },
        { key: "/tasks", href: "/tasks?x=1" },
        null,
      ]),
    );
    expect(readTabs("o")).toEqual([{ key: "/tasks", href: "/tasks?x=1" }]);
  });
});
