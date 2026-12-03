"use client";

import { useEffect, useMemo, useState } from "react";
import { BarChart3, Download } from "lucide-react";

import { useAuth } from "@/hooks/use-auth";
import { useCan } from "@/hooks/use-can";
import { useConversationCategories } from "@/hooks/use-conversation-categories";
import { useLanguage } from "@/hooks/use-language";
import { PageHero } from "@/components/layout/page-hero";
import { NAV_COPY } from "@/components/layout/nav-config";
import { useTeams } from "@/hooks/use-teams";
import { safeTimezone } from "@/lib/calendar/range";
import { createClient } from "@/lib/supabase/client";
import {
  DEFAULT_TIMEZONE,
  fetchSupportBacklog,
  fetchSupportReport,
  isValidPeriod,
  lastDays,
  reportsCopy,
  type BacklogRow,
  type ReportChannel,
  type ReportFilters,
  type ReportPeriod,
  type ReportRow,
} from "@/lib/support/reports";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { BacklogSection, GroupSection, OverviewSection, PrioritySection } from "./report-sections";
import { OriginSection } from "./origin-section";
import { AiSection } from "./ai-section";
import { TeamSection } from "./team-section";

type Preset = 7 | 30 | 90 | "custom";

interface Data {
  all: ReportRow[];
  category: ReportRow[];
  team: ReportRow[];
  agent: ReportRow[];
  priority: ReportRow[];
  backlog: BacklogRow[];
}

/** Period pills: same tinted-active pill as the inbox / contacts filters. */
const PILL =
  "h-7 rounded-full px-3 text-xs transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none";
const PILL_ON = "bg-primary/15 font-medium text-primary";
const PILL_OFF = "text-muted-foreground hover:bg-muted hover:text-foreground";

/**
 * /reports: period + filters on top, then plain tables. Every number comes
 * from the exact aggregate of migration 075 (no row limit); admin / owner only.
 */
