"use client";

// Agenda → Pacotes → Assinaturas (migration 121): the monthly plans (only admins edit them), the subscribers with the next
// due date and this month's sessions, "Vender no balcão" (agent+) and "Cancelar" (admin). Cards, no table: 393 px wide needs no side scroll.

import { useCallback, useEffect, useState } from "react";
import { Loader2, Plus, X } from "lucide-react";
import { toast } from "sonner";

import { ContactPicker } from "@/components/calendar/contact-picker";
import { useCalendarTimezone } from "@/components/calendar/hooks";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useCan } from "@/hooks/use-can";
import { useLanguage } from "@/hooks/use-language";
import type { AgendaService } from "@/lib/agenda/types";
import { MAX_ITEM_QTY, MAX_PACKAGE_ITEMS } from "@/lib/booking-packages/core";
import { checkSale } from "@/lib/booking-packages/ui";
import { parseMoneyStrict, PAYMENT_METHODS, type PaymentMethod } from "@/lib/booking-deposits/closing-math";
import { brl } from "@/lib/booking-deposits/money";
import type { CalendarContactRef } from "@/lib/calendar";
import type { SubscriptionState } from "@/lib/booking-subscriptions/core";
import type { PlanRow, SubscriberRow } from "@/lib/booking-subscriptions/service";
import { cn } from "@/lib/utils";

import { agendaFetch } from "./use-agenda-config";

const SELECT_CLASS =
  "h-9 w-full rounded-md border border-border bg-background px-2 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60";
const toInput = (cents: number) => (cents / 100).toFixed(2).replace(".", ",");

const TONE: Record<SubscriptionState, string> = {
  active: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  pending: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  late: "bg-destructive/10 text-destructive",
  ending: "bg-muted text-muted-foreground",
  cancelling: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  cancelled: "bg-muted text-muted-foreground",
};

