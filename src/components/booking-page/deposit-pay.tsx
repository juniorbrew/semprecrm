'use client'

// The deposit (sinal) screens of the booking page (migration 117): the CPF step and the Pix screen. The same two screens
// serve the purchase of a session package (migration 120, `kind="package"`): other words, no cancel policy, other status route.
// The CPF goes to the server only to be sent to the COMPANY's own Asaas; this page never stores it.
// The Pix screen asks the server every few seconds whether the payment came in (the server reads the charge
// from the company's Asaas), so it flips to "Confirmado" by itself.
// Customer-facing, Brazil only: pt-BR text, no app i18n.

import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Check, Clock, Copy, Loader2, QrCode } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { formatPrice } from '@/lib/agenda/ui'

import { api } from './client-api'

/** What the server tells the page about a deposit (never ids; the Pix text only while pending). */
export interface PixDeposit {
  status: 'pending' | 'paid' | 'refunded' | 'kept' | 'expired'
  cents: number
  expires_at: string
  pix_payload: string | null
  pix_qr: string | null
}

/** Why the Pix screen gave up: the hold ended, the sign-in ended, or the money was already settled after a cancel. */
export type GoneReason = 'expired' | 'session' | 'refunded' | 'kept'

export const GONE_MESSAGES: Record<GoneReason, string> = {
  expired: 'O tempo para pagar o sinal acabou e o horário foi liberado. Escolha o horário de novo.',
  session: 'Sua sessão terminou. Confirme seu celular de novo para continuar.',
  refunded: 'O horário foi cancelado e o sinal foi devolvido no Pix.',
  kept: 'O horário foi cancelado e o sinal não é devolvido.',
}

/** The cancel policy, said BEFORE paying; null when the page does not let customers cancel (or there is no window). */
export function policySentence(changeLimitHours: number | null): string | null {
  return changeLimitHours != null && changeLimitHours > 0
    ? `Cancelando com menos de ${changeLimitHours} h de antecedência, o sinal não é devolvido.`
    : null
}

export function maskCpf(input: string): string {
  const d = input.replace(/\D/g, '').slice(0, 11)
  return d
    .replace(/^(\d{3})(\d)/, '$1.$2')
    .replace(/^(\d{3})\.(\d{3})(\d)/, '$1.$2.$3')
    .replace(/^(\d{3})\.(\d{3})\.(\d{3})(\d)/, '$1.$2.$3-$4')
}

export function CpfStep({
  summary,
  cents,
  holdMinutes,
  changeLimitHours,
  busy,
  error,
  onSubmit,
  kind = 'deposit',
}: {
  kind?: 'deposit' | 'package' | 'subscription'
  summary: string
  cents: number
  holdMinutes: number | null
  /** change_limit_hours when customers may cancel, otherwise null (no sentence). */
  changeLimitHours: number | null
  busy: boolean
  error: string | null
  onSubmit: (cpf: string) => void
}) {
  const [cpf, setCpf] = useState('')
  const ready = cpf.replace(/\D/g, '').length === 11
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault()
        if (ready && !busy) onSubmit(cpf.replace(/\D/g, ''))
      }}
    >
      <div className="bg-muted rounded-xl p-3 text-sm">{summary}</div>
      <div className="rounded-xl border p-4">
        {kind === 'subscription' ? (
          <>
            <h2 className="text-base font-semibold">Assinatura de {formatPrice(cents, 'pt-BR')} por mês</h2>
            <p className="text-muted-foreground mt-1 text-sm">
              Você paga a primeira mensalidade por Pix e as sessões do mês ficam disponíveis assim que o pagamento é confirmado.
              {holdMinutes ? ` O Pix vale por ${holdMinutes} minutos.` : ''} Nos meses seguintes o Asaas envia o Pix da mensalidade, e você cancela quando quiser em Meus horários.
            </p>
          </>
        ) : kind === 'package' ? (
          <>
            <h2 className="text-base font-semibold">Pacote de {formatPrice(cents, 'pt-BR')} por Pix</h2>
            <p className="text-muted-foreground mt-1 text-sm">
              Você paga por Pix e as sessões ficam disponíveis assim que o pagamento é confirmado.
              {holdMinutes ? ` O Pix vale por ${holdMinutes} minutos.` : ''}
            </p>
          </>
        ) : (
          <>
            <h2 className="text-base font-semibold">Sinal de {formatPrice(cents, 'pt-BR')} para confirmar</h2>
            <p className="text-muted-foreground mt-1 text-sm">
              Você paga o sinal por Pix e o horário fica garantido.
              {holdMinutes ? ` O horário fica reservado por ${holdMinutes} minutos enquanto você paga.` : ''}
            </p>
            {policySentence(changeLimitHours) && <p className="mt-1 text-sm font-medium">{policySentence(changeLimitHours)}</p>}
          </>
        )}
      </div>
      <div className="flex flex-col gap-1.5 text-sm">
        <label htmlFor="deposit-cpf">Seu CPF</label>
        <Input
          id="deposit-cpf"
          value={cpf}
          onChange={(e) => setCpf(maskCpf(e.target.value))}
          inputMode="numeric"
          autoComplete="off"
          placeholder="000.000.000-00"
          maxLength={14}
          aria-describedby="cpf-hint"
          required
        />
        <span id="cpf-hint" className="text-muted-foreground text-xs">
          O Pix exige o CPF. Ele vai direto para o Asaas da empresa e não fica guardado aqui.
        </span>
      </div>
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      <Button type="submit" size="lg" disabled={!ready || busy}>
        {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <QrCode className="size-5" aria-hidden />} Gerar o Pix
      </Button>
    </form>
  )
}