export function ReportsView() {
  const { language } = useLanguage();
  const copy = reportsCopy(language);
  const { accountId, preferences, profileLoading, defaultCurrency } = useAuth();
  const allowed = useCan("view-reports");
  const canEditSpend = useCan("edit-settings");
  const timezone = safeTimezone(preferences.business_hours?.timezone);

  const [preset, setPreset] = useState<Preset>(30);
  const [custom, setCustom] = useState<ReportPeriod>(() => lastDays(30, DEFAULT_TIMEZONE));
  const [filters, setFilters] = useState<ReportFilters>({});
  const [data, setData] = useState<Data | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [tick, setTick] = useState(0);

  const { active: teams, byId: teamById } = useTeams();
  const { active: categories, byId: categoryById } = useConversationCategories();
  const [members, setMembers] = useState<Map<string, string>>(() => new Map());

  const period: ReportPeriod = useMemo(
    () => (preset === "custom" ? custom : lastDays(preset, timezone)),
    [preset, custom, timezone],
  );
  const periodOk = isValidPeriod(period);

  useEffect(() => {
    if (!accountId || !allowed) return;
    let cancelled = false;
    createClient()
      .from("profiles")
      .select("user_id, full_name")
      .eq("account_id", accountId)
      .then(({ data: rows, error }) => {
        if (cancelled || error || !rows) return;
        setMembers(new Map((rows as { user_id: string; full_name: string | null }[]).map((p) => [p.user_id, p.full_name || "?"])));
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, allowed]);

  useEffect(() => {
    if (!accountId || !allowed || !periodOk) return;
    let cancelled = false;
    const db = createClient();
    Promise.all([
      fetchSupportReport(db, accountId, period, "all", filters),
      fetchSupportReport(db, accountId, period, "category", filters),
      fetchSupportReport(db, accountId, period, "team", filters),
      fetchSupportReport(db, accountId, period, "agent", filters),
      fetchSupportReport(db, accountId, period, "priority", filters),
      fetchSupportBacklog(db, accountId, filters),
    ])
      .then(([all, category, team, agent, priority, backlog]) => {
        if (cancelled) return;
        setData({ all, category, team, agent, priority, backlog });
        setState("ready");
      })
      .catch((err) => {
        console.error("[reports] load failed:", err);
        if (!cancelled) setState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, allowed, period, periodOk, filters, tick]);

  function setFilter(patch: Partial<ReportFilters>) {
    setState("loading");
    setFilters((f) => ({ ...f, ...patch }));
  }

  const exportHref = useMemo(() => {
    const q = new URLSearchParams({ from: period.from, to: period.to });
    for (const [k, v] of Object.entries(filters)) if (v) q.set(k, String(v));
    return `/api/reports/export?${q.toString()}`;
  }, [period, filters]);

  const categoryLabel = (key: string | null) => (key ? (categoryById.get(key)?.name ?? "?") : copy.none);
  const teamLabel = (key: string | null) => (key ? (teamById.get(key)?.name ?? "?") : copy.none);
  const agentLabel = (key: string | null) => (key ? (members.get(key) ?? "?") : copy.none);

  if (profileLoading) return null;
  if (!allowed) {
    return (
      <div className="mx-auto max-w-6xl p-4 sm:p-6">
        <p className="text-sm text-muted-foreground">{copy.forbidden}</p>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl space-y-8 p-4 sm:p-6" data-no-translate>
      <PageHero
        icon={BarChart3}
        section={(NAV_COPY[language] ?? NAV_COPY["pt-BR"]).sections.service}
        title={copy.title}
        description={copy.intro}
        actions={
          <Button
            variant="ghost"
            size="sm"
            disabled={!periodOk}
            render={<a href={exportHref} download />}
            nativeButton={false}
          >
            <Download aria-hidden />
            {copy.export}
          </Button>
        }
      />

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span id="reports-period" className="mr-1 text-xs text-muted-foreground">
            {copy.period}
          </span>
          <div role="group" aria-labelledby="reports-period" className="flex flex-wrap items-center gap-1">
            {([7, 30, 90, "custom"] as const).map((p) => (
              <button
                key={p}
                type="button"
                aria-pressed={preset === p}
                onClick={() => {
                  if (p === "custom" && preset !== "custom") setCustom(period);
                  setState("loading");
                  setPreset(p);
                }}
                className={cn(PILL, preset === p ? PILL_ON : PILL_OFF)}
              >
                {p === "custom" ? copy.custom : copy.days(p)}
              </button>
            ))}
          </div>
        </div>

        {preset === "custom" && (
          <div className="flex flex-wrap items-center gap-2">
            {(["from", "to"] as const).map((k) => (
              <div key={k} className="flex items-center gap-1.5">
                <Label htmlFor={`reports-${k}`} className="text-xs font-normal text-muted-foreground">
                  {copy[k]}
                </Label>
                <Input
                  id={`reports-${k}`}
                  type="date"
                  value={custom[k]}
                  aria-invalid={!periodOk}
                  onChange={(e) => {
                    setState("loading");
                    setCustom((c) => ({ ...c, [k]: e.target.value }));
                  }}
                  className="h-7 w-36 text-xs"
                />
              </div>
            ))}
          </div>
        )}

        <span aria-hidden className="hidden h-4 w-px bg-border sm:block" />

        <FilterSelect label={copy.team} value={filters.team_id} all={copy.all} onChange={(v) => setFilter({ team_id: v })}>
          {teams.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </FilterSelect>
        <FilterSelect label={copy.category} value={filters.category_id} all={copy.all} onChange={(v) => setFilter({ category_id: v })}>
          {categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </FilterSelect>
        <FilterSelect label={copy.agent} value={filters.agent_id} all={copy.all} onChange={(v) => setFilter({ agent_id: v })}>
          {[...members.entries()].map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </FilterSelect>
        <FilterSelect
          label={copy.channel}
          value={filters.channel}
          all={copy.all}
          onChange={(v) => setFilter({ channel: (v as ReportChannel | null) ?? null })}
        >
          {(["official", "qr", "instagram", "messenger"] as const).map((c) => (
            <option key={c} value={c}>
              {copy.channels[c]}
            </option>
          ))}
        </FilterSelect>
      </div>

      <div aria-live="polite" className="space-y-8">
        {!periodOk ? (
          <p role="alert" className="text-sm text-destructive">
            {copy.error}
          </p>
        ) : state === "error" ? (
          <p role="alert" className="text-sm text-muted-foreground">
            {copy.error}{" "}
            <button
              type="button"
              onClick={() => {
                setState("loading");
                setTick((n) => n + 1);
              }}
              className="text-foreground underline underline-offset-2"
            >
              {copy.retry}
            </button>
          </p>
        ) : !data ? (
          <p className="text-sm text-muted-foreground">{copy.loading}</p>
        ) : (
          <div
            className={cn(
              "space-y-8 transition-opacity duration-200 motion-reduce:transition-none",
              state === "loading" && "opacity-60",
            )}
          >
            <OverviewSection row={data.all[0]} copy={copy} language={language} />
            <GroupSection title={copy.byCategory} rows={data.category} labelFor={categoryLabel} copy={copy} language={language} testId="reports-category" />
            <GroupSection title={copy.byTeam} rows={data.team} labelFor={teamLabel} copy={copy} language={language} testId="reports-team" />
            <GroupSection title={copy.byAgent} rows={data.agent} labelFor={agentLabel} copy={copy} language={language} testId="reports-agent" />
            <PrioritySection rows={data.priority} copy={copy} />
            <BacklogSection rows={data.backlog} copy={copy} />
          </div>
        )}
      </div>

      {/* Where the customers came from (migration 109): its own numbers, same period. */}
      <OriginSection
        period={period}
        periodOk={periodOk}
        timezone={timezone}
        currency={defaultCurrency || "BRL"}
        accountId={accountId}
        canEditSpend={canEditSpend}
      />

      {/* What the AI did, and how each member performed (migration 111): same period. */}
      <AiSection accountId={accountId} period={period} periodOk={periodOk} timezone={timezone} />
      <TeamSection
        accountId={accountId}
        period={period}
        periodOk={periodOk}
        timezone={timezone}
        currency={defaultCurrency || "BRL"}
        members={members}
      />
    </div>
  );
}

function FilterSelect({
  label,
  value,
  all,
  onChange,
  children,
}: {
  label: string;
  value: string | null | undefined;
  all: string;
  onChange: (value: string | null) => void;
  children: React.ReactNode;
}) {
  const id = `reports-filter-${label}`;
  const active = !!value;
  // A pill: the label inside, the native select (keyboard + mobile pickers
  // for free) borderless next to it. Tinted when a value is set.
  return (
    <div
      className={cn(
        "inline-flex h-7 items-center gap-1 rounded-full border pl-3 pr-1 text-xs transition-colors duration-150 motion-reduce:transition-none focus-within:ring-3 focus-within:ring-ring/50",
        active ? "border-transparent bg-primary/15 text-primary" : "border-border text-muted-foreground hover:bg-muted",
      )}
    >
      <Label htmlFor={id} className="text-xs font-normal text-inherit">
        {label}
      </Label>
      <select
        id={id}
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || null)}
        className={cn(
          "h-full max-w-40 truncate rounded-full bg-transparent pr-1 text-xs outline-none",
          active ? "font-medium text-primary" : "text-foreground",
        )}
      >
        <option value="">{all}</option>
        {children}
      </select>
    </div>
  );
}
