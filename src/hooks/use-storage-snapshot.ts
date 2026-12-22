"use client";

import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  window.addEventListener("storage", onChange);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onChange);
  };
}

/** Call after writing to local/session storage so every `useStorageSnapshot` re-reads. */
export function notifyStorageSnapshot(): void {
  listeners.forEach((listener) => listener());
}

/**
 * Browser storage as an external store: `serverValue` on the server and the
 * first hydration pass, the real value right after (no hydration mismatch).
 * `read` must return a primitive (or a stable reference).
 */
export function useStorageSnapshot<T>(read: () => T, serverValue: T): T {
  return useSyncExternalStore(subscribe, read, () => serverValue);
}