function fmtRemaining(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

const BASE64 = /^[A-Za-z0-9+/=]+$/

/**
 * QR + copy-and-paste + time left. `initial` comes from the booking answer; without it (coming back from
 * "Meus horários") the screen asks the server. Polls every 4 s, and as soon as the customer comes back to the tab.
 */
export function PixPay({
  slug,
  appointmentId,
  initial,
  changeLimitHours,
  onPaid,
  onGone,
  onBack,
  kind = 'deposit',
}: {
  /** 'package' / 'subscription': `appointmentId` is the id of the package / contract and the status comes from /pacotes/<id> or /assinaturas/<id>. */
  kind?: 'deposit' | 'package' | 'subscription'
  slug: string
  appointmentId: string
  initial: PixDeposit | null
  changeLimitHours: number | null
  onPaid: (deposit: PixDeposit) => void
  /** The hold ran out, the sign-in ended, or the appointment was cancelled and the deposit settled. */
  onGone: (reason: GoneReason) => void
  onBack?: () => void
}) {
  const [dep, setDep] = useState<PixDeposit | null>(initial)
  const [now, setNow] = useState(() => Date.now())
  const [copied, setCopied] = useState(false)
  const [failed, setFailed] = useState(false)
  const callbacks = useRef({ onPaid, onGone })
  useEffect(() => {
    callbacks.current = { onPaid, onGone }
  }, [onPaid, onGone])
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(copiedTimer.current), [])

  useEffect(() => {
    let alive = true
    let running = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async () => {
      if (!alive || running) return
      running = true
      clearTimeout(timer)
      const r = await api<PixDeposit & { appointment?: string }>(slug, kind === 'package' ? `/pacotes/${appointmentId}` : kind === 'subscription' ? `/assinaturas/${appointmentId}` : `/sinal/${appointmentId}`)
      running = false
      if (!alive) return
      if (r.data.signed_out) return callbacks.current.onGone('session')
      if (r.status === 404) return callbacks.current.onGone('expired')
      if (r.ok) {
        setFailed(false)
        const next: PixDeposit = {
          status: r.data.status,
          cents: r.data.cents,
          expires_at: r.data.expires_at,
          pix_payload: r.data.pix_payload,
          pix_qr: r.data.pix_qr,
        }
        setDep(next)
        if (next.status === 'paid') return callbacks.current.onPaid(next)
        if (next.status === 'refunded') return callbacks.current.onGone('refunded')
        if (next.status === 'kept') return callbacks.current.onGone('kept')
        if (next.status !== 'pending' || r.data.appointment === 'cancelled') return callbacks.current.onGone('expired')
      } else {
        setFailed(true)
      }
      timer = setTimeout(tick, 4000)
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') void tick()
    }
    document.addEventListener('visibilitychange', onVisible)
    // The first answer is immediate when we have nothing to show yet, otherwise a moment after the QR appears.
    timer = setTimeout(tick, initial ? 3000 : 0)
    return () => {
      alive = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [appointmentId, initial, kind, slug])

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  const copy = async () => {
    if (!dep?.pix_payload) return
    try {
      await navigator.clipboard.writeText(dep.pix_payload)
      setCopied(true)
      clearTimeout(copiedTimer.current)
      copiedTimer.current = setTimeout(() => setCopied(false), 3000)
    } catch {
      // The text is selectable in the box below: the customer can copy it by hand.
    }
  }

  if (!dep) {
    return (
      <p className="text-muted-foreground flex items-center gap-2 text-sm" role="status" aria-live="polite">
        <Loader2 className="size-4 animate-spin" aria-hidden /> {failed ? 'Sem conexão. Tentando de novo…' : 'Carregando o Pix…'}
      </p>
    )
  }

  const remaining = Date.parse(dep.expires_at) - now
  const qr = dep.pix_qr && BASE64.test(dep.pix_qr) ? dep.pix_qr : null
  return (
    <section className="flex flex-col gap-4 rounded-2xl border p-5" aria-labelledby="pix-title">
      {onBack && (
        <button type="button" onClick={onBack} className="text-muted-foreground flex w-fit items-center gap-1 text-sm">
          <ArrowLeft className="size-4" aria-hidden /> Voltar
        </button>
      )}
      <div>
        <h2 id="pix-title" className="text-base font-semibold">
          {kind === 'package' ? 'Pague o pacote de' : kind === 'subscription' ? 'Pague a primeira mensalidade de' : 'Pague o sinal de'} {formatPrice(dep.cents, 'pt-BR')} por Pix
        </h2>
        <p className="text-muted-foreground mt-1 text-sm">Abra o app do seu banco, escolha Pix e leia o QR Code ou cole o código.</p>
        {kind === 'deposit' && policySentence(changeLimitHours) && <p className="mt-1 text-sm font-medium">{policySentence(changeLimitHours)}</p>}
      </div>
      {qr && (
        // eslint-disable-next-line @next/next/no-img-element -- a data: image from the company's Asaas; next/image cannot optimise it
        <img src={`data:image/png;base64,${qr}`} alt="QR Code do Pix" width={224} height={224} className="mx-auto size-56 max-w-full rounded-lg border bg-white p-2" />
      )}
      {dep.pix_payload && (
        <div className="flex flex-col gap-2">
          <label htmlFor="pix-code" className="text-sm font-medium">
            Pix copia e cola
          </label>
          <textarea
            id="pix-code"
            readOnly
            value={dep.pix_payload}
            rows={3}
            onFocus={(e) => e.currentTarget.select()}
            className="bg-muted w-full resize-none rounded-lg border p-2 font-mono text-xs break-all"
          />
          <Button variant="outline" onClick={() => void copy()}>
            {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />} {copied ? 'Código copiado' : 'Copiar código'}
          </Button>
          <span className="sr-only" aria-live="polite">
            {copied ? 'Código copiado' : ''}
          </span>
        </div>
      )}
      <p className="text-muted-foreground flex items-center gap-2 text-sm">
        <Clock className="size-4 shrink-0" aria-hidden />
        {remaining > 0 ? (
          <span>
            Tempo para pagar: <strong className="text-foreground tabular-nums">{fmtRemaining(remaining)}</strong>
          </span>
        ) : (
          <span>O tempo acabou. Se você já pagou, aguarde a confirmação.</span>
        )}
      </p>
      <p className="text-muted-foreground flex items-center gap-2 text-sm" role="status" aria-live="polite">
        <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden />
        {failed ? 'Sem conexão. Tentando de novo…' : 'Aguardando o pagamento. Esta tela confirma sozinha.'}
      </p>
    </section>
  )
}
