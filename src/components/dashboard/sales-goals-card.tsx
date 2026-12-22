"use client"

import { useCallback, useEffect, useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Target } from 'lucide-react'

import { createClient } from '@/lib/supabase/client'
import { useAuth } from '@/hooks/use-auth'
import { useLanguage } from '@/hooks/use-language'
import { useTeams } from '@/hooks/use-teams'
import { formatCurrency } from '@/lib/currency'
import { safeTimezone } from '@/lib/calendar/range'
import { fetchGoalProgress, goalKey, type GoalProgress } from '@/lib/sales-goals/data'
import { forecastOfMonth } from '@/lib/sales-forecast/columns'
import { fetchSalesForecast } from '@/lib/sales-forecast/data'
import type { ForecastRow } from '@/lib/sales-forecast/types'
import {
  currentMonth,
  dayOfMonth,
  daysInMonth,
  monthPhase,
  paceStatus,
  percent,
  remaining,
  shiftMonth,
  type PaceStatus,
} from '@/lib/sales-goals/pace'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { EmptyState } from './empty-state'
import { SalesGoalsDialog, type Member } from './sales-goals-dialog'
import { Skeleton } from './skeleton'

const SCOPE_RANK = { account: 0, team: 1, member: 2 } as const

const CHIP: Record<Exclude<PaceStatus, 'none'>, { label: string; className: string }> = {
  hit: { label: 'Goal hit', className: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' },
  on_pace: { label: 'On pace', className: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' },
  behind: { label: 'Behind pace', className: 'bg-amber-500/10 text-amber-700 dark:text-amber-400' },
  missed: { label: 'Goal missed', className: 'bg-red-500/10 text-red-600 dark:text-red-400' },
}

/**
 * "Metas do mês" — company / team / seller goals with progress from the
 * exact SQL aggregate (migration 103). Owner / admin see every goal and can
 * edit from the current month on; everyone else only gets what the database
 * lets them read (company, own teams, own goal) and no edit button. Past
 * months are read-only. The dashboard gates it on the `pipelines` module.
 */
export function SalesGoalsCard({ refreshToken = 0 }: { refreshToken?: number }) {
  const { t, language } = useLanguage()
  const { accountId, user, canManageMembers, defaultCurrency, preferences, profileLoading } = useAuth()
  const timezone = safeTimezone(preferences.business_hours?.timezone)
  const { active: teams, byId: teamById } = useTeams()

  // A tab left open across midnight of the 1st moves on when it is looked at again.
  const [, setClock] = useState(0)
  useEffect(() => {
    const bump = () => setClock((n) => n + 1)
    window.addEventListener('focus', bump)
    document.addEventListener('visibilitychange', bump)
    return () => {
      window.removeEventListener('focus', bump)
      document.removeEventListener('visibilitychange', bump)
    }
  }, [])
  const current = currentMonth(timezone)
  const [month, setMonth] = useState<string | null>(null)
  const shown = month ?? current
  // Rows are kept with the month they belong to: another month's numbers are never shown.
  const [data, setData] = useState<{ month: string; rows: GoalProgress[]; failed: boolean } | null>(null)
  const rows = data && data.month === shown ? data.rows : null
  const failed = data?.month === shown && data.failed
  const [members, setMembers] = useState<Member[]>([])
  // profiles.id by auth user id: deals.assigned_to holds the profile id, goals hold the user id.
  const [profileIds, setProfileIds] = useState<Record<string, string>>({})
  const [forecast, setForecast] = useState<{ month: string; rows: ForecastRow[] } | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    if (!accountId) return
    let cancelled = false
    createClient()
      .from('profiles')
      .select('id, user_id, full_name')
      .eq('account_id', accountId)
      .then(({ data, error }) => {
        if (cancelled || error || !data) return
        const list = data as { id?: string; user_id: string; full_name: string | null }[]
        setMembers(list.map((p) => ({ user_id: p.user_id, name: p.full_name || '' })))
        setProfileIds(Object.fromEntries(list.filter((p) => p.id).map((p) => [p.user_id, p.id as string])))
      })
    return () => {
      cancelled = true
    }
  }, [accountId])

  useEffect(() => {
    if (!accountId) return
    let cancelled = false
    fetchGoalProgress(createClient(), accountId, shown)
      .then((r) => {
        if (!cancelled) setData({ month: shown, rows: r, failed: false })
      })
      .catch((err) => {
        if (cancelled) return
        console.error('[dashboard] sales goals failed:', err)
        setData({ month: shown, rows: [], failed: true })
      })
    return () => {
      cancelled = true
    }
  }, [accountId, shown, refreshToken, tick])

  // "Previsão do mês" only exists for the running month; a failed read just leaves the line out.
  useEffect(() => {
    if (!accountId || shown !== current) return
    let cancelled = false
    fetchSalesForecast(createClient(), accountId, null, current, 1)
      .then((r) => {
        if (!cancelled) setForecast({ month: current, rows: r })
      })
      .catch((err) => console.error('[dashboard] sales forecast failed:', err))
    return () => {
      cancelled = true
    }
  }, [accountId, shown, current, refreshToken, tick])
  const forecastRows = forecast?.month === shown ? forecast.rows : null
  const forecastOf = (g: GoalProgress): number | null => {
    if (!forecastRows || g.metric !== 'won_value') return null
    if (g.scope === 'account') return forecastOfMonth(forecastRows, shown)
    if (g.scope === 'member') {
      const pid = g.user_id ? profileIds[g.user_id] : undefined
      return pid ? forecastOfMonth(forecastRows, shown, { id: pid }) : null
    }
    return null
  }

  const memberName = useCallback(
    (id: string | null) => members.find((m) => m.user_id === id)?.name || t('Unnamed salesperson'),
    [members, t],
  )
  const labelOf = useCallback(
    (g: GoalProgress) => {
      if (g.scope === 'account') return t('Company')
      if (g.scope === 'team') return teamById.get(g.team_id ?? '')?.name ?? t('Team')
      return g.user_id === user?.id && !canManageMembers ? t('Your goal') : memberName(g.user_id)
    },
    [teamById, memberName, user?.id, canManageMembers, t],
  )

  const sorted = useMemo(
    () =>
      [...(rows ?? [])].sort(
        (a, b) =>
          SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope] ||
          labelOf(a).localeCompare(labelOf(b), language) ||
          a.metric.localeCompare(b.metric),
      ),
    [rows, labelOf, language],
  )

  const phase = monthPhase(shown, current)
  const day = dayOfMonth(timezone)
  const total = daysInMonth(shown)
  const editable = canManageMembers && shown === current
  const money = (n: number) => formatCurrency(n, defaultCurrency)
  const count = (n: number) => `${n.toLocaleString(language)} ${n === 1 ? t('deal won') : t('deals won')}`
  const fmt = (g: GoalProgress, n: number) => (g.metric === 'won_value' ? money(n) : count(n))
  // Under R$ 1 left (but not hit) shows the cents, never "R$ 0".
  const fmtLeft = (g: GoalProgress, n: number) =>
    g.metric === 'won_value' && n < 1
      ? new Intl.NumberFormat('pt-BR', { style: 'currency', currency: defaultCurrency || 'BRL', minimumFractionDigits: 2 }).format(n)
      : fmt(g, n)
  const plain = (g: GoalProgress, n: number) => (g.metric === 'won_value' ? money(n) : n.toLocaleString(language))

  const [shownYear, shownMonth] = shown.split('-').map(Number)
  const monthText = new Intl.DateTimeFormat(language, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    Date.UTC(shownYear, shownMonth - 1, 1),
  )
  const monthLabel = monthText.charAt(0).toUpperCase() + monthText.slice(1)

  const loading = profileLoading || rows === null
  // A seller with nothing assigned does not need an empty box on the dashboard.
  if (!loading && !failed && !canManageMembers && rows!.length === 0 && shown === current) return null

  return (
    <section className="flex flex-col rounded-xl border border-border bg-card" data-no-translate>
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Target className="h-4 w-4 text-primary" aria-hidden />
            {t('Monthly goals')}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {phase === 'past' ? t('Read-only: this month is closed') : t('Closed deals in the month against the goal')}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 rounded-lg bg-muted/60 p-1">
            <button
              type="button"
              aria-label={t('Previous month')}
              onClick={() => setMonth(shiftMonth(shown, -1))}
              className="rounded-md p-1 text-muted-foreground transition-colors hover:text-foreground"
            >
              <ChevronLeft className="h-4 w-4" aria-hidden />
            </button>
            <span className="min-w-28 text-center text-xs font-medium text-foreground" aria-live="polite">
              {monthLabel}
            </span>
            <button
              type="button"
              aria-label={t('Next month')}
              disabled={shown >= current}
              onClick={() => setMonth(shiftMonth(shown, 1))}
              className="rounded-md p-1 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-40"
            >
              <ChevronRight className="h-4 w-4" aria-hidden />
            </button>
          </div>
          {editable && (
            <Button size="sm" variant="outline" onClick={() => setDialogOpen(true)}>
              {t('Set goals')}
            </Button>
          )}
        </div>
      </header>

      {loading ? (
        <div className="space-y-3 p-5">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-11/12" />
        </div>
      ) : failed && sorted.length === 0 ? (
        <p className="p-5 text-sm text-muted-foreground">{t('Could not load the goals.')}</p>
      ) : sorted.length === 0 ? (
        <EmptyState
          icon={Target}
          title={shown === current ? t('No goals yet') : t('No goals in this month')}
          hint={
            shown === current && canManageMembers
              ? t('Set a monthly goal for the company, a team or a seller and follow the progress here.')
              : undefined
          }
          className="m-5"
        />
      ) : (
        <ul className="divide-y divide-border/70">
          {sorted.map((g) => {
            const pct = percent(g)
            const status = paceStatus(g, phase, day, total)
            const chip = status === 'none' ? null : CHIP[status]
            const label = labelOf(g)
            const metricLabel = g.metric === 'won_value' ? t('Won value') : t('Won deals')
            return (
              <li key={goalKey(g)} className="px-5 py-3">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <p className="min-w-0 truncate text-sm font-medium text-foreground">
                    {label} <span className="text-xs font-normal text-muted-foreground">· {metricLabel}</span>
                  </p>
                  {chip && (
                    <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium', chip.className)}>{t(chip.label)}</span>
                  )}
                </div>
                <div
                  role="progressbar"
                  aria-label={`${label} · ${metricLabel}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.min(pct, 100)}
                  aria-valuetext={`${pct}%`}
                  className="mt-2 h-2 overflow-hidden rounded-full bg-muted"
                >
                  <div
                    className={cn('h-full rounded-full', status === 'missed' ? 'bg-red-500/70' : status === 'behind' ? 'bg-amber-500' : 'bg-primary')}
                    style={{ width: `${Math.min(pct, 100)}%` }}
                  />
                </div>
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 text-xs text-muted-foreground tabular-nums">
                  <span>
                    {plain(g, g.achieved)} {t('of')} {fmt(g, g.target)} ({pct}%)
                  </span>
                  {remaining(g) > 0 && (
                    <span>
                      {t('short by')} {fmtLeft(g, remaining(g))}
                    </span>
                  )}
                </div>
                {(() => {
                  const f = forecastOf(g)
                  return f === null ? null : (
                    <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                      {t('Month forecast')}: {money(f)} ({percent({ target: g.target, achieved: f })}% {t('of the goal')})
                    </p>
                  )
                })()}
              </li>
            )
          })}
        </ul>
      )}

      {editable && accountId && (
        <SalesGoalsDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          accountId={accountId}
          month={current}
          goals={rows ?? []}
          teams={teams}
          members={members}
          labelOf={labelOf}
          format={fmt}
          onChanged={() => setTick((n) => n + 1)}
        />
      )}
    </section>
  )
}
