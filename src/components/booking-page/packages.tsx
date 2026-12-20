'use client'

// The "Pacotes" tab of the booking page and the customer's own packages and subscriptions (migrations 120 and 121). The customer
// sees the packages and the monthly plans on sale, buys one with Pix (CPF -> QR, the same screens as the deposit) and, once the
// payment is confirmed, it is theirs: sessions left and the date it is valid until show in "Meus horários". A monthly plan is a
// contract: each month paid gives that month's sessions, and the customer cancels it by himself (the month already paid keeps
// its sessions). A service a valid package or month covers needs no deposit.
// Customer-facing, Brazil only: pt-BR text, no app i18n.

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, Check, Loader2, PackageCheck, Repeat } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { formatPrice } from '@/lib/agenda/ui'
import { PACKAGE_PIX_MINUTES } from '@/lib/booking-packages/core'
import type { MyPackage, PublicPackage } from '@/lib/booking-packages/service'
import type { SessionInfo } from '@/lib/booking-page/server'
import type { MySubscription, PublicPlan } from '@/lib/booking-subscriptions/service'

import { api } from './client-api'
import { CpfStep, PixPay, type GoneReason, type PixDeposit } from './deposit-pay'

const fmtDate = (iso: string, tz: string) => new Intl.DateTimeFormat('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: tz }).format(new Date(iso))

const GONE_PACKAGE: Record<GoneReason, string> = {
  expired: 'O tempo para pagar o pacote acabou e o Pix foi cancelado. Escolha o pacote de novo.',
  session: 'Sua sessão terminou. Confirme seu celular de novo para continuar.',
  refunded: 'O pagamento foi devolvido.',
  kept: 'O pacote foi cancelado.',
}
const GONE_PLAN: Record<GoneReason, string> = {
  expired: 'O tempo para pagar a primeira mensalidade acabou e o Pix foi cancelado. Escolha o plano de novo.',
  session: 'Sua sessão terminou. Confirme seu celular de novo para continuar.',
  refunded: 'O pagamento foi devolvido.',
  kept: 'A assinatura foi cancelada.',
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
/** What the customer is buying: a package (one payment) or a monthly plan (a contract). */
type Chosen = { kind: 'package' | 'plan'; id: string; name: string; price_cents: number }
type Data = { packages: PublicPackage[]; mine: MyPackage[]; plans: PublicPlan[] }

const SIGN_IN_PHONE = 'Para comprar, faça um agendamento antes e informe seu celular.'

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
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [step, setStep] = useState<Step>('list')
  const [chosen, setChosen] = useState<Chosen | null>(null)
  const [busy, setBusy] = useState(false)
  const [pix, setPix] = useState<{ id: string; deposit: PixDeposit } | null>(null)
  const [signedNow, setSignedNow] = useState(false)

  const signedIn = !!session || signedNow
  const isPlan = chosen?.kind === 'plan'
  // Reading again = bumping this number (after a purchase, a payment, a sign-in).
  const [version, setVersion] = useState(0)
  const load = useCallback(() => setVersion((v) => v + 1), [])
  useEffect(() => {
    if (!ready) return
    let alive = true
    Promise.all([
      api<{ packages: PublicPackage[]; mine: MyPackage[] }>(page.slug, '/pacotes'),
      api<{ plans: PublicPlan[]; mine: MySubscription[] }>(page.slug, '/assinaturas'),
    ]).then(([pk, sb]) => {
      if (!alive) return
      if (pk.ok) {
        // A plans failure only hides the plans: the packages still work.
        setData({ packages: pk.data.packages, mine: pk.data.mine, plans: sb.ok ? sb.data.plans : [] })
        setError(null)
      } else {
        setError(pk.data.error ?? 'Não foi possível carregar os pacotes.')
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
    const r =
      chosen.kind === 'plan'
        ? await api<{ ok: boolean; id: string; pix: PixDeposit }>(page.slug, '/assinaturas', { method: 'POST', body: JSON.stringify({ plano: chosen.id, cpf }) })
        : await api<{ ok: boolean; id: string; pix: PixDeposit }>(page.slug, '/pacotes', { method: 'POST', body: JSON.stringify({ pacote: chosen.id, cpf }) })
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

  const start = (c: Chosen) => {
    setChosen(c)
    setError(null)
    setStep(signedIn ? (session?.needs_phone ? 'list' : 'cpf') : 'signin')
    if (session?.needs_phone) setError(SIGN_IN_PHONE)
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
        {renderSignIn(`${isPlan ? 'Assinatura' : 'Pacote'} ${chosen.name}`, (info) => {
          setSignedNow(true)
          setStep(info.needs_phone ? 'list' : 'cpf')
          if (info.needs_phone) setError(SIGN_IN_PHONE)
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
        <CpfStep
          kind={isPlan ? 'subscription' : 'package'}
          summary={`${isPlan ? 'Assinatura' : 'Pacote'} ${chosen.name}`}
          cents={chosen.price_cents}
          holdMinutes={PACKAGE_PIX_MINUTES}
          changeLimitHours={null}
          busy={busy}
          error={error}
          onSubmit={(cpf) => void buy(cpf)}
        />
      </section>
    )
  }

  if (step === 'pay' && pix) {
    return (
      <PixPay
        kind={isPlan ? 'subscription' : 'package'}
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
          setError((isPlan ? GONE_PLAN : GONE_PACKAGE)[reason])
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
        <h2 className="text-lg font-semibold">{isPlan ? 'Assinatura ativa!' : 'Pacote ativo!'}</h2>
        <p className="text-muted-foreground text-sm">
          {isPlan ? 'Pagamento confirmado. As sessões deste mês já valem, é só agendar o serviço.' : 'Pagamento confirmado. As sessões já valem, é só agendar o serviço.'}
        </p>
        <div className="mt-2 flex w-full flex-col gap-2">
          <Button onClick={onSeeMine}>{isPlan ? 'Ver minha assinatura' : 'Ver meus pacotes'}</Button>
          <Button variant="outline" onClick={() => setStep('list')}>
            Voltar aos pacotes
          </Button>
        </div>
      </section>
    )
  }

  const nothing = data.packages.length === 0 && data.plans.length === 0
  return (
    <section className="flex flex-col gap-3">
      {error && (
        <p role="alert" className="bg-muted rounded-xl p-3 text-sm">
          {error}
        </p>
      )}
      {nothing ? (
        <div className="text-muted-foreground rounded-xl border p-4 text-sm">Esta empresa não tem pacotes nem assinaturas à venda no momento.</div>
      ) : null}
      {data.plans.map((p) => (
        <article key={p.id} className="flex flex-col gap-2 rounded-xl border p-4">
          <div className="flex items-start justify-between gap-3">
            <h3 className="font-medium">{p.name}</h3>
            <p className="shrink-0 font-semibold tabular-nums">{formatPrice(p.price_cents, 'pt-BR')}/mês</p>
          </div>
          <Sessions items={p.items} />
          <p className="text-muted-foreground text-xs">Por mês. As sessões não acumulam de um mês para o outro. Cancele quando quiser.</p>
          <Button onClick={() => start({ kind: 'plan', id: p.id, name: p.name, price_cents: p.price_cents })}>
            <Repeat className="size-4" aria-hidden /> Assinar com Pix
          </Button>
        </article>
      ))}
      {data.packages.map((p) => (
        <article key={p.id} className="flex flex-col gap-2 rounded-xl border p-4">
          <div className="flex items-start justify-between gap-3">
            <h3 className="font-medium">{p.name}</h3>
            <p className="shrink-0 font-semibold tabular-nums">{formatPrice(p.price_cents, 'pt-BR')}</p>
          </div>
          <Sessions items={p.items} />
          <p className="text-muted-foreground text-xs">{p.validity_days ? `Vale por ${p.validity_days} dias depois do pagamento.` : 'Não vence.'}</p>
          <Button onClick={() => start({ kind: 'package', id: p.id, name: p.name, price_cents: p.price_cents })}>
            <PackageCheck className="size-4" aria-hidden /> Comprar com Pix
          </Button>
        </article>
      ))}
    </section>
  )
}

/** "Meus horários": the customer's own packages and subscriptions (sessions left, valid until, next due date) and a Pix still waiting to be paid. */
export function MyPackages({ page, signedIn }: { page: { slug: string; timezone: string }; signedIn: boolean }) {
  const [mine, setMine] = useState<MyPackage[]>([])
  const [subs, setSubs] = useState<MySubscription[]>([])
  const [paying, setPaying] = useState<{ id: string; kind: 'package' | 'subscription' } | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirmCancel, setConfirmCancel] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [version, setVersion] = useState(0)
  const load = useCallback(() => setVersion((v) => v + 1), [])
  useEffect(() => {
    if (!signedIn) return
    let alive = true
    Promise.all([api<{ mine: MyPackage[] }>(page.slug, '/pacotes'), api<{ mine: MySubscription[] }>(page.slug, '/assinaturas')]).then(([pk, sb]) => {
      if (!alive) return
      setMine(pk.ok ? pk.data.mine : [])
      setSubs(sb.ok ? sb.data.mine : [])
    })
    return () => {
      alive = false
    }
  }, [signedIn, page.slug, version])

  const cancel = async (id: string, unpaid = false) => {
    if (busy) return
    setBusy(true)
    const r = await api<{ ok: boolean; state?: string }>(page.slug, `/assinaturas/${id}/cancelar`, { method: 'POST', body: '{}' })
    setBusy(false)
    setConfirmCancel(null)
    setNotice(r.ok ? (unpaid ? 'Assinatura cancelada. Nada foi cobrado.' : r.data.state === 'pending' ? 'Cancelamento pedido — confirmando com o Asaas. O mês já pago continua valendo até o fim.' : 'Assinatura cancelada. O mês já pago continua valendo até o fim.') : (r.data.error ?? 'Não foi possível cancelar. Tente novamente.'))
    load()
  }

  if (!signedIn || (mine.length === 0 && subs.length === 0 && !notice)) return null
  if (paying) {
    const sub = paying.kind === 'subscription'
    return (
      <PixPay
        kind={paying.kind}
        slug={page.slug}
        appointmentId={paying.id}
        initial={null}
        changeLimitHours={null}
        onBack={() => setPaying(null)}
        onPaid={() => {
          setPaying(null)
          setNotice(sub ? 'Primeira mensalidade paga. As sessões do mês já valem!' : 'Pacote pago. As sessões já valem!')
          load()
        }}
        onGone={(reason) => {
          setPaying(null)
          setNotice((sub ? GONE_PLAN : GONE_PACKAGE)[reason])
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
      {subs.map((s) => (
        <article key={s.id} className="flex flex-col gap-1 rounded-xl border p-4" data-testid="my-subscription">
          <div className="flex items-start justify-between gap-3">
            <h3 className="font-medium">{s.name}</h3>
            <p className="shrink-0 text-sm font-semibold tabular-nums">{formatPrice(s.price_cents, 'pt-BR')}/mês</p>
          </div>
          {s.state === 'pending' ? (
            <>
              <p className="text-xs font-medium text-amber-700 dark:text-amber-300">Aguardando o pagamento da primeira mensalidade</p>
              <div className="mt-1 flex gap-2">
                <Button size="sm" onClick={() => setPaying({ id: s.id, kind: 'subscription' })}>
                  Pagar com Pix
                </Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void cancel(s.id, true)}>
                  Desistir
                </Button>
              </div>
            </>
          ) : (
            <>
              {s.items.length > 0 ? <Sessions items={s.items} /> : <p className="text-muted-foreground mt-1 text-sm">Sem sessões neste mês até a mensalidade ser paga.</p>}
              <p className="text-muted-foreground text-xs">
                {s.state === 'cancelling'
                  ? 'Cancelamento pedido — confirmando com o Asaas. O mês já pago continua valendo até o fim.'
                  : s.state === 'ending'
                  ? `Cancelada. O mês pago vale até ${s.current_period_end ? fmtDate(s.current_period_end, page.timezone) : 'o fim'}.`
                  : s.state === 'late'
                    ? `Mensalidade em atraso desde ${s.current_period_end ? fmtDate(s.current_period_end, page.timezone) : 'o vencimento'}. Pague o Pix que o Asaas enviou para voltar a ter sessões.`
                    : `Próximo vencimento: ${s.current_period_end ? fmtDate(s.current_period_end, page.timezone) : '—'}`}
              </p>
              {s.state !== 'ending' && s.state !== 'cancelling' &&
                (confirmCancel === s.id ? (
                  <div role="group" aria-label="Cancelar assinatura" className="bg-muted mt-2 flex flex-col gap-2 rounded-lg p-3">
                    <p className="text-xs">Cancelar a assinatura? Você não será mais cobrado. O mês já pago continua valendo até o fim.</p>
                    <div className="flex gap-2">
                      <Button size="sm" variant="destructive" disabled={busy} onClick={() => void cancel(s.id)}>
                        {busy && <Loader2 className="size-4 animate-spin" aria-hidden />} Sim, cancelar
                      </Button>
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirmCancel(null)}>
                        Manter assinatura
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button size="sm" variant="outline" className="mt-1 w-fit" onClick={() => setConfirmCancel(s.id)}>
                    Cancelar assinatura
                  </Button>
                ))}
            </>
          )}
        </article>
      ))}
      {mine.map((p) => (
        <article key={p.id} className="flex flex-col gap-1 rounded-xl border p-4">
          <h3 className="font-medium">{p.name}</h3>
          {p.status === 'pending' ? (
            <>
              <p className="text-xs font-medium text-amber-700 dark:text-amber-300">Aguardando o pagamento do Pix</p>
              <Button size="sm" className="mt-1 w-fit" onClick={() => setPaying({ id: p.id, kind: 'package' })}>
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
