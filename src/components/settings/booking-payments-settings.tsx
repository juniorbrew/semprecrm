'use client';

// Settings → Página de agendamento → Pagamentos (migration 117): connect the company's OWN Asaas account
// (the deposit money goes straight to it) and choose the deposit rules. Admin only. The Asaas key is typed
// here once, goes to the server over HTTPS, is stored encrypted and is never shown again.

import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { agendaFetch } from '@/components/agenda/use-agenda-config';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useLanguage } from '@/hooks/use-language';
import { useReadOnly } from '@/hooks/use-read-only';
import { formatPrice, parsePriceToCents } from '@/lib/agenda/ui';

import { SettingsGroup } from './settings-group';

type Mode = 'none' | 'fixed' | 'percent';

interface Payments {
  connected: boolean;
  env: 'production' | 'sandbox' | null;
  deposit_mode: Mode;
  deposit_fixed_cents: number | null;
  deposit_percent: number | null;
  hold_minutes: number;
}

export function BookingPaymentsSettings() {
  const { t, language } = useLanguage();
  const { readOnly } = useReadOnly();
  const [data, setData] = useState<Payments | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [env, setEnv] = useState<'production' | 'sandbox'>('production');
  const [key, setKey] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  const [mode, setMode] = useState<Mode>('none');
  const [fixed, setFixed] = useState('');
  const [percent, setPercent] = useState('');
  const [hold, setHold] = useState('30');
  const [saving, setSaving] = useState(false);
  const loaded = useRef(false);

  const apply = (p: Payments) => {
    setData(p);
    setMode(p.deposit_mode);
    setFixed(p.deposit_fixed_cents == null ? '' : (p.deposit_fixed_cents / 100).toFixed(2).replace('.', ','));
    setPercent(p.deposit_percent == null ? '' : String(p.deposit_percent));
    setHold(String(p.hold_minutes));
  };

  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    agendaFetch<Payments>('/api/agenda/pagamentos')
      .then(apply)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : t('Could not load.')));
  }, [t]);

  if (error && !data) return <p className="text-sm text-destructive">{error}</p>;
  if (!data) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" aria-hidden /> {t('Loading…')}
      </p>
    );
  }

  const disabled = readOnly || connecting || saving;
  // A percentage that rounds to under R$ 1,00 is no deposit (core.depositCents): say from which price it starts.
  const pctNumber = Number(percent.trim());
  const smallestPriceWithDeposit =
    mode === 'percent' && Number.isInteger(pctNumber) && pctNumber >= 1 && pctNumber < 99 ? Math.ceil(9950 / pctNumber) : null;
  const envLabel = data.env === 'sandbox' ? t('tests') : t('production');

  const connect = async () => {
    setConnecting(true);
    setError(null);
    try {
      await agendaFetch('/api/agenda/pagamentos/conexao', { method: 'POST', body: JSON.stringify({ env, key }) });
      setKey('');
      apply(await agendaFetch<Payments>('/api/agenda/pagamentos'));
      toast.success(t('Asaas connected'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Could not save.'));
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = async () => {
    setConnecting(true);
    setError(null);
    try {
      await agendaFetch('/api/agenda/pagamentos/conexao', { method: 'DELETE' });
      setConfirmOff(false);
      apply(await agendaFetch<Payments>('/api/agenda/pagamentos'));
      toast.success(t('Asaas disconnected'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Could not save.'));
    } finally {
      setConnecting(false);
    }
  };

  const save = async () => {
    setError(null);
    const fixedCents = mode === 'fixed' ? parsePriceToCents(fixed) : null;
    const pct = mode === 'percent' ? Number(percent.trim()) : null;
    const minutes = Number(hold.trim());
    if (mode === 'fixed' && (fixedCents == null || fixedCents < 100)) return setError(t('Fixed deposit: at least R$ 1.00.'));
    if (mode === 'percent' && !(pct != null && Number.isInteger(pct) && pct >= 1 && pct <= 100)) return setError(t('Deposit percentage: 1 to 100.'));
    if (!Number.isInteger(minutes) || minutes < 10 || minutes > 120) return setError(t('Time to pay: 10 to 120 minutes.'));
    setSaving(true);
    try {
      await agendaFetch('/api/agenda/pagamentos', {
        method: 'PUT',
        body: JSON.stringify({ deposit_mode: mode, deposit_fixed_cents: fixedCents, deposit_percent: pct, hold_minutes: minutes }),
      });
      apply(await agendaFetch<Payments>('/api/agenda/pagamentos'));
      toast.success(t('Deposit rules saved'));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Could not save.'));
    } finally {
      setSaving(false);
    }
  };

  const modes: { value: Mode; label: string }[] = [
    { value: 'none', label: t('No deposit') },
    { value: 'fixed', label: t('Fixed amount') },
    { value: 'percent', label: t('Percent of the service price') },
  ];

  return (
    <>
      <SettingsGroup
        title={t('Payments')}
        description={t('The deposit is paid by Pix straight into your own Asaas account. SempreCRM never holds this money.')}
      >
        {data.connected ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm" role="status">
              {t('Connected')} ({envLabel})
            </p>
            {confirmOff ? (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">{t('This turns the deposit off and removes the key.')}</span>
                <Button variant="destructive" size="sm" onClick={() => void disconnect()} disabled={disabled}>
                  {connecting && <Loader2 className="size-4 animate-spin" aria-hidden />} {t('Yes, disconnect')}
                </Button>
                <Button variant="outline" size="sm" onClick={() => setConfirmOff(false)}>
                  {t('Keep')}
                </Button>
              </div>
            ) : (
              <Button variant="outline" size="sm" onClick={() => setConfirmOff(true)} disabled={disabled}>
                {t('Disconnect')}
              </Button>
            )}
          </div>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (key.trim()) void connect();
            }}
          >
            <p className="text-sm text-muted-foreground">{t('Not connected')}</p>
            <fieldset className="flex flex-wrap gap-4">
              <legend className="mb-1 text-sm">{t('Asaas environment')}</legend>
              {(['production', 'sandbox'] as const).map((value) => (
                <label key={value} className="flex items-center gap-2 text-sm">
                  <input type="radio" name="asaas-env" className="size-4" checked={env === value} onChange={() => setEnv(value)} disabled={disabled} />
                  {value === 'production' ? t('Production') : t('Tests (sandbox)')}
                </label>
              ))}
            </fieldset>
            <div className="flex flex-col gap-1.5 text-sm">
              <label htmlFor="asaas-key">{t('Asaas API key')}</label>
              <Input
                id="asaas-key"
                type="password"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                autoComplete="new-password"
                spellCheck={false}
                maxLength={400}
                disabled={disabled}
                aria-describedby="asaas-key-hint"
              />
              <span id="asaas-key-hint" className="text-xs text-muted-foreground">
                {t('Asaas → Settings → Integrations → API key. It is saved encrypted and never shown again. Your Asaas account needs a registered Pix key.')}
              </span>
            </div>
            <Button type="submit" disabled={disabled || !key.trim()}>
              {connecting && <Loader2 className="size-4 animate-spin" aria-hidden />} {t('Connect')}
            </Button>
          </form>
        )}
      </SettingsGroup>

      <SettingsGroup
        title={t('Deposit')}
        description={t('Customers pay it to hold the time. If they do not pay, the time is released by itself.')}
      >
        {!data.connected && <p className="text-xs text-muted-foreground">{t('Connect your Asaas to turn the deposit on.')}</p>}
        <fieldset className="grid gap-1">
          <legend className="mb-1 text-sm">{t('Deposit type')}</legend>
          {modes.map((m) => (
            <label key={m.value} className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="deposit-mode"
                className="size-4"
                checked={mode === m.value}
                onChange={() => setMode(m.value)}
                disabled={disabled || (m.value !== 'none' && !data.connected)}
              />
              {m.label}
            </label>
          ))}
        </fieldset>
        <div className="grid gap-3 sm:grid-cols-2">
          {mode === 'fixed' && (
            <label className="flex flex-col gap-1.5 text-sm">
              {t('Deposit amount (R$)')}
              <Input value={fixed} onChange={(e) => setFixed(e.target.value)} inputMode="decimal" placeholder="30,00" disabled={disabled} />
            </label>
          )}
          {mode === 'percent' && (
            <div className="flex flex-col gap-1.5 text-sm">
              <label htmlFor="deposit-percent">{t('Percentage of the price (%)')}</label>
              <Input id="deposit-percent" value={percent} onChange={(e) => setPercent(e.target.value)} inputMode="numeric" placeholder="30" disabled={disabled} />
              <span className="text-xs text-muted-foreground">{t('A service without a price has no deposit.')}</span>
              {smallestPriceWithDeposit != null && (
                <span role="note" className="text-xs text-amber-700 dark:text-amber-300">
                  {t('Services under {price} get no deposit (the minimum deposit is R$ 1.00).').replace('{price}', formatPrice(smallestPriceWithDeposit, language))}
                </span>
              )}
            </div>
          )}
          <div className="flex flex-col gap-1.5 text-sm">
            <label htmlFor="deposit-hold">{t('Time to pay (minutes)')}</label>
            <Input id="deposit-hold" value={hold} onChange={(e) => setHold(e.target.value)} inputMode="numeric" disabled={disabled} />
            <span className="text-xs text-muted-foreground">{t('The time stays held this long. Between 10 and 120.')}</span>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          {t('Customer cancels within the change limit: the deposit goes back by Pix. After it, you keep it. If you cancel, it always goes back.')}
        </p>
        {mode === 'fixed' && data.deposit_fixed_cents != null && (
          <p className="text-xs text-muted-foreground">
            {t('Saved')}: {formatPrice(data.deposit_fixed_cents, language)}
          </p>
        )}
      </SettingsGroup>

      {error && (
        <p role="alert" className="mb-3 text-sm text-destructive">
          {error}
        </p>
      )}
      <Button onClick={() => void save()} disabled={disabled}>
        {saving && <Loader2 className="size-4 animate-spin" aria-hidden />} {t('Save deposit rules')}
      </Button>
    </>
  );
}
