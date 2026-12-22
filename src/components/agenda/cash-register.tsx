"use client";

// Agenda → Caixa (migration 119, admin only): what came in on a day by payment method, the Pix deposits paid and
// refunded that day, the day's closings, and the drawer check ("Conferir caixa"). Checking closes the day: its
// bills cannot be reopened until an admin reopens the day. All sums come from the database.

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/hooks/use-auth";
import { useCan } from "@/hooks/use-can";
import { useLanguage } from "@/hooks/use-language";
import { parseMoneyStrict } from "@/lib/booking-deposits/closing-math";
import { brl } from "@/lib/booking-deposits/money";
import type { CashClosing, CashSummary } from "@/lib/booking-cash/service";
import { cn } from "@/lib/utils";

import { agendaFetch } from "./use-agenda-config";

interface Answer {
  summary: CashSummary;
  closings: CashClosing[];
}

const toInput = (cents: number) => (cents / 100).toFixed(2).replace(".", ",");
const shift = (day: string, by: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + by);
  return d.toISOString().slice(0, 10);
};
const hour = (iso: string, tz: string) => new Intl.DateTimeFormat("pt-BR", { timeZone: tz, hour: "2-digit", minute: "2-digit" }).format(new Date(iso));

export function CashRegister() {
  const { t } = useLanguage();
  const isAdmin = useCan("edit-settings");
  const { profileLoading } = useAuth();
  const [day, setDay] = useState("");
  // Only the newest load may write the screen, and an answer about another day is dropped.
  const seq = useRef(0);
  const dayRef = useRef("");
  const [data, setData] = useState<Answer | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState("");
  const [counted, setCounted] = useState("");
  const [note, setNote] = useState("");
  const [moneyError, setMoneyError] = useState(false);
  const [confirmReopen, setConfirmReopen] = useState(false);

  const resetForm = () => {
    setOpening("");
    setCounted("");
    setNote("");
    setMoneyError(false);
  };

  const fetchDay = useCallback(
    (d?: string) => {
      const mine = ++seq.current;
      return agendaFetch<Answer>(`/api/agenda/caixa${d ? `?day=${d}` : ""}`)
        .then((res) => {
          if (mine !== seq.current) return;
          if (res.summary.day !== dayRef.current) {
            // A different day: what was typed for the other day does not carry over.
            setOpening("");
            setCounted("");
            setNote("");
            setMoneyError(false);
          }
          dayRef.current = res.summary.day;
          setData(res);
          setDay(res.summary.day);
          setConfirmReopen(false);
        })
        .catch((err) => {
          if (mine !== seq.current) return;
          setFailed(true);
          toast.error(err instanceof Error ? err.message : t("Could not load. Try again."));
        })
        .finally(() => {
          if (mine === seq.current) setLoading(false);
        });
    },
    [t],
  );
  // Asking for a day shows the loading state first (the first load starts in it).
  const load = (d?: string) => {
    setLoading(true);
    setFailed(false);
    return fetchDay(d);
  };

  useEffect(() => {
    if (isAdmin) void fetchDay();
  }, [isAdmin, fetchDay]);

  // No "only admins" flash while the profile is still loading.
  if (profileLoading) return <Loader2 className="m-6 size-4 animate-spin text-muted-foreground" aria-hidden="true" />;
  if (!isAdmin) return <p className="p-6 text-sm text-muted-foreground">{t("Only admins can see the cash register.")}</p>;

  const s = data?.summary;
  const checked = s?.cash_day ?? null;
  const openingCents = opening.trim() ? parseMoneyStrict(opening) : 0;
  const countedCents = counted.trim() ? parseMoneyStrict(counted) : null;
  const valid = openingCents !== null && countedCents !== null;
  const expected = s && openingCents !== null ? openingCents + s.cash_cents : null;
  const diff = expected !== null && countedCents !== null ? countedCents - expected : null;

  async function post(path: string, body: unknown, done: string) {
    const postedDay = day;
    setBusy(true);
    try {
      const res = await agendaFetch<{ summary: CashSummary }>(path, { method: "POST", body: JSON.stringify(body) });
      toast.success(done);
      // The person may have moved to another day while this was saving: then the answer is not for this screen.
      if (res.summary.day !== dayRef.current) return;
      seq.current++; // a load that started before this answer is older than it
      setLoading(false);
      setData((d) => (d ? { ...d, summary: res.summary } : d));
      setConfirmReopen(false);
      resetForm();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("Could not load. Try again."));
      if (postedDay === dayRef.current) void load(postedDay);
    } finally {
      setBusy(false);
    }
  }

  const diffLabel = (n: number) => (n === 0 ? t("Matches exactly") : n > 0 ? `${t("Extra in the drawer")}: ${brl(n)}` : `${t("Missing in the drawer")}: ${brl(-n)}`);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-5 p-4 sm:p-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">{t("Cash register")}</h1>
        <p className="max-w-[62ch] text-sm text-muted-foreground">{t("What came in on the day, by payment method, and whether the cash in the drawer matches.")}</p>
      </header>

      <div className="flex items-end gap-2">
        <Button type="button" variant="outline" size="icon-sm" aria-label={t("Previous day")} disabled={loading || busy || !day} onClick={() => void load(shift(day, -1))}>
          <ChevronLeft className="size-4" />
        </Button>
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          {t("Day")}
          <Input type="date" value={day} disabled={busy} onChange={(e) => e.target.value && void load(e.target.value)} className="h-9 w-44" />
        </label>
        <Button type="button" variant="outline" size="icon-sm" aria-label={t("Next day")} disabled={loading || busy || !day} onClick={() => void load(shift(day, 1))}>
          <ChevronRight className="size-4" />
        </Button>
        {loading && <Loader2 className="mb-2 size-4 animate-spin text-muted-foreground" aria-hidden="true" />}
      </div>

      {failed && !s ? (
        <div role="alert" className="text-sm text-destructive">
          {t("Could not load. Try again.")}{" "}
          <Button type="button" variant="outline" size="sm" onClick={() => void load(day || undefined)}>
            {t("Try again")}
          </Button>
        </div>
      ) : s ? (
        <>
          <section aria-label={t("Received at the counter")} className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              [t("Cash"), s.cash_cents],
              [t("Card"), s.card_cents],
              [t("Pix (counter)"), s.pix_cents],
              [t("Other"), s.other_cents],
            ].map(([label, cents]) => (
              <div key={String(label)} className="rounded-lg border border-border bg-card p-3">
                <p className="text-xs text-muted-foreground">{label}</p>
                <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">{brl(Number(cents))}</p>
              </div>
            ))}
          </section>

          <dl className="grid gap-x-6 gap-y-2 rounded-lg bg-muted/50 p-4 text-sm sm:grid-cols-2">
            <Row label={t("Received at the counter")} value={brl(s.total_cents + (s.packages_counter_cents ?? 0) + (s.subscriptions_counter_cents ?? 0))} strong />
            <Row label={t("Appointments closed")} value={String(s.closings)} />
            <Row label={t("Packages sold")} value={`${brl(s.packages_counter_cents ?? 0)} (${s.packages_counter_count ?? 0})`} />
            <Row label={t("Subscriptions sold")} value={`${brl(s.subscriptions_counter_cents ?? 0)} (${s.subscriptions_counter_count ?? 0})`} />
            <Row label={t("Discounts given")} value={brl(s.discount_cents)} />
            <Row label={t("Deposits paid by Pix (Asaas)")} value={`${brl(s.deposits_paid_cents)} (${s.deposits_paid_count})`} />
            <Row label={t("Deposits refunded")} value={`${brl(s.deposits_refunded_cents)} (${s.deposits_refunded_count})`} />
            <Row label={t("Packages paid by Pix (Asaas)")} value={`${brl(s.packages_pix_cents ?? 0)} (${s.packages_pix_count ?? 0})`} />
            <Row label={t("Subscriptions paid by Pix (Asaas)")} value={`${brl(s.subscriptions_pix_cents ?? 0)} (${s.subscriptions_pix_count ?? 0})`} />
          </dl>
          <p className="-mt-3 text-xs text-muted-foreground">{t("Deposits, Pix packages and Asaas subscription payments go straight to the company's Asaas account and are not part of the counter total.")}</p>

          <section aria-labelledby="cash-check" className="space-y-3 rounded-lg border border-border p-4">
            <h2 id="cash-check" className="text-sm font-semibold text-foreground">{t("Check the register")}</h2>
            {checked ? (
              <div className="space-y-3 text-sm">
                <p className="font-medium text-foreground">{t("Register checked and day closed")}</p>
                <dl className="grid gap-2 sm:grid-cols-2">
                  <Row label={t("Opening cash")} value={brl(checked.opening_cents)} />
                  <Row label={t("Cash received today")} value={brl(checked.cash_cents)} />
                  <Row label={t("Cash counted")} value={brl(checked.counted_cents)} />
                  <Row label={t("Difference")} value={diffLabel(checked.difference_cents)} strong tone={checked.difference_cents === 0 ? "ok" : "warn"} />
                </dl>
                {checked.note && <p className="text-muted-foreground" data-no-translate>{checked.note}</p>}
                {checked.cash_cents !== s.cash_cents && (
                  <p role="status" className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground">
                    {t("The cash received on this day changed after the check")}: {brl(checked.cash_cents)} → {brl(s.cash_cents)}
                  </p>
                )}
                {confirmReopen ? (
                  <div role="alert" className="space-y-2 rounded-md border border-border bg-muted/50 p-3">
                    <p>{t("Reopen this day? Its bills can be reopened again, and the first check stays in the history.")}</p>
                    <div className="flex gap-2">
                      <Button size="sm" disabled={busy} onClick={() => void post("/api/agenda/caixa/reabrir", { day }, t("Day reopened"))}>
                        {t("Yes, reopen the day")}
                      </Button>
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirmReopen(false)}>
                        {t("Keep checked")}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button size="sm" variant="outline" onClick={() => setConfirmReopen(true)}>{t("Reopen day")}</Button>
                )}
              </div>
            ) : (
              <form
                className="grid gap-3 sm:grid-cols-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!valid) {
                    setMoneyError(true);
                    return;
                  }
                  setMoneyError(false);
                  void post("/api/agenda/caixa", { day, opening_cents: openingCents, counted_cents: countedCents, note: note.trim() || null }, t("Register checked"));
                }}
              >
                <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                  {t("Opening cash (R$)")}
                  <Input inputMode="decimal" placeholder="0,00" value={opening} onChange={(e) => setOpening(e.target.value)} className="h-9" />
                </label>
                <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                  {t("Cash counted in the drawer (R$)")}
                  <Input inputMode="decimal" placeholder={expected !== null ? toInput(expected) : "0,00"} value={counted} onChange={(e) => setCounted(e.target.value)} className="h-9" />
                </label>
                <label className="grid gap-1 text-xs font-medium text-muted-foreground sm:col-span-2">
                  {t("Note for this check (optional)")}
                  <Input maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} className="h-9" data-no-translate />
                </label>
                <dl className="grid gap-2 text-sm sm:col-span-2 sm:grid-cols-3">
                  <Row label={t("Cash received today")} value={brl(s.cash_cents)} />
                  <Row label={t("Expected in the drawer")} value={expected !== null ? brl(expected) : "—"} />
                  <Row label={t("Difference")} value={diff !== null ? diffLabel(diff) : "—"} strong tone={diff === null ? undefined : diff === 0 ? "ok" : "warn"} />
                </dl>
                {moneyError && <p role="alert" className="text-xs text-destructive sm:col-span-2">{t("Type valid amounts (for example 50,00).")}</p>}
                <p className="text-xs text-muted-foreground sm:col-span-2">{t("Checking a day closes it: its bills cannot be reopened until an admin reopens the day.")}</p>
                <div className="sm:col-span-2">
                  <Button type="submit" disabled={busy}>
                    {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />} {t("Confirm check")}
                  </Button>
                </div>
              </form>
            )}
          </section>

          <section aria-labelledby="cash-list" className="space-y-2">
            <h2 id="cash-list" className="text-sm font-semibold text-foreground">{t("Closed appointments of the day")}</h2>
            {data && data.closings.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">{t("No closed appointments on this day.")}</p>
            ) : (
              <ul className="divide-y divide-border rounded-lg border border-border bg-card">
                {data?.closings.map((c) => (
                  <li key={c.closing_id} className="flex items-center gap-3 px-4 py-2.5 text-sm">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-foreground" data-no-translate>{c.title}</p>
                      <p className="truncate text-xs text-muted-foreground">
                        <span data-no-translate>{hour(c.closed_at, s.timezone)}{c.resource_name ? ` · ${c.resource_name}` : ""}</span>
                        {" · "}
                        {c.payments.map((p) => `${methodName(p.method, t)} ${brl(p.cents)}`).join(" + ") || t("Deposit")}
                      </p>
                    </div>
                    <span className="font-semibold tabular-nums text-foreground">{brl(c.total_cents)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}

function methodName(m: string, t: (k: string) => string): string {
  return m === "cash" ? t("Cash") : m === "card" ? t("Card") : m === "pix" ? "Pix" : t("Other");
}

function Row({ label, value, strong, tone }: { label: string; value: string; strong?: boolean; tone?: "ok" | "warn" }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={cn("tabular-nums text-foreground", strong && "font-semibold", tone === "warn" && "text-destructive", tone === "ok" && "text-emerald-600 dark:text-emerald-400")}>{value}</dd>
    </div>
  );
}
