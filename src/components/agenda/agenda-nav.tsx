"use client";

// Agenda | Pacotes | Comissões | Caixa — the tabs above the calendar. Caixa is for admins only (the API also refuses others).

import Link from "next/link";
import { usePathname } from "next/navigation";

import { useCan } from "@/hooks/use-can";
import { useLanguage } from "@/hooks/use-language";
import { cn } from "@/lib/utils";

export function AgendaNav() {
  const { t } = useLanguage();
  const pathname = usePathname();
  const isAdmin = useCan("edit-settings");
  const tabs = [
    { href: "/agenda", label: t("Calendar") },
    { href: "/agenda/pacotes", label: t("Packages") },
    { href: "/agenda/comissoes", label: t("Commissions") },
    ...(isAdmin ? [{ href: "/agenda/caixa", label: t("Cash register") }] : []),
  ];
  // Only worth a bar when there is more than the calendar to go to.
  return (
    <nav aria-label={t("Agenda sections")} className="flex gap-1 border-b border-border px-1 pb-2 pt-1">
      {tabs.map((tab) => {
        const active = tab.href === "/agenda" ? pathname === "/agenda" : pathname.startsWith(tab.href);
        return (
          <Link
            key={tab.href}
            href={tab.href}
            aria-current={active ? "page" : undefined}
            className={cn(
              "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
              active ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}
          >
            {tab.label}
          </Link>
        );
      })}
    </nav>
  );
}
