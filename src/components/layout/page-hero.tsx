import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

/**
 * Page header: theme icon, title, one useful line, breadcrumb and the
 * page's actions on the right. Colors come from the --hero-* tokens.
 */
export function PageHero({
  icon: Icon,
  title,
  description,
  section,
  count,
  countTitle,
  keepZeroCount = false,
  actions,
  className,
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
  /** Breadcrumb parent (sidebar section), e.g. "Atendimento". */
  section?: string;
  /** Small count chip next to the title. */
  count?: number;
  /** Tooltip of the count chip (e.g. "3 open tasks"). */
  countTitle?: string;
  /** Show the chip even at 0 (by default 0 hides it). */
  keepZeroCount?: boolean;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("page-hero flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl px-4 py-3.5 sm:px-5", className)}>
      <span className="page-hero-icon flex size-11 shrink-0 items-center justify-center rounded-xl text-white">
        <Icon className="size-5" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        {section ? (
          <p className="text-[11.5px] font-medium text-muted-foreground">
            {section} <span aria-hidden>/</span> <span className="font-semibold text-foreground">{title}</span>
          </p>
        ) : null}
        <div className="flex items-center gap-2">
          <h1 className="truncate text-xl font-bold tracking-tight text-foreground">{title}</h1>
          {count !== undefined && (count > 0 || keepZeroCount) ? (
            <span title={countTitle} className="rounded-full bg-primary-soft px-2 py-0.5 text-[11px] font-bold tabular-nums text-primary-readable">
              {count}
            </span>
          ) : null}
        </div>
        {description ? <p className="truncate text-[13px] text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="ml-auto flex flex-wrap items-center gap-1.5">{actions}</div> : null}
    </div>
  );
}
