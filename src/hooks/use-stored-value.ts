"use client";

import { useState } from "react";

import { notifyStorageSnapshot, useStorageSnapshot } from "@/hooks/use-storage-snapshot";

/**
 * A per-user (or per-device) preference kept in browser storage. Reads through
 * `useStorageSnapshot` (server value on the first pass, the stored one right
 * after hydration); a choice made here wins even when storage is blocked.
 * `key` identifies whose value it is: changing it drops the local choice.
 */
export function useStoredValue<T extends string | number | boolean>(
  key: string | null | undefined,
  read: () => T,
  write: (value: T) => void,
  serverValue: T,
): readonly [T, (next: T) => void] {
  const stored = useStorageSnapshot(read, serverValue);
  const [choice, setChoice] = useState<{ key: string | null | undefined; value: T } | null>(null);
  const value = choice && choice.key === key ? choice.value : stored;
  const set = (next: T) => {
    setChoice({ key, value: next });
    write(next);
    notifyStorageSnapshot();
  };
  return [value, set] as const;
}
