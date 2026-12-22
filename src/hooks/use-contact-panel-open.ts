"use client";

import { useCallback, useSyncExternalStore } from "react";

/** Pre-redesign key (one value for every user of the browser); still read as a fallback. */
const LEGACY_KEY = "wacrm:inbox:contact-panel-open";

export function contactPanelKey(userId: string): string {
  return `sempre:inbox:contact-panel-open:${userId}`;
}

/** Remembered visibility for this user; `true` when unknown or storage is blocked. */
export function readContactPanelOpen(userId: string | null | undefined): boolean {
  try {
    const stored =
      (userId ? window.localStorage.getItem(contactPanelKey(userId)) : null) ??
      window.localStorage.getItem(LEGACY_KEY);
    return stored === null ? true : stored === "true";
  } catch {
    return true;
  }
}

export function writeContactPanelOpen(userId: string | null | undefined, open: boolean): void {
  try {
    window.localStorage.setItem(userId ? contactPanelKey(userId) : LEGACY_KEY, String(open));
  } catch {
    /* remembering is a convenience only */
  }
}

const listeners = new Set<() => void>();
// Choices made while storage is blocked still have to flip the panel.
const memory = new Map<string, boolean>();

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  window.addEventListener("storage", onChange);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onChange);
  };
}

/**
 * Contact panel shown/hidden, remembered per user. Starts `true` on the
 * server and reconciles after hydration (reading storage in the initializer
 * would be a hydration mismatch).
 */
export function useContactPanelOpen(userId: string | null | undefined) {
  const open = useSyncExternalStore(
    subscribe,
    () => memory.get(userId ?? "") ?? readContactPanelOpen(userId),
    () => true,
  );
  const toggle = useCallback(() => {
    const next = !(memory.get(userId ?? "") ?? readContactPanelOpen(userId));
    writeContactPanelOpen(userId, next);
    if (readContactPanelOpen(userId) === next) memory.delete(userId ?? "");
    else memory.set(userId ?? "", next);
    listeners.forEach((l) => l());
  }, [userId]);
  return [open, toggle] as const;
}