export function SubscriptionsSection({ services }: { services: AgendaService[] }) {
  const { t } = useLanguage();
  const isAdmin = useCan("edit-settings");
  const canSell = useCan("send-messages");
  const tz = useCalendarTimezone();
  const [plans, setPlans] = useState<PlanRow[] | null>(null);
  const [subs, setSubs] = useState<SubscriberRow[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState<PlanRow | "new" | null>(null);
  const [selling, setSelling] = useState(false);
  const [cancelId, setCancelId] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const refresh = () => setVersion((v) => v + 1);
  const serviceName = useCallback((id: string) => services.find((s) => s.id === id)?.name ?? t("Service"), [services, t]);

  useEffect(() => {
    let alive = true;
    agendaFetch<{ catalog: PlanRow[] }>("/api/agenda/assinaturas").then(
      (res) => {
        if (!alive) return;
        setPlans(res.catalog);
        setFailed(null);
      },
      (err: unknown) => {
        if (alive) setFailed(err instanceof Error ? err.message : t("Could not load. Try again."));
      },
    );
    return () => {
      alive = false;
    };
  }, [version, t]);
  useEffect(() => {
    let alive = true;
    const id = setTimeout(
      () => {
        agendaFetch<{ subscribers: SubscriberRow[] }>(`/api/agenda/assinaturas/assinantes?q=${encodeURIComponent(q)}`).then(
          (res) => {
            if (alive) setSubs(res.subscribers);
          },
          (err: unknown) => {
            if (alive) setFailed(err instanceof Error ? err.message : t("Could not load. Try again."));
          },
        );
      },
      q ? 300 : 0,
    );
    return () => {
      alive = false;
      clearTimeout(id);
    };
  }, [q, version, t]);

  const date = (iso: string) => new Intl.DateTimeFormat("pt-BR", { timeZone: tz, day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date(iso));
  const stateLabel: Record<SubscriptionState, string> = {
    active: t("Active"),
    pending: t("Waiting for the first payment"),
    late: t("Late"),
    ending: t("Cancelled, paid month still valid"),
    cancelling: t("Cancellation requested, confirming with Asaas"),
    cancelled: t("Cancelled"),
  };

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">{t("Subscriptions")}</h2>
          <p className="max-w-[62ch] text-sm text-muted-foreground">
            {t("A monthly plan gives the client a set of sessions every month it is paid. Sessions do not carry over to the next month.")}
          </p>
        </div>
        <Button type="button" disabled={!canSell || !plans?.some((p) => p.active)} onClick={() => setSelling(true)}>
          {t("Sell subscription at the counter")}
        </Button>
      </header>

      {failed && !plans && !subs ? (
        <p role="alert" className="text-sm text-destructive">
          {failed}
        </p>
      ) : null}

      <section aria-labelledby="sub-plans" className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h3 id="sub-plans" className="text-sm font-semibold text-foreground">{t("Plans")}</h3>
          {isAdmin && (
            <Button type="button" size="sm" variant="outline" onClick={() => setEditing("new")}>
              <Plus className="size-4" aria-hidden="true" /> {t("New plan")}
            </Button>
          )}
        </div>
        {plans === null ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
        ) : plans.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            {isAdmin ? t("No plans yet. Create the first one.") : t("No plans yet. Ask an admin to create them.")}
          </p>
        ) : (
          <ul className="grid gap-2">
            {plans.map((p) => (
              <li key={p.id} className={cn("rounded-lg border border-border bg-card p-3 text-sm", !p.active && "opacity-70")}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium text-foreground" data-no-translate>{p.name}</p>
                    <p className="text-xs text-muted-foreground" data-no-translate>
                      {p.items.map((i) => `${i.qty}× ${serviceName(i.service_id)}`).join(" + ")}
                    </p>
                  </div>
                  <p className="font-semibold tabular-nums text-foreground">{`${brl(p.price_cents)}${t("/month")}`}</p>
                </div>
                <p className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                  {p.on_page && <span>{t("Shown on the booking page")}</span>}
                  {!p.active && <span className="font-medium">{t("Inactive")}</span>}
                </p>
                {isAdmin && (
                  <div className="mt-2">
                    <Button type="button" size="sm" variant="outline" onClick={() => setEditing(p)}>
                      {t("Edit")}
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="sub-subscribers" className="space-y-3">
        <h3 id="sub-subscribers" className="text-sm font-semibold text-foreground">{t("Subscribers")}</h3>
        <Input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("Search by client name or phone")}
          aria-label={t("Search subscribers by client name or phone")}
          className="h-9 max-w-sm"
        />
        {subs === null ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
        ) : subs.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            {q ? t("No subscription found for this client.") : t("No subscriptions yet.")}
          </p>
        ) : (
          <ul className="grid gap-2">
            {subs.map((s) => (
              <li key={s.id} className="rounded-lg border border-border bg-card p-3 text-sm">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium text-foreground" data-no-translate>{s.contact_name ?? s.contact_phone ?? "—"}</p>
                    <p className="text-xs text-muted-foreground" data-no-translate>{s.name}</p>
                  </div>
                  <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", TONE[s.state])}>{stateLabel[s.state]}</span>
                </div>
                {s.items.length > 0 && (
                  <ul className="mt-2 grid gap-0.5 text-xs text-muted-foreground">
                    {s.items.map((i, k) => (
                      <li key={k} data-no-translate>{`${i.service}: ${i.remaining}/${i.qty}`}</li>
                    ))}
                  </ul>
                )}
                <p className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                  <span>{`${brl(s.price_cents)}${t("/month")}`}</span>
                  <span>{s.source === "pix" ? t("Pix online") : t("Counter")}</span>
                  {s.current_period_end && s.state !== "cancelled" && (
                    <span>{`${s.state === "ending" || s.state === "cancelling" ? t("Valid until") : t("Next due date")} ${date(s.current_period_end)}`}</span>
                  )}
                  <span>{`${t("Sold on")} ${date(s.sold_at)}`}</span>
                </p>
                {s.status === "cancelled" && s.cancel_reason && (
                  <p className="mt-1 text-xs text-muted-foreground" data-no-translate>{s.cancel_reason}</p>
                )}
                {isAdmin && (s.state === "active" || s.state === "late" || s.state === "pending") && (
                  <div className="mt-2">
                    {cancelId === s.id ? (
                      <CancelPanel
                        id={s.id}
                        onDone={() => {
                          setCancelId(null);
                          refresh();
                        }}
                        onKeep={() => setCancelId(null)}
                      />
                    ) : (
                      <Button type="button" size="sm" variant="outline" onClick={() => setCancelId(s.id)}>
                        {t("Cancel subscription")}
                      </Button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <Dialog open={editing !== null} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing === "new" ? t("New plan") : t("Edit plan")}</DialogTitle>
            <DialogDescription>{t("Subscriptions already sold keep the name, price and sessions they were sold with.")}</DialogDescription>
          </DialogHeader>
          {editing !== null && (
            <PlanForm
              key={editing === "new" ? "new" : editing.id}
              services={services}
              initial={editing === "new" ? null : editing}
              onSaved={() => {
                setEditing(null);
                refresh();
              }}
              onClose={() => setEditing(null)}
            />
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={selling} onOpenChange={setSelling}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("Sell subscription at the counter")}</DialogTitle>
            <DialogDescription>{t("Choose the client and the plan, and how the first month was paid. The next months are charged by Pix through Asaas.")}</DialogDescription>
          </DialogHeader>
          {selling && (
            <SellForm
              plans={(plans ?? []).filter((p) => p.active)}
              onSold={() => {
                setSelling(false);
                refresh();
              }}
              onClose={() => setSelling(false)}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function CancelPanel({ id, onDone, onKeep }: { id: string; onDone: () => void; onKeep: () => void }) {
  const { t } = useLanguage();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (!reason.trim()) return setError(t("Tell why the subscription is being cancelled."));
    setBusy(true);
    setError(null);
    try {
      const res = await agendaFetch<{ state?: string }>(`/api/agenda/assinaturas/assinantes/${id}/cancelar`, { method: "POST", body: JSON.stringify({ reason: reason.trim() }) });
      // "pending": Asaas has not confirmed yet; the sweep keeps trying and the list shows it as requested.
      if (res.state === "pending") toast.info(t("Cancellation requested. Confirming with Asaas."));
      else toast.success(t("Subscription cancelled"));
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not save."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="group" aria-label={t("Cancel subscription")} className="grid gap-2 rounded-md border border-border bg-muted/50 p-3">
      <p className="text-xs text-muted-foreground">
        {t("Charging stops now. The month already paid keeps its sessions until the end. No money is returned by the system.")}
      </p>
      <Input value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} placeholder={t("Reason")} aria-label={t("Reason")} data-no-translate />
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void submit()}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />} {t("Yes, cancel the subscription")}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onKeep}>
          {t("Keep subscription")}
        </Button>
      </div>
    </div>
  );
}

interface ItemDraft {
  service_id: string;
  qty: string;
}

function PlanForm({ services, initial, onSaved, onClose }: { services: AgendaService[]; initial: PlanRow | null; onSaved: () => void; onClose: () => void }) {
  const { t } = useLanguage();
  const [name, setName] = useState(initial?.name ?? "");
  const [price, setPrice] = useState(initial ? toInput(initial.price_cents) : "");
  const [items, setItems] = useState<ItemDraft[]>(
    initial ? initial.items.map((i) => ({ service_id: i.service_id, qty: String(i.qty) })) : [{ service_id: services[0]?.id ?? "", qty: "4" }],
  );
  const [onPage, setOnPage] = useState(initial?.on_page ?? false);
  const [active, setActive] = useState(initial?.active ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const priceCents = price.trim() ? parseMoneyStrict(price) : null;
  const qtys = items.map((i) => (/^\d{1,3}$/.test(i.qty.trim()) ? Number(i.qty.trim()) : 0));
  const repeated = new Set(items.map((i) => i.service_id)).size !== items.length;
  const problem = !name.trim()
    ? t("Name the plan.")
    : priceCents === null || priceCents < 100
      ? t("Type a price of at least R$ 1,00.")
      : items.some((i) => !i.service_id) || qtys.some((q) => q < 1 || q > MAX_ITEM_QTY)
        ? t("Choose a service and a quantity from 1 to 100 on every line.")
        : repeated
          ? t("Each service can appear only once.")
          : null;

  const save = async () => {
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    const body = { name: name.trim(), price_cents: priceCents, items: items.map((i, k) => ({ service_id: i.service_id, qty: qtys[k] })), on_page: onPage, active };
    try {
      await agendaFetch(initial ? `/api/agenda/assinaturas/${initial.id}` : "/api/agenda/assinaturas", {
        method: initial ? "PATCH" : "POST",
        body: JSON.stringify(body),
      });
      toast.success(t("Plan saved"));
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not save."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label className="grid gap-1 text-xs font-medium text-muted-foreground">
        {t("Name")}
        <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} className="h-9" data-no-translate />
      </label>
      <label className="grid gap-1 text-xs font-medium text-muted-foreground">
        {t("Monthly price (R$)")}
        <Input inputMode="decimal" placeholder="150,00" value={price} onChange={(e) => setPrice(e.target.value)} aria-invalid={price.trim() !== "" && priceCents === null} className="h-9" />
      </label>
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">{t("Sessions per month")}</legend>
        {items.map((it, i) => (
          <div key={i} className="grid grid-cols-[minmax(0,1fr)_5rem_auto] items-center gap-2">
            <select
              value={it.service_id}
              onChange={(e) => setItems((l) => l.map((x, k) => (k === i ? { ...x, service_id: e.target.value } : x)))}
              className={SELECT_CLASS}
              aria-label={t("Service")}
            >
              {services.map((s) => (
                <option key={s.id} value={s.id} data-no-translate>
                  {s.name}
                </option>
              ))}
            </select>
            <Input
              inputMode="numeric"
              value={it.qty}
              onChange={(e) => setItems((l) => l.map((x, k) => (k === i ? { ...x, qty: e.target.value } : x)))}
              aria-label={t("Quantity")}
              aria-invalid={qtys[i] < 1}
              className="h-9"
            />
            <Button type="button" size="icon-sm" variant="ghost" aria-label={t("Remove line")} disabled={items.length === 1} onClick={() => setItems((l) => l.filter((_, k) => k !== i))}>
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
        ))}
        <div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={items.length >= MAX_PACKAGE_ITEMS || services.length <= items.length}
            onClick={() => setItems((l) => [...l, { service_id: services.find((s) => !l.some((x) => x.service_id === s.id))?.id ?? "", qty: "1" }])}
          >
            <Plus className="size-4" aria-hidden="true" /> {t("Add service")}
          </Button>
        </div>
      </fieldset>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={onPage} onChange={(e) => setOnPage(e.target.checked)} className="size-4" />
        {t("Show on the booking page (clients subscribe with Pix)")}
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} className="size-4" />
        {t("Active")}
      </label>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>
          {t("Cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={busy || !!problem}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />} {t("Save")}
        </Button>
      </div>
    </form>
  );
}

interface PayDraft {
  method: PaymentMethod;
  amount: string;
}

function SellForm({ plans, onSold, onClose }: { plans: PlanRow[]; onSold: () => void; onClose: () => void }) {
  const { t } = useLanguage();
  const [contact, setContact] = useState<CalendarContactRef | null>(null);
  const [planId, setPlanId] = useState(plans[0]?.id ?? "");
  const [cpf, setCpf] = useState("");
  const [pays, setPays] = useState<PayDraft[]>([{ method: "cash", amount: plans[0] ? toInput(plans[0].price_cents) : "" }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const plan = plans.find((p) => p.id === planId);
  const methodLabel: Record<PaymentMethod, string> = { cash: t("Cash"), card: t("Card"), pix: "Pix", other: t("Other") };
  const payCents = pays.map((p) => (p.amount.trim() ? parseMoneyStrict(p.amount) : null));
  const problem = !contact ? t("Choose the client.") : !plan ? t("Choose the plan.") : !cpf.trim() ? t("Type the client's CPF.") : checkSale(plan.price_cents, payCents, t);

  const pick = (id: string) => {
    setPlanId(id);
    const next = plans.find((p) => p.id === id);
    if (next && pays.length === 1) setPays([{ method: pays[0].method, amount: toInput(next.price_cents) }]);
  };

  const sell = async () => {
    if (problem || !contact || !plan) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      await agendaFetch("/api/agenda/assinaturas/assinantes", {
        method: "POST",
        body: JSON.stringify({
          contact_id: contact.id,
          plan_id: plan.id,
          cpf: cpf.trim(),
          payments: pays.map((p, k) => ({ method: p.method, cents: payCents[k] ?? 0 })),
        }),
      });
      toast.success(t("Subscription sold"));
      onSold();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not save."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void sell();
      }}
    >
      <div className="grid gap-1 text-xs font-medium text-muted-foreground">
        {t("Client")}
        <ContactPicker contact={contact} onChange={setContact} />
      </div>
      <label className="grid gap-1 text-xs font-medium text-muted-foreground">
        {t("Plan")}
        <select value={planId} onChange={(e) => pick(e.target.value)} className={SELECT_CLASS}>
          {plans.map((p) => (
            <option key={p.id} value={p.id} data-no-translate>
              {`${p.name} — ${brl(p.price_cents)}`}
            </option>
          ))}
        </select>
      </label>
      <label className="grid gap-1 text-xs font-medium text-muted-foreground">
        {t("Client CPF (needed to charge the next months)")}
        <Input inputMode="numeric" value={cpf} maxLength={20} onChange={(e) => setCpf(e.target.value)} placeholder="000.000.000-00" className="h-9" autoComplete="off" />
      </label>
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">{t("How the first month was paid")}</legend>
        {pays.map((p, i) => (
          <div key={i} className="grid grid-cols-[minmax(0,1fr)_7rem_auto] items-center gap-2">
            <select value={p.method} onChange={(e) => setPays((l) => l.map((x, k) => (k === i ? { ...x, method: e.target.value as PaymentMethod } : x)))} className={SELECT_CLASS} aria-label={t("Payment method")}>
              {PAYMENT_METHODS.map((m) => (
                <option key={m} value={m}>
                  {methodLabel[m]}
                </option>
              ))}
            </select>
            <Input
              value={p.amount}
              onChange={(e) => setPays((l) => l.map((x, k) => (k === i ? { ...x, amount: e.target.value } : x)))}
              inputMode="decimal"
              aria-label={t("Amount (R$)")}
              aria-invalid={payCents[i] == null || payCents[i] === 0}
              placeholder="0,00"
              className="h-9"
            />
            <Button type="button" size="icon-sm" variant="ghost" aria-label={t("Remove line")} disabled={pays.length === 1} onClick={() => setPays((l) => l.filter((_, k) => k !== i))}>
              <X className="size-4" aria-hidden="true" />
            </Button>
          </div>
        ))}
        <div>
          <Button type="button" size="sm" variant="outline" disabled={pays.length >= 8} onClick={() => setPays((l) => [...l, { method: "card", amount: "" }])}>
            <Plus className="size-4" aria-hidden="true" /> {t("Add payment method")}
          </Button>
        </div>
      </fieldset>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onClose}>
          {t("Cancel")}
        </Button>
        <Button type="submit" size="sm" disabled={busy || !!problem}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />} {t("Confirm sale")}
        </Button>
      </div>
    </form>
  );
}
