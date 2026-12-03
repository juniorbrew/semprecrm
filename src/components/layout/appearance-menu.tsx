"use client";

import Link from "next/link";
import { ChevronDown, House, Moon, RotateCcw } from "lucide-react";
import type { ReactNode } from "react";

import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useTheme } from "@/hooks/use-theme";
import {
  DEFAULT_THEME,
  THEMES,
  isThemeId,
  writeSavedTheme,
  type ThemeId,
} from "@/lib/themes";
import { cn } from "@/lib/utils";

const LABEL = "px-2 pt-2 pb-1 text-[10.5px] font-bold uppercase tracking-[0.08em] text-muted-foreground";

interface AppearanceMenuProps {
  /** `<account>:<user>` — whose saved color this is. */
  owner: string | null;
  /** Saved color (COR PADRÃO) of the owner; null = official default. */
  savedTheme: ThemeId | null;
  /** Called after the saved color was written (the owner re-reads it). */
  onSavedThemeChange: () => void;
  homeHref: string;
  /** The logo (icon + app name) that opens the menu. */
  children: ReactNode;
  collapsed?: boolean;
}

/**
 * Appearance picker on the logo: mode, the six color themes and the
 * per-user saved color. Picking a color only previews it (nothing is
 * stored); "Cor padrão" saves the current color for this user;
 * "Restaurar padrão oficial" goes back to Azul claro, keeping the mode.
 */
export function AppearanceMenu({
  owner,
  savedTheme,
  onSavedThemeChange,
  homeHref,
  children,
  collapsed = false,
}: AppearanceMenuProps) {
  const { theme, setTheme, mode, setMode } = useTheme();
  const isSavedCurrent = savedTheme === theme;

  const saveCurrent = (checked: boolean) => {
    const next = checked ? theme : null;
    writeSavedTheme(owner, next);
    onSavedThemeChange();
    // Saving makes it the color the next page load starts with.
    if (checked) setTheme(theme);
  };

  const restoreOfficial = () => {
    writeSavedTheme(owner, null);
    onSavedThemeChange();
    setTheme(DEFAULT_THEME);
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label="Início e aparência"
        title="Início e aparência"
        className={cn(
          "flex min-w-0 items-center gap-2 rounded-lg px-1 py-1 text-[var(--nav-fg)] outline-none transition-colors hover:bg-[var(--nav-hover)] focus-visible:ring-2 focus-visible:ring-white/70 data-popup-open:bg-[var(--nav-hover)]",
          collapsed && "justify-center",
        )}
      >
        {children}
        {collapsed ? null : <ChevronDown className="size-3.5 shrink-0 opacity-70" aria-hidden />}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="bottom"
        sideOffset={6}
        className="w-60 bg-popover text-popover-foreground ring-border"
      >
        <DropdownMenuItem render={<Link href={homeHref} />}>
          <House />
          Início
        </DropdownMenuItem>

        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel className={LABEL}>Aparência</DropdownMenuLabel>
          <DropdownMenuCheckboxItem
            checked={mode === "dark"}
            onCheckedChange={(checked) => setMode(checked ? "dark" : "light")}
            closeOnClick={false}
          >
            <Moon />
            Modo escuro
          </DropdownMenuCheckboxItem>
        </DropdownMenuGroup>

        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel className={LABEL}>Cores</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={theme}
            onValueChange={(value) => {
              if (isThemeId(value)) setTheme(value, { remember: false });
            }}
          >
            {THEMES.map((option) => (
              <DropdownMenuRadioItem key={option.id} value={option.id} closeOnClick={false}>
                <span
                  aria-hidden
                  className="size-3.5 shrink-0 rounded-full ring-1 ring-black/15 ring-inset dark:ring-white/20"
                  style={{ background: option.swatch }}
                />
                <span className="flex-1 truncate">{option.name}</span>
                {option.id === DEFAULT_THEME ? (
                  <span className="text-[10px] text-muted-foreground">Oficial</span>
                ) : null}
                {option.id === savedTheme ? (
                  <span
                    title="Sua cor padrão"
                    className="rounded-full border border-primary/40 bg-primary-soft px-1.5 text-[9.5px] font-bold uppercase tracking-wider text-primary-readable"
                  >
                    Padrão
                  </span>
                ) : null}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>

        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel className={LABEL}>Preferência</DropdownMenuLabel>
          <DropdownMenuCheckboxItem
            checked={isSavedCurrent}
            onCheckedChange={saveCurrent}
            closeOnClick={false}
            disabled={!owner}
            className="font-semibold uppercase tracking-wide text-[12px]"
          >
            Cor padrão
          </DropdownMenuCheckboxItem>
          <DropdownMenuItem onClick={restoreOfficial} closeOnClick={false} className="text-[12.5px]">
            <RotateCcw />
            Restaurar padrão oficial
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
