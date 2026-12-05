"use client";

import { useEffect } from "react";

/**
 * Unsaved-changes registry. A screen with a dirty form calls
 * `useUnsavedChanges(dirty)`; the tab bar and the sidebar call
 * `confirmDiscardChanges()` before leaving the current screen, and the
 * browser asks before a reload / window close (beforeunload).
 * Modal dialogs don't need it: they block the shell while open.
 */
let dirtyCount = 0;

export const DISCARD_MESSAGE = "Há alterações não salvas nesta tela. Sair e descartar as alterações?";

export function hasUnsavedChanges(): boolean {
  return dirtyCount > 0;
}

/** True when it is fine to leave the current screen. */
export function confirmDiscardChanges(): boolean {
  return dirtyCount === 0 || window.confirm(DISCARD_MESSAGE);
}

function onBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault(); // shows the browser's native "leave site?" prompt
  // Older browsers only prompt when returnValue is set.
  event.returnValue = "";
}

export function useUnsavedChanges(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    // One shared listener: added on the first dirty screen, removed after the last.
    if (dirtyCount++ === 0) window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      if (--dirtyCount === 0) window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [dirty]);
}
