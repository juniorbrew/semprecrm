"use client";

// Agenda → Pacotes (migration 120): the package catalog (only admins edit it), the packages sold with what is left of each
// and until when it is valid, "Vender no balcão" (agent+) and "Cancelar" (admin). The sums and the permissions are
// decided by the database; this screen shows the same numbers. Rows are cards (no table), so 393 px wide needs no side scroll.

import { useCallback, useEffect, useMemo, useState } from "react";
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
import { MAX_PACKAGE_ITEMS, sessionValues, type PackageState } from "@/lib/booking-packages/core";
import type { CatalogRow, SoldPackage } from "@/lib/booking-packages/service";
import { checkSale, packageStatusLabel, sessionLine } from "@/lib/booking-packages/ui";
import { parseMoneyStrict, PAYMENT_METHODS, type PaymentMethod } from "@/lib/booking-deposits/closing-math";
import { brl } from "@/lib/booking-deposits/money";
import type { CalendarContactRef } from "@/lib/calendar";
import { cn } from "@/lib/utils";

import { SubscriptionsSection } from "./subscriptions-section";
import { agendaFetch, useAgendaConfig } from "./use-agenda-config";

const SELECT_CLASS =
  "h-9 w-full rounded-md border border-border bg-background px-2 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60";
const toInput = (cents: number) => (cents / 100).toFixed(2).replace(".", ",");

const TONE: Record<PackageState, string> = {
  active: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  pending: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  expired: "bg-muted text-muted-foreground",
  exhausted: "bg-muted text-muted-foreground",
  cancelled: "bg-destructive/10 text-destructive",
};

