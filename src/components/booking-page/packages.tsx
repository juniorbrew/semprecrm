'use client'

// The "Pacotes" tab of the booking page and the customer's own packages (migration 120). The customer sees the packages on
// sale, buys one with Pix (CPF -> QR, the same screens as the deposit) and, once the payment is confirmed, the package is
// theirs: sessions left and the date it is valid until show in "Meus horários". A service a valid package covers needs no deposit.
// Customer-facing, Brazil only: pt-BR text, no app i18n.

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, Check, Loader2, PackageCheck } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { formatPrice } from '@/lib/agenda/ui'
import { PACKAGE_PIX_MINUTES } from '@/lib/booking-packages/core'
import type { MyPackage, PublicPackage } from '@/lib/booking-packages/service'
import type { SessionInfo } from '@/lib/booking-page/server'

import { api } from './client-api'
import { CpfStep, PixPay, type GoneReason, type PixDeposit } from './deposit-pay'

const fmtDate = (iso: string, tz: string) => new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: tz }).format(new Date(iso))

const GONE_PACKAGE: Record<GoneReason, string> = {
  expired: 'O tempo para pagar o pacote acabou e o Pix foi cancelado. Escolha o pacote de novo.',
  session: 'Sua sessão terminou. Confirme seu celular de novo para continuar.',
  refunded: 'O pagamento foi devolvido.',
  kept: 'O pacote foi cancelado.',
}

function Sessions({ items }: { items: { service: string; qty: number; used?: number; remaining?: number }[] }) {
  return (
    <ul className="text-muted-foreground mt-1 text-sm">
      {items.map((i, k) => (
        <li key={k}>{i.remaining === undefined ? `${i.qty}× ${i.service}` : `${i.service}: restam ${i.remaining} de ${i.qty}`}</li>
      ))}
    </ul>
  )
}

type Step = 'list' | 'signin' | 'cpf' | 'pay' | 'done'

