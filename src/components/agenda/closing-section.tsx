"use client";

// "Fechar conta" and the deposit line inside the appointment dialog (migration 117).
//
// Closing: the service comes with its price, free lines can be added (product, extra), then a discount and
// how it was paid (one or more methods). A deposit already paid is taken off by itself. The total and the
// payment lines must add up; the server and the database check it again. Closing marks the appointment
// completed. A closed bill can be reopened by an admin (audited). This money is received at the counter.
// Package (migration 120): when the client has a valid package for the service, the line shows it and the form can use one
// session ("Usar 1 sessão do pacote"): the service line becomes R$ 0 and the session is spent (and returned if the bill is reopened).

import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Plus, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useLanguage } from "@/hooks/use-language";
import { checkClosing, closingTotals, parseMoneyStrict, PAYMENT_METHODS, type PaymentMethod } from "@/lib/booking-deposits/closing-math";
import { brl } from "@/lib/booking-deposits/money";
import { packageLine } from "@/lib/booking-packages/ui";

import { agendaFetch } from "./use-agenda-config";

interface ClosingRow {
  items: { label: string; cents: number }[];
  discount_cents: number;
  deposit_cents: number;
  total_cents: number;
  payments: { method: PaymentMethod; cents: number }[];
  closed_at: string;
}

interface Info {
  status: string;
  service: { name: string; price_cents: number | null } | null;
  deposit: { cents: number; status: "pending" | "paid" | "refunded" | "kept" | "expired" | "refund_failed"; expires_at: string } | null;
  closing: ClosingRow | null;
  /** Sessions of the client's packages that cover this service; the first is the package that expires first. */
  packages?: { item_id: string; package_name: string; qty: number; used: number; remaining: number; expires_at: string | null }[];
  can_close: boolean;
  can_reopen: boolean;
  /** An attendant (agent) may give at most this % of the items as a discount; null = no cap. */
  discount_limit_pct?: number | null;
}

interface ItemDraft {
  label: string;
  price: string;
  /** The line the package session pays (R$ 0): sent as "package": true, which the database requires with a session. */
  pkg?: boolean;
}
interface PayDraft {
  method: PaymentMethod;
  amount: string;
}

const SELECT_CLASS =
  "h-9 w-full rounded-md border border-border bg-background px-2 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60";

/** null = the person typed something that is not money. It is never turned into 0. */
const fieldCents = (v: string, allowEmpty: boolean): number | null => (v.trim() ? parseMoneyStrict(v) : allowEmpty ? 0 : null);
const toInput = (cents: number) => (cents / 100).toFixed(2).replace(".", ",");

