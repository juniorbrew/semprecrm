import { beforeEach, describe, expect, it, vi } from "vitest";

import { readSavedTheme, subscribeSavedTheme, writeSavedTheme } from "./themes";
import { confirmDiscardChanges, hasUnsavedChanges } from "./unsaved-changes";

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
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("window", new EventTarget());
});

describe("saved color (COR PADRÃO)", () => {
  it("is kept per account + user", () => {
    writeSavedTheme("acc1:u1", "verde");
    expect(readSavedTheme("acc1:u1")).toBe("verde");
    expect(readSavedTheme("acc1:u2")).toBeNull();
    expect(readSavedTheme("acc2:u1")).toBeNull();
    expect(readSavedTheme(null)).toBeNull();
  });

  it("restoring the official default removes it", () => {
    writeSavedTheme("acc1:u1", "preto");
    writeSavedTheme("acc1:u1", null);
    expect(readSavedTheme("acc1:u1")).toBeNull();
  });

  it("ignores values that are not a known theme", () => {
    localStorage.setItem("wacrm.theme:acc1:u1", "roxo");
    expect(readSavedTheme("acc1:u1")).toBeNull();
  });

  it("tells subscribers when it changes", () => {
    const onChange = vi.fn();
    const unsubscribe = subscribeSavedTheme(onChange);
    writeSavedTheme("acc1:u1", "laranja");
    expect(onChange).toHaveBeenCalledTimes(1);
    unsubscribe();
    writeSavedTheme("acc1:u1", "azul");
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("does nothing without a signed-in owner", () => {
    const onChange = vi.fn();
    subscribeSavedTheme(onChange);
    writeSavedTheme(null, "verde");
    expect(onChange).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });
});

describe("unsaved changes", () => {
  it("leaves freely when nothing is dirty", () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("window", Object.assign(new EventTarget(), { confirm }));
    expect(hasUnsavedChanges()).toBe(false);
    expect(confirmDiscardChanges()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("color chosen before per-user colors", () => {
  it("the first user on the device keeps it; later users start official", async () => {
    const { resolveSavedTheme } = await import("./themes");
    localStorage.setItem("wacrm.theme", "vermelho");
    expect(resolveSavedTheme("acc1:u1")).toBe("vermelho");
    expect(readSavedTheme("acc1:u1")).toBe("vermelho");
    expect(resolveSavedTheme("acc1:u2")).toBeNull();
  });

  it("the official default is not turned into a saved color", async () => {
    const { resolveSavedTheme } = await import("./themes");
    localStorage.setItem("wacrm.theme", "azul");
    expect(resolveSavedTheme("acc1:u1")).toBeNull();
    expect(localStorage.length).toBe(1);
  });
});
