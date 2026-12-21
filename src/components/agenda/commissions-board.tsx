"use client";

// Agenda → Comissões (migration 119): commission per professional over a period. Admin and owner see everyone;
// a professional linked to a user sees only their own line (the database function decides, not this screen).
// Each row opens that professional's closings. Rows are cards, not a table, so 393 px wide needs no side scroll.

import { useCallback, useEffect, useState } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCan } from "@/hooks/use-can";
import { useLanguage } from "@/hooks/use-language";
import { brl } from "@/lib/booking-deposits/money";
import type { CommissionLine, CommissionRow } from "@/lib/booking-cash/service";
import { cn } from "@/lib/utils";

import { agendaFetch } from "./use-agenda-config";

interface Answer {
  from: string;
  to: string;
  timezone: string;
  rows?: CommissionRow[];
  lines?: CommissionLine[];
}

const dateTime = (iso: string, tz: string) =>
  new Intl.DateTimeFormat("pt-BR", { timeZone: tz, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

export function CommissionsBoard() {
  const { t } = useLanguage();
  const isAdmin = useCan("edit-settings");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [data, setData] = useState<Answer | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  // Lines are tagged with the professional they were asked for: an answer that arrives late for another one is ignored.
  const [lines, setLines] = useState<{ resourceId: string; rows: CommissionLine[] } | null>(null);
  const LINES_LIMIT = 500; // same as the database function

  // The first load has no period: the server answers with the current month in the account time zone.
  const fetchPeriod = useCallback(
    (f?: string, tt?: string) => {
      const qs = f && tt ? `?from=${f}&to=${tt}` : "";
      return agendaFetch<Answer>(`/api/agenda/comissoes${qs}`)
        .then((res) => {
          setData(res);
          setFrom(res.from);
          setTo(res.to);
        })
        .catch((err) => {
          setFailed(true);
          toast.error(err instanceof Error ? err.message : t("Could not load. Try again."));
        })
        .finally(() => {
          setLoading(false);
        });
    },
    [t],
  );
  // Asking for a period shows the loading state first (the first load starts in it).
  const load = (f?: string, tt?: string) => {
    setLoading(true);
    setFailed(false);
    setOpenId(null);
    return fetchPeriod(f, tt);
  };

  useEffect(() => {
    void fetchPeriod();
  }, [fetchPeriod]);

  async function toggle(row: CommissionRow) {
    if (!row.resource_id) return;
    if (openId === row.resource_id) {
      setOpenId(null);
      return;
    }
    const id = row.resource_id;
    setOpenId(id);
    setLines(null);
    try {
      // The period that is on screen (the applied one), not what is typed in the boxes and not yet applied.
      const res = await agendaFetch<Answer>(`/api/agenda/comissoes?from=${data?.from}&to=${data?.to}&resource_id=${id}`);
      setLines({ resourceId: id, rows: res.lines ?? [] });
    } catch (err) {
      setOpenId((cur) => (cur === id ? null : cur));
      toast.error(err instanceof Error ? err.message : t("Could not load. Try again."));
    }
  }

  const rows = data?.rows ?? [];
  const total = rows.reduce((a, r) => a + r.commission_cents, 0);
  const noun = (n: number) => `${n} ${n === 1 ? t("attendance") : t("attendances")}`;

  return (
    <div className="mx-auto w-full max-w-3xl space-y-5 p-4 sm:p-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">{t("Commissions")}</h1>
        <p className="max-w-[62ch] text-sm text-muted-foreground">
          {t("How much each professional earned in commission over a period. The value is fixed when the bill is closed: changing the percent later does not change the past.")}
        </p>
      </header>

      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (from && to) void load(from, to);
        }}
      >
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          {t("Period start")}
          <Input type="date" required value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} className="h-9 w-40" />
        </label>
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          {t("Period end")}
          <Input type="date" required value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} className="h-9 w-40" />
        </label>
        <Button type="submit" size="sm" disabled={loading || !from || !to}>
          {loading ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null} {t("Apply")}
        </Button>
      </form>

      <p className="text-xs text-muted-foreground">
        {t("Base is the items minus the discount (the deposit counts).")} {!isAdmin && t("Only your own commission is shown.")}
      </p>

      {failed && !data ? (
        <div role="alert" className="text-sm text-destructive">
          {t("Could not load. Try again.")}{" "}
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
            {t("Try again")}
          </Button>
        </div>
      ) : loading && !data ? (
        <p className="inline-flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden="true" /> …
        </p>
      ) : rows.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">{t("No closed appointments in this period.")}</p>
      ) : (
        <>
          {isAdmin && rows.length > 1 && (
            <div className="flex items-baseline justify-between rounded-lg bg-muted px-4 py-3">
              <span className="text-sm text-muted-foreground">{t("Total commission")}</span>
              <span className="text-lg font-semibold tabular-nums text-foreground">{brl(total)}</span>
            </div>
          )}
          <ul className="divide-y divide-border rounded-lg border border-border bg-card">
            {rows.map((r) => {
              const key = r.resource_id ?? "none";
              const open = openId === r.resource_id && r.resource_id !== null;
              return (
                <li key={key}>
                  <button
                    type="button"
                    disabled={!r.resource_id}
                    aria-expanded={open}
                    onClick={() => void toggle(r)}
                    className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-foreground" data-no-translate={r.resource_name ? true : undefined}>
                        {r.resource_name ?? t("No professional")}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {noun(r.appointments)} · {t("Base")} {brl(r.base_cents)}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-xs text-muted-foreground">{t("Commission")}</p>
                      <p className="text-base font-semibold tabular-nums text-foreground">{brl(r.commission_cents)}</p>
                    </div>
                    {r.resource_id && <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} aria-hidden="true" />}
                  </button>
                  {open && (
                    <div className="border-t border-border bg-muted/30 px-4 py-2">
                      {lines === null || lines.resourceId !== r.resource_id ? (
                        <Loader2 className="my-2 size-4 animate-spin text-muted-foreground" aria-hidden="true" />
                      ) : (
                        <>
                        <ul className="divide-y divide-border">
                          {lines.rows.map((l) => (
                            <li key={l.closing_id} className="flex items-center gap-3 py-2 text-sm">
                              <div className="min-w-0 flex-1">
                                <p className="truncate text-foreground" data-no-translate>{l.title}</p>
                                <p className="text-xs text-muted-foreground">
                                  {dateTime(l.closed_at, data?.timezone ?? "America/Sao_Paulo")} · {t("Base")} {brl(l.base_cents)}
                                  {l.commission_percent != null ? ` · ${String(l.commission_percent).replace(".", ",")}%` : ` · ${t("No commission set")}`}
                                </p>
                              </div>
                              <span className="font-medium tabular-nums text-foreground">{brl(l.commission_cents)}</span>
                            </li>
                          ))}
                        </ul>
                        {lines.rows.length >= LINES_LIMIT && <p className="py-2 text-xs text-muted-foreground">{t("Showing the first 500")}</p>}
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}
