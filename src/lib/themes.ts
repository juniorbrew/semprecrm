/**
 * Single source of truth for the color-theme catalog.
 *
 * The CSS variables live in `src/app/globals.css`: each theme block
 * (`html[data-theme="<id>"]`) defines only its raw palette (`--th-*`);
 * the mapping from palette to app tokens (--primary, --nav-*, …) is
 * written once per mode. Adding a theme = one palette block there +
 * one entry below. The order here drives the pickers.
 */

export const THEME_IDS = [
  "azul",
  "verde",
  "azul-escuro",
  "vermelho",
  "laranja",
  "preto",
] as const;

export type ThemeId = (typeof THEME_IDS)[number];

/** Official default ("Azul claro"). */
export const DEFAULT_THEME: ThemeId = "azul";

/**
 * Theme last APPLIED in this browser (read by the no-flash boot
 * script). Trying a color in the picker does not write it; only the
 * user's saved color (or the default) does.
 */
export const STORAGE_KEY = "wacrm.theme";

/** The user's saved color (COR PADRÃO), one per `<account>:<user>`. */
export function savedThemeKey(owner: string): string {
  return `${STORAGE_KEY}:${owner}`;
}

export function readSavedTheme(owner: string | null): ThemeId | null {
  if (!owner) return null;
  try {
    const value = localStorage.getItem(savedThemeKey(owner));
    return isThemeId(value) ? value : null;
  } catch {
    return null;
  }
}

const SAVED_EVENT = "wacrm:saved-theme";

export function writeSavedTheme(owner: string | null, theme: ThemeId | null): void {
  if (!owner) return;
  try {
    if (theme) localStorage.setItem(savedThemeKey(owner), theme);
    else localStorage.removeItem(savedThemeKey(owner));
  } catch {
    // private browsing: the choice still applies for this tab
  }
  window.dispatchEvent(new Event(SAVED_EVENT));
}

/**
 * Saved color to apply for this owner. Before per-user colors existed the
 * choice lived only in the device key: the first owner seen on this device
 * (no per-user key at all yet) adopts it instead of losing it.
 */
export function resolveSavedTheme(owner: string): ThemeId | null {
  const saved = readSavedTheme(owner);
  if (saved) return saved;
  try {
    const legacy = localStorage.getItem(STORAGE_KEY);
    let anyOwnerSaved = false;
    for (let i = 0; i < localStorage.length && !anyOwnerSaved; i++) {
      anyOwnerSaved = localStorage.key(i)?.startsWith(`${STORAGE_KEY}:`) ?? false;
    }
    if (!anyOwnerSaved && isThemeId(legacy) && legacy !== DEFAULT_THEME) {
      writeSavedTheme(owner, legacy);
      return legacy;
    }
  } catch {
    // storage blocked: official default
  }
  return null;
}

/** For useSyncExternalStore: saved color changed here or in another tab. */
export function subscribeSavedTheme(onChange: () => void): () => void {
  window.addEventListener(SAVED_EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(SAVED_EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

/**
 * MODE — light/dark, orthogonal to the color theme
 * (`html[data-mode]`). Light is the default: a white work area.
 */
export const MODES = ["light", "dark"] as const;

export type Mode = (typeof MODES)[number];

export const DEFAULT_MODE: Mode = "light";

export const MODE_STORAGE_KEY = "wacrm.mode";

export function isMode(value: unknown): value is Mode {
  return (
    typeof value === "string" && (MODES as ReadonlyArray<string>).includes(value)
  );
}

export interface ThemeMeta {
  id: ThemeId;
  name: string;
  tagline: string;
  /** Picker swatch; mirrors `--th-primary` of the same theme. */
  swatch: string;
}

export const THEMES: ReadonlyArray<ThemeMeta> = [
  { id: "azul", name: "Azul claro", tagline: "Oficial — limpo e profissional.", swatch: "#2563EB" },
  { id: "verde", name: "Verde", tagline: "Tons de crescimento, calmos.", swatch: "#11833F" },
  { id: "azul-escuro", name: "Azul escuro", tagline: "Sóbrio e corporativo.", swatch: "#142D59" },
  { id: "vermelho", name: "Vermelho", tagline: "Forte e marcante.", swatch: "#991B1B" },
  { id: "laranja", name: "Laranja", tagline: "Quente e acolhedor.", swatch: "#C25B15" },
  { id: "preto", name: "Preto Premium", tagline: "Preto verdadeiro com destaque azul.", swatch: "#141414" },
];

export function isThemeId(value: unknown): value is ThemeId {
  return (
    typeof value === "string" &&
    (THEME_IDS as ReadonlyArray<string>).includes(value)
  );
}