export function PackagesBoard() {
  const { t } = useLanguage();
  const isAdmin = useCan("edit-settings");
  const canSell = useCan("send-messages");
  const tz = useCalendarTimezone();
  const { config } = useAgendaConfig(true);
  const [catalog, setCatalog] = useState<CatalogRow[] | null>(null);
  const [sold, setSold] = useState<SoldPackage[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState<CatalogRow | "new" | null>(null);
  const [selling, setSelling] = useState(false);
  const [cancelId, setCancelId] = useState<string | null>(null);

  const services = useMemo(() => config?.services ?? [], [config]);
  const serviceName = useCallback((id: string) => services.find((s) => s.id === id)?.name ?? t("Service"), [services, t]);

  // Refreshing = bumping this number: the effects below read again. A late answer of an older read is dropped.
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let alive = true;
    agendaFetch<{ catalog: CatalogRow[] }>("/api/agenda/pacotes").then(
      (res) => {
        if (!alive) return;
        setCatalog(res.catalog);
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
  // The search waits for a pause in typing.
  useEffect(() => {
    let alive = true;
    const id = setTimeout(
      () => {
        agendaFetch<{ sold: SoldPackage[] }>(`/api/agenda/pacotes/vendidos?q=${encodeURIComponent(q)}`).then(
          (res) => {
            if (alive) setSold(res.sold);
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
  const refresh = () => setVersion((v) => v + 1);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 p-4 sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">{t("Packages")}</h1>
          <p className="max-w-[62ch] text-sm text-muted-foreground">
            {t("Sell a set of sessions at a fixed price. The client uses one session each time the bill is closed.")}
          </p>
        </div>
        <Button type="button" disabled={!canSell || !catalog?.some((p) => p.active)} onClick={() => setSelling(true)}>
          {t("Sell at the counter")}
        </Button>
      </header>

      {failed && !catalog && !sold ? (
        <p role="alert" className="text-sm text-destructive">
          {failed}
        </p>
      ) : null}

      <section aria-labelledby="pkg-catalog" className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 id="pkg-catalog" className="text-sm font-semibold text-foreground">{t("Catalog")}</h2>
          {isAdmin && (
            <Button type="button" size="sm" variant="outline" onClick={() => setEditing("new")}>
              <Plus className="size-4" aria-hidden="true" /> {t("New package")}
            </Button>
          )}
        </div>
        {catalog === null ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
        ) : catalog.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            {isAdmin ? t("No packages yet. Create the first one.") : t("No packages yet. Ask an admin to create them.")}
          </p>
        ) : (
          <ul className="grid gap-2">
            {catalog.map((p) => (
              <li key={p.id} className={cn("rounded-lg border border-border bg-card p-3 text-sm", !p.active && "opacity-70")}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium text-foreground" data-no-translate>{p.name}</p>
                    <p className="text-xs text-muted-foreground" data-no-translate>
                      {p.items.map((i) => `${i.qty}× ${serviceName(i.service_id)}`).join(" + ")}
                    </p>
                  </div>
                  <p className="font-semibold tabular-nums text-foreground">{brl(p.price_cents)}</p>
                </div>
                <p className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                  <span>{p.validity_days ? `${t("Valid for")} ${p.validity_days} ${t("days")}` : t("Does not expire")}</span>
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

      <section aria-labelledby="pkg-sold" className="space-y-3">
        <h2 id="pkg-sold" className="text-sm font-semibold text-foreground">{t("Packages sold")}</h2>
        <Input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t("Search by client name or phone")}
          aria-label={t("Search by client name or phone")}
          className="h-9 max-w-sm"
        />
        {sold === null ? (
          <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden="true" />
        ) : sold.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            {q ? t("No package found for this client.") : t("No packages sold yet.")}
          </p>
        ) : (
          <ul className="grid gap-2">
            {sold.map((s) => (
              <li key={s.id} className="rounded-lg border border-border bg-card p-3 text-sm">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium text-foreground" data-no-translate>{s.contact_name ?? s.contact_phone ?? "—"}</p>
                    <p className="text-xs text-muted-foreground" data-no-translate>{s.name}</p>
                  </div>
                  <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", TONE[s.status])}>{packageStatusLabel(s.status, t)}</span>
                </div>
                <ul className="mt-2 grid gap-0.5 text-xs text-muted-foreground">
                  {s.items.map((i) => (
                    <li key={i.id} data-no-translate>
                      {sessionLine(i.service, i.qty, i.used, t)}
                    </li>
                  ))}
                </ul>
                <p className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                  <span>{brl(s.price_cents)}</span>
                  <span>{s.source === "pix" ? t("Pix online") : t("Counter")}</span>
                  <span>{s.expires_at ? `${t("Valid until")} ${date(s.expires_at)}` : t("Does not expire")}</span>
                  <span>{`${t("Sold on")} ${date(s.sold_at)}`}</span>
                </p>
                {s.status === "cancelled" && s.cancel_reason && (
                  <p className="mt-1 text-xs text-muted-foreground" data-no-translate>{s.cancel_reason}</p>
                )}
                {isAdmin && (s.status === "active" || s.status === "pending") && (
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
                        {t("Cancel package")}
                      </Button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <SubscriptionsSection services={services} />

      <Dialog open={editing !== null} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing === "new" ? t("New package") : t("Edit package")}</DialogTitle>
            <DialogDescription>{t("Packages already sold keep the name, price and sessions they were sold with.")}</DialogDescription>
          </DialogHeader>
          {editing !== null && (
            <PackageForm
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
            <DialogTitle>{t("Sell at the counter")}</DialogTitle>
            <DialogDescription>{t("Choose the client and the package, and how it was paid.")}</DialogDescription>
          </DialogHeader>
          {selling && (
            <SellForm
              packages={(catalog ?? []).filter((p) => p.active)}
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
    if (!reason.trim()) return setError(t("Tell why the package is being cancelled."));
    setBusy(true);
    setError(null);
    try {
      await agendaFetch(`/api/agenda/pacotes/vendidos/${id}/cancelar`, { method: "POST", body: JSON.stringify({ reason: reason.trim() }) });
      toast.success(t("Package cancelled"));
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not save."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="group" aria-label={t("Cancel package")} className="grid gap-2 rounded-md border border-border bg-muted/50 p-3">
      <p className="text-xs text-muted-foreground">
        {t("The sessions left stop being valid. The money is returned outside the system: at the counter, or in the Asaas panel for a Pix.")}
      </p>
      <Input value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} placeholder={t("Reason")} aria-label={t("Reason")} data-no-translate />
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void submit()}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden="true" />} {t("Yes, cancel the package")}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onKeep}>
          {t("Keep package")}
        </Button>
      </div>
    </div>
  );
}

interface ItemDraft {
  service_id: string;
  qty: string;
}

function PackageForm({
  services,
  initial,
  onSaved,
  onClose,
}: {
  services: AgendaService[];
  initial: CatalogRow | null;
  onSaved: () => void;
  onClose: () => void;
}) {
  const { t } = useLanguage();
  const [name, setName] = useState(initial?.name ?? "");
  const [price, setPrice] = useState(initial ? toInput(initial.price_cents) : "");
  const [validity, setValidity] = useState(initial?.validity_days ? String(initial.validity_days) : "");
  const [items, setItems] = useState<ItemDraft[]>(
    initial ? initial.items.map((i) => ({ service_id: i.service_id, qty: String(i.qty) })) : [{ service_id: services[0]?.id ?? "", qty: "10" }],
  );
  const [onPage, setOnPage] = useState(initial?.on_page ?? false);
  const [active, setActive] = useState(initial?.active ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const priceCents = price.trim() ? parseMoneyStrict(price) : null;
  const qtys = items.map((i) => (/^\d{1,3}$/.test(i.qty.trim()) ? Number(i.qty.trim()) : 0));
  const validityDays = validity.trim() ? (/^\d{1,4}$/.test(validity.trim()) ? Number(validity.trim()) : -1) : null;
  const repeated = new Set(items.map((i) => i.service_id)).size !== items.length;
  const values = priceCents
    ? sessionValues(
        priceCents,
        items.map((i, k) => ({ qty: qtys[k] || 1, servicePriceCents: services.find((s) => s.id === i.service_id)?.price_cents ?? null })),
      )
    : [];

  const problem = !name.trim()
    ? t("Name the package.")
    : priceCents === null || priceCents < 100
      ? t("Type a price of at least R$ 1,00.")
      : validityDays !== null && (validityDays < 1 || validityDays > 3650)
        ? t("Validity goes from 1 to 3650 days, or empty for no expiry.")
        : items.some((i) => !i.service_id) || qtys.some((q) => q < 1 || q > 100)
          ? t("Choose a service and a quantity from 1 to 100 on every line.")
          : repeated
            ? t("Each service can appear only once.")
            : null;

  const save = async () => {
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    const body = {
      name: name.trim(),
      price_cents: priceCents,
      validity_days: validityDays,
      items: items.map((i, k) => ({ service_id: i.service_id, qty: qtys[k] })),
      on_page: onPage,
      active,
    };
    try {
      await agendaFetch(initial ? `/api/agenda/pacotes/${initial.id}` : "/api/agenda/pacotes", {
        method: initial ? "PATCH" : "POST",
        body: JSON.stringify(body),
      });
      toast.success(t("Package saved"));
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
      <div className="grid grid-cols-2 gap-3">
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          {t("Price (R$)")}
          <Input inputMode="decimal" placeholder="300,00" value={price} onChange={(e) => setPrice(e.target.value)} aria-invalid={price.trim() !== "" && priceCents === null} className="h-9" />
        </label>
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          {t("Valid for (days)")}
          <Input inputMode="numeric" placeholder={t("No expiry")} value={validity} onChange={(e) => setValidity(e.target.value)} aria-invalid={validityDays === -1} className="h-9" />
        </label>
      </div>
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">{t("Sessions")}</legend>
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
            {values[i] !== undefined && (
              <p className="col-span-3 -mt-1 text-xs text-muted-foreground">{`${t("Each session is worth")} ${brl(values[i])}`}</p>
            )}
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
        {t("Show on the booking page (clients buy with Pix)")}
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

function SellForm({ packages, onSold, onClose }: { packages: CatalogRow[]; onSold: () => void; onClose: () => void }) {
  const { t } = useLanguage();
  const [contact, setContact] = useState<CalendarContactRef | null>(null);
  const [packageId, setPackageId] = useState(packages[0]?.id ?? "");
  const [pays, setPays] = useState<PayDraft[]>([{ method: "cash", amount: packages[0] ? toInput(packages[0].price_cents) : "" }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pkg = packages.find((p) => p.id === packageId);
  const methodLabel: Record<PaymentMethod, string> = { cash: t("Cash"), card: t("Card"), pix: "Pix", other: t("Other") };
  const payCents = pays.map((p) => (p.amount.trim() ? parseMoneyStrict(p.amount) : null));
  const problem = !contact ? t("Choose the client.") : !pkg ? t("Choose the package.") : checkSale(pkg.price_cents, payCents, t);

  const pick = (id: string) => {
    setPackageId(id);
    const next = packages.find((p) => p.id === id);
    // One payment line follows the price until the person adds more.
    if (next && pays.length === 1) setPays([{ method: pays[0].method, amount: toInput(next.price_cents) }]);
  };

  const sell = async () => {
    if (problem || !contact || !pkg) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      await agendaFetch("/api/agenda/pacotes/vendidos", {
        method: "POST",
        body: JSON.stringify({
          contact_id: contact.id,
          package_id: pkg.id,
          payments: pays.map((p, k) => ({ method: p.method, cents: payCents[k] ?? 0 })),
        }),
      });
      toast.success(t("Package sold"));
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
        {t("Package")}
        <select value={packageId} onChange={(e) => pick(e.target.value)} className={SELECT_CLASS}>
          {packages.map((p) => (
            <option key={p.id} value={p.id} data-no-translate>
              {`${p.name} — ${brl(p.price_cents)}`}
            </option>
          ))}
        </select>
      </label>
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-xs font-medium text-muted-foreground">{t("How it was paid")}</legend>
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