export function ClosingSection({
  eventId,
  readOnly,
  onStatusChange,
}: {
  eventId: string;
  readOnly?: boolean;
  /** The appointment became 'completed' (closed) or 'confirmed' (reopened). */
  onStatusChange: (status: string) => void;
}) {
  const { t } = useLanguage();
  const [info, setInfo] = useState<Info | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmReopen, setConfirmReopen] = useState(false);
  const loaded = useRef(false);

  const [items, setItems] = useState<ItemDraft[]>([]);
  const [discount, setDiscount] = useState("");
  const [pays, setPays] = useState<PayDraft[]>([]);
  const [usePackage, setUsePackage] = useState(false);
  // The service line as the person had it before the session took it over (restored when the session is turned off).
  const lineBeforeSession = useRef<ItemDraft | null>(null);
  const touchedPays = useRef(false);

  /** True when the screen now shows what the server has. A failed reload keeps what is on screen (never hides it). */
  const reload = async (): Promise<boolean> => {
    try {
      setInfo(await agendaFetch<Info>(`/api/agenda/appointments/${eventId}/fechar`));
      return true;
    } catch {
      return false;
    }
  };

  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per dialog: the appointment id never changes here
  }, []);

  const deposit = info?.deposit?.status === "paid" ? info.deposit.cents : 0;
  // Memoised apart: the "payment follows the total" effect below must not re-run when only the payments change.
  const itemCents = useMemo(() => items.map((i) => fieldCents(i.price, false)), [items]);
  const itemsBody = useMemo(() => items.map((i, k) => ({ label: i.label.trim(), cents: itemCents[k] ?? 0, ...(i.pkg ? { package: true } : {}) })), [items, itemCents]);
  const discountParsed = fieldCents(discount, true);
  const discountCents = discountParsed ?? 0;
  const payCents = pays.map((p) => fieldCents(p.amount, false));
  const sessionItemId = usePackage ? (info?.packages?.[0]?.item_id ?? null) : null;
  const body = useMemo(
    () => ({
      items: itemsBody,
      discount_cents: discountCents,
      payments: pays.map((p, k) => ({ method: p.method, cents: payCents[k] ?? 0 })).filter((p) => p.cents > 0),
      ...(sessionItemId ? { package_item_ids: [sessionItemId] } : {}),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- payCents is derived from pays
    [itemsBody, discountCents, pays, sessionItemId],
  );
  const hasInvalidMoney = itemCents.some((c) => c == null) || discountParsed == null || payCents.some((c) => c == null || c <= 0);
  const totals = closingTotals(body, deposit);
  const lastMethod = pays[0]?.method ?? "pix";

  // Until the person edits the payment lines, one line follows the total.
  useEffect(() => {
    if (!open || touchedPays.current) return;
    const total = closingTotals({ items: itemsBody, discount_cents: discountCents, payments: [] }, deposit).total_cents;
    setPays(total > 0 ? [{ method: lastMethod, amount: toInput(total) }] : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the numbers only; lastMethod is read from the current line
  }, [open, itemsBody, discountCents, deposit]);

  if (!info) return null;

  const methodLabel: Record<PaymentMethod, string> = { cash: t("Cash"), card: t("Card"), pix: "Pix", other: t("Other") };
  const depositLabel: Record<string, string> = {
    pending: t("waiting for payment"),
    paid: t("paid"),
    refunded: t("refunded"),
    kept: t("kept by the company"),
    expired: t("expired"),
    refund_failed: t("refund not completed — return it manually"),
  };

  const start = () => {
    touchedPays.current = false;
    setItems([{ label: info.service?.name ?? t("Service"), price: info.service?.price_cents != null ? toInput(info.service.price_cents) : "" }]);
    setDiscount("");
    setPays([]);
    setUsePackage(false);
    lineBeforeSession.current = null;
    setError(null);
    setOpen(true);
  };

  /**
   * Using a session: the service line is paid by the package (R$ 0, marked). What the person typed is kept and comes back when
   * the session is turned off; a line they edited is never replaced by the catalog price.
   */
  const toggleSession = (on: boolean) => {
    touchedPays.current = false;
    setUsePackage(on);
    setItems((list) =>
      list.map((x, k) => {
        if (k !== 0) return x;
        if (on) {
          lineBeforeSession.current = x;
          return { label: `${x.label.trim() || info.service?.name || t("Service")} (${t("package")})`, price: "0,00", pkg: true };
        }
        const before = lineBeforeSession.current;
        lineBeforeSession.current = null;
        return before ?? { label: x.label.replace(` (${t("package")})`, ""), price: x.price };
      }),
    );
  };

  const problem = hasInvalidMoney
    ? t("Fix the amounts marked in red.")
    : body.items.some((i) => !i.label)
      ? t("Name every line.")
      : checkClosing(body, deposit, info.discount_limit_pct ?? null);

  const close = async () => {
    if (problem) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      await agendaFetch(`/api/agenda/appointments/${eventId}/fechar`, { method: "POST", body: JSON.stringify(body) });
      toast.success(t("Bill closed"));
      setOpen(false);
      onStatusChange("completed");
      if (!(await reload())) {
        // The bill IS closed: show it from what was sent, and say the screen could not be refreshed.
        setInfo((cur) =>
          cur
            ? {
                ...cur,
                status: "completed",
                can_close: false,
                closing: { items: body.items, discount_cents: body.discount_cents, deposit_cents: deposit, total_cents: totals.total_cents, payments: body.payments, closed_at: new Date().toISOString() },
              }
            : cur,
        );
        setError(t("The bill was closed, but the screen could not be refreshed. Reload the page."));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not save."));
    } finally {
      setBusy(false);
    }
  };

  const reopen = async () => {
    setBusy(true);
    setError(null);
    try {
      await agendaFetch(`/api/agenda/appointments/${eventId}/reabrir`, { method: "POST", body: "{}" });
      toast.success(t("Bill reopened"));
      setConfirmReopen(false);
      onStatusChange("confirmed");
      if (!(await reload())) {
        setInfo((cur) => (cur ? { ...cur, status: "confirmed", closing: null, can_close: true, can_reopen: false } : cur));
        setError(t("The bill was reopened, but the screen could not be refreshed. Reload the page."));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not save."));
    } finally {
      setBusy(false);
    }
  };

  const setItem = (i: number, patch: Partial<ItemDraft>) => setItems((list) => list.map((x, k) => (k === i ? { ...x, ...patch } : x)));
  const setPay = (i: number, patch: Partial<PayDraft>) => {
    touchedPays.current = true;
    setPays((list) => list.map((x, k) => (k === i ? { ...x, ...patch } : x)));
  };

  return (
    <div className="grid gap-3">
      {info.deposit && (
        <p
          className={info.deposit.status === "refund_failed" ? "text-sm font-medium text-destructive" : "text-sm"}
          role={info.deposit.status === "refund_failed" ? "alert" : undefined}
          data-testid="deposit-line"
        >
          <span className="text-muted-foreground">{t("Deposit")}: </span>
          <span className="font-medium">{brl(info.deposit.cents)}</span> — {depositLabel[info.deposit.status] ?? info.deposit.status}
        </p>
      )}

      {info.can_close && info.packages?.[0] && !open && (
        <p className="text-sm" data-testid="package-line">
          <span data-no-translate>{packageLine(info.packages[0], info.service?.name ?? t("Service"), info.packages[0].expires_at ? new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit" }).format(new Date(info.packages[0].expires_at)) : null, t)}</span>
        </p>
      )}

      {info.closing && !open && (
        <div className="grid gap-1.5 rounded-lg border border-border p-3 text-sm">
          <p className="font-medium">{t("Bill closed")}</p>
          <ul className="grid gap-0.5">
            {info.closing.items.map((i, k) => (
              <li key={k} className="flex justify-between gap-3" data-no-translate>
                <span className="min-w-0 break-words">{i.label}</span>
                <span className="shrink-0">{brl(i.cents)}</span>
              </li>
            ))}
          </ul>
          {info.closing.discount_cents > 0 && (
            <p className="flex justify-between gap-3">
              <span>{t("Discount")}</span>
              <span>-{brl(info.closing.discount_cents)}</span>
            </p>
          )}
          {info.closing.deposit_cents > 0 && (
            <p className="flex justify-between gap-3">
              <span>{t("Deposit already paid")}</span>
              <span>-{brl(info.closing.deposit_cents)}</span>
            </p>
          )}
          <p className="flex justify-between gap-3 font-medium">
            <span>{t("Total")}</span>
            <span>{brl(info.closing.total_cents)}</span>
          </p>
          {info.closing.payments.map((p, k) => (
            <p key={k} className="text-muted-foreground flex justify-between gap-3">
              <span>{methodLabel[p.method]}</span>
              <span>{brl(p.cents)}</span>
            </p>
          ))}
          {!readOnly && info.can_reopen &&
            (confirmReopen ? (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <span className="text-xs text-muted-foreground">{t("The appointment goes back to confirmed. This is recorded.")}</span>
                <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void reopen()}>
                  {busy && <Loader2 className="size-4 animate-spin" aria-hidden />} {t("Yes, reopen")}
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={() => setConfirmReopen(false)}>
                  {t("Keep closed")}
                </Button>
              </div>
            ) : (
              <div className="pt-1">
                <Button type="button" size="sm" variant="outline" onClick={() => setConfirmReopen(true)}>
                  {t("Reopen bill")}
                </Button>
              </div>
            ))}
        </div>
      )}

      {!readOnly && info.can_close && !open && (
        <div>
          <Button type="button" size="sm" onClick={start}>
            {t("Close bill")}
          </Button>
          {info.deposit?.status === "pending" && (
            <p className="mt-1 text-xs text-muted-foreground">{t("The deposit is still waiting for payment: wait for it or for the time limit before closing.")}</p>
          )}
        </div>
      )}

      {open && (
        <form
          className="grid gap-3 rounded-lg border border-border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void close();
          }}
        >
          {info.packages?.[0] && info.deposit?.status === "paid" && (
            <p className="text-xs text-muted-foreground" data-testid="package-blocked">
              {t("Deposit already paid on this appointment — the package session cannot be used here")}
            </p>
          )}
          {info.packages?.[0] && info.deposit?.status !== "paid" && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={usePackage} onChange={(e) => toggleSession(e.target.checked)} className="size-4" data-testid="use-package" />
              <span>
                {t("Use 1 session of the package")} (<span data-no-translate>{info.packages[0].package_name}</span>, {t("{n} left").replace("{n}", String(info.packages[0].remaining))})
              </span>
            </label>
          )}
          <fieldset className="grid gap-2">
            <legend className="mb-1 text-xs font-medium text-muted-foreground">{t("Items")}</legend>
            {items.map((it, i) => (
              <div key={i} className="grid grid-cols-[minmax(0,1fr)_7rem_auto] items-center gap-2">
                <Input
                  value={it.label}
                  onChange={(e) => setItem(i, { label: e.target.value })}
                  maxLength={80}
                  aria-label={t("Item name")}
                  placeholder={t("Item name")}
                />
                <Input
                  value={it.price}
                  onChange={(e) => setItem(i, { price: e.target.value })}
                  inputMode="decimal"
                  aria-label={t("Price (R$)")}
                  aria-invalid={itemCents[i] == null}
                  placeholder="0,00"
                />
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("Remove line")}
                  disabled={items.length === 1}
                  onClick={() => setItems((list) => list.filter((_, k) => k !== i))}
                >
                  <X className="size-4" aria-hidden />
                </Button>
              </div>
            ))}
            <div>
              <Button type="button" size="sm" variant="outline" disabled={items.length >= 30} onClick={() => setItems((l) => [...l, { label: "", price: "" }])}>
                <Plus className="size-4" aria-hidden /> {t("Add line")}
              </Button>
            </div>
          </fieldset>

          <div className="grid max-w-[14rem] gap-1.5 text-xs font-medium text-muted-foreground">
            <label htmlFor="closing-discount">{t("Discount (R$)")}</label>
            <Input id="closing-discount" value={discount} onChange={(e) => setDiscount(e.target.value)} inputMode="decimal" placeholder="0,00" aria-invalid={discountParsed == null} />
            {info.discount_limit_pct != null && (
              <span className="font-normal">{t("Up to {pct}% of the items for attendants.").replace("{pct}", String(info.discount_limit_pct))}</span>
            )}
          </div>

          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-0.5 text-sm">
            <dt className="text-muted-foreground">{t("Subtotal")}</dt>
            <dd>{brl(totals.subtotal_cents)}</dd>
            {totals.discount_cents > 0 && (
              <>
                <dt className="text-muted-foreground">{t("Discount")}</dt>
                <dd>-{brl(totals.discount_cents)}</dd>
              </>
            )}
            {deposit > 0 && (
              <>
                <dt className="text-muted-foreground">{t("Deposit already paid")}</dt>
                <dd>-{brl(deposit)}</dd>
              </>
            )}
            <dt className="font-medium">{t("Total to receive")}</dt>
            <dd className="font-medium" data-testid="closing-total">{brl(Math.max(0, totals.total_cents))}</dd>
          </dl>

          {totals.total_cents > 0 && (
            <fieldset className="grid gap-2">
              <legend className="mb-1 text-xs font-medium text-muted-foreground">{t("How it was paid")}</legend>
              {pays.map((p, i) => (
                <div key={i} className="grid grid-cols-[minmax(0,1fr)_7rem_auto] items-center gap-2">
                  <select
                    value={p.method}
                    onChange={(e) => setPay(i, { method: e.target.value as PaymentMethod })}
                    className={SELECT_CLASS}
                    aria-label={t("Payment method")}
                  >
                    {PAYMENT_METHODS.map((m) => (
                      <option key={m} value={m}>
                        {methodLabel[m]}
                      </option>
                    ))}
                  </select>
                  <Input
                    value={p.amount}
                    onChange={(e) => setPay(i, { amount: e.target.value })}
                    inputMode="decimal"
                    aria-label={t("Amount (R$)")}
                    aria-invalid={payCents[i] == null || payCents[i] === 0}
                    placeholder="0,00"
                  />
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t("Remove line")}
                    onClick={() => {
                      touchedPays.current = true;
                      setPays((list) => list.filter((_, k) => k !== i));
                    }}
                  >
                    <X className="size-4" aria-hidden />
                  </Button>
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={pays.length >= 8}
                  onClick={() => {
                    touchedPays.current = true;
                    setPays((l) => [...l, { method: "cash", amount: totals.missing_cents > 0 ? toInput(totals.missing_cents) : "" }]);
                  }}
                >
                  <Plus className="size-4" aria-hidden /> {t("Add payment method")}
                </Button>
                {totals.missing_cents !== 0 && (
                  <span role="status" className={totals.missing_cents > 0 ? "text-xs text-amber-700 dark:text-amber-300" : "text-xs text-destructive"}>
                    {totals.missing_cents > 0
                      ? `${t("Still to split")}: ${brl(totals.missing_cents)}`
                      : `${t("Over the total by")}: ${brl(-totals.missing_cents)}`}
                  </span>
                )}
              </div>
            </fieldset>
          )}

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setOpen(false)} disabled={busy}>
              {t("Cancel")}
            </Button>
            <Button type="submit" size="sm" disabled={busy || !!problem}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden />} {t("Close bill")}
            </Button>
          </div>
        </form>
      )}
      {!open && error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