export function PackagesTab({
  page,
  session,
  ready,
  renderSignIn,
  onSeeMine,
}: {
  page: { slug: string; timezone: string; name: string }
  session: SessionInfo | null
  ready: boolean
  /** The same sign-in the booking uses (WhatsApp / e-mail / Google); `onSignedIn` brings the customer back here. */
  renderSignIn: (summary: string, onSignedIn: (info: SessionInfo) => void) => ReactNode
  onSeeMine: () => void
}) {
  const [data, setData] = useState<{ packages: PublicPackage[]; mine: MyPackage[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [step, setStep] = useState<Step>('list')
  const [chosen, setChosen] = useState<PublicPackage | null>(null)
  const [busy, setBusy] = useState(false)
  const [pix, setPix] = useState<{ id: string; deposit: PixDeposit } | null>(null)
  const [signedNow, setSignedNow] = useState(false)

  const signedIn = !!session || signedNow
  // Reading again = bumping this number (after a purchase, a payment, a sign-in).
  const [version, setVersion] = useState(0)
  const load = useCallback(() => setVersion((v) => v + 1), [])
  useEffect(() => {
    if (!ready) return
    let alive = true
    api<{ packages: PublicPackage[]; mine: MyPackage[] }>(page.slug, '/pacotes').then((r) => {
      if (!alive) return
      if (r.ok) {
        setData({ packages: r.data.packages, mine: r.data.mine })
        setError(null)
      } else {
        setError(r.data.error ?? 'Não foi possível carregar os pacotes.')
      }
    })
    return () => {
      alive = false
    }
  }, [ready, page.slug, signedIn, version])

  const buy = async (cpf: string) => {
    if (!chosen || busy) return
    setBusy(true)
    setError(null)
    const r = await api<{ ok: boolean; id: string; pix: PixDeposit }>(page.slug, '/pacotes', { method: 'POST', body: JSON.stringify({ pacote: chosen.id, cpf }) })
    setBusy(false)
    if (r.data.signed_out) {
      setStep('signin')
      return
    }
    if (!r.ok) return setError(r.data.error ?? 'Não foi possível gerar o Pix.')
    if (r.data.pix.status === 'paid') {
      setStep('done')
      load()
      return
    }
    setPix({ id: r.data.id, deposit: r.data.pix })
    setStep('pay')
  }

  const start = (p: PublicPackage) => {
    setChosen(p)
    setError(null)
    setStep(signedIn ? (session?.needs_phone ? 'list' : 'cpf') : 'signin')
    if (session?.needs_phone) setError('Para comprar um pacote, faça um agendamento antes e informe seu celular.')
  }

  if (!ready || !data) {
    return error ? (
      <p role="alert" className="text-destructive text-sm">
        {error}
      </p>
    ) : (
      <Loader2 className="text-muted-foreground size-4 animate-spin" aria-label="Carregando" />
    )
  }

  if (step === 'signin' && chosen) {
    return (
      <section className="flex flex-col gap-4">
        <button type="button" onClick={() => setStep('list')} className="text-muted-foreground flex w-fit items-center gap-1 text-sm">
          <ArrowLeft className="size-4" aria-hidden /> Voltar
        </button>
        {renderSignIn(`Pacote ${chosen.name}`, (info) => {
          setSignedNow(true)
          setStep(info.needs_phone ? 'list' : 'cpf')
          if (info.needs_phone) setError('Para comprar um pacote, faça um agendamento antes e informe seu celular.')
        })}
      </section>
    )
  }

  if (step === 'cpf' && chosen) {
    return (
      <section className="flex flex-col gap-4">
        <button type="button" onClick={() => setStep('list')} className="text-muted-foreground flex w-fit items-center gap-1 text-sm">
          <ArrowLeft className="size-4" aria-hidden /> Voltar
        </button>
        <CpfStep kind="package" summary={`Pacote ${chosen.name}`} cents={chosen.price_cents} holdMinutes={PACKAGE_PIX_MINUTES} changeLimitHours={null} busy={busy} error={error} onSubmit={(cpf) => void buy(cpf)} />
      </section>
    )
  }

  if (step === 'pay' && pix) {
    return (
      <PixPay
        kind="package"
        slug={page.slug}
        appointmentId={pix.id}
        initial={pix.deposit}
        changeLimitHours={null}
        onBack={() => setStep('list')}
        onPaid={() => {
          setStep('done')
          load()
        }}
        onGone={(reason) => {
          setPix(null)
          setStep('list')
          setError(GONE_PACKAGE[reason])
          load()
        }}
      />
    )
  }

  if (step === 'done') {
    return (
      <section aria-live="polite" className="flex flex-col items-center gap-3 rounded-2xl border p-6 text-center">
        <div className="bg-primary text-primary-foreground flex size-12 items-center justify-center rounded-full">
          <Check className="size-6" aria-hidden />
        </div>
        <h2 className="text-lg font-semibold">Pacote ativo!</h2>
        <p className="text-muted-foreground text-sm">Pagamento confirmado. As sessões já valem, é só agendar o serviço.</p>
        <div className="mt-2 flex w-full flex-col gap-2">
          <Button onClick={onSeeMine}>Ver meus pacotes</Button>
          <Button variant="outline" onClick={() => setStep('list')}>
            Voltar aos pacotes
          </Button>
        </div>
      </section>
    )
  }

  return (
    <section className="flex flex-col gap-3">
      {error && (
        <p role="alert" className="bg-muted rounded-xl p-3 text-sm">
          {error}
        </p>
      )}
      {data.packages.length === 0 ? (
        <div className="text-muted-foreground rounded-xl border p-4 text-sm">Esta empresa não tem pacotes à venda no momento.</div>
      ) : (
        data.packages.map((p) => (
          <article key={p.id} className="flex flex-col gap-2 rounded-xl border p-4">
            <div className="flex items-start justify-between gap-3">
              <h3 className="font-medium">{p.name}</h3>
              <p className="shrink-0 font-semibold tabular-nums">{formatPrice(p.price_cents, 'pt-BR')}</p>
            </div>
            <Sessions items={p.items} />
            <p className="text-muted-foreground text-xs">{p.validity_days ? `Vale por ${p.validity_days} dias depois do pagamento.` : 'Não vence.'}</p>
            <Button onClick={() => start(p)}>
              <PackageCheck className="size-4" aria-hidden /> Comprar com Pix
            </Button>
          </article>
        ))
      )}
    </section>
  )
}

/** "Meus horários": the customer's own packages (sessions left, valid until) and a Pix still waiting to be paid. */
export function MyPackages({ page, signedIn }: { page: { slug: string; timezone: string }; signedIn: boolean }) {
  const [mine, setMine] = useState<MyPackage[]>([])
  const [paying, setPaying] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [version, setVersion] = useState(0)
  const load = useCallback(() => setVersion((v) => v + 1), [])
  useEffect(() => {
    if (!signedIn) return
    let alive = true
    api<{ mine: MyPackage[] }>(page.slug, '/pacotes').then((r) => {
      if (alive) setMine(r.ok ? r.data.mine : [])
    })
    return () => {
      alive = false
    }
  }, [signedIn, page.slug, version])

  if (!signedIn || (mine.length === 0 && !notice)) return null
  if (paying) {
    return (
      <PixPay
        kind="package"
        slug={page.slug}
        appointmentId={paying}
        initial={null}
        changeLimitHours={null}
        onBack={() => setPaying(null)}
        onPaid={() => {
          setPaying(null)
          setNotice('Pacote pago. As sessões já valem!')
          load()
        }}
        onGone={(reason) => {
          setPaying(null)
          setNotice(GONE_PACKAGE[reason])
          load()
        }}
      />
    )
  }
  return (
    <div className="flex flex-col gap-3" data-testid="my-packages">
      {notice && (
        <p role="status" className="bg-muted rounded-xl p-3 text-sm">
          {notice}
        </p>
      )}
      {mine.map((p) => (
        <article key={p.id} className="flex flex-col gap-1 rounded-xl border p-4">
          <h3 className="font-medium">{p.name}</h3>
          {p.status === 'pending' ? (
            <>
              <p className="text-xs font-medium text-amber-700 dark:text-amber-300">Aguardando o pagamento do Pix</p>
              <Button size="sm" className="mt-1 w-fit" onClick={() => setPaying(p.id)}>
                Pagar com Pix
              </Button>
            </>
          ) : (
            <>
              <Sessions items={p.items} />
              <p className="text-muted-foreground text-xs">
                {p.status === 'expired' ? 'Venceu' : p.status === 'exhausted' ? 'Sessões usadas' : p.expires_at ? `Vale até ${fmtDate(p.expires_at, page.timezone)}` : 'Não vence'}
              </p>
            </>
          )}
        </article>
      ))}
    </div>
  )
}
