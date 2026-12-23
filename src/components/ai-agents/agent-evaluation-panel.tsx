'use client';

import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { useLanguage } from '@/hooks/use-language';
import {
  LAB_CRITERIA,
  type LabEvaluation,
  type LabRatings,
} from '@/lib/ai/lab-evaluations';
import { LAB_SCENARIOS } from '@/lib/ai/lab-scenarios';
import { SKILLS } from '@/lib/ai/skills';

type Prepared = { receipt: string; expiresAt: string };

function EvaluationForm({
  agentId,
  prepared,
  onSaved,
}: {
  agentId: string;
  prepared: Prepared;
  onSaved: () => void;
}) {
  const { t } = useLanguage();
  const [ratings, setRatings] = useState<Partial<LabRatings>>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const complete = LAB_CRITERIA.every((c) => ratings[c.key] !== undefined);

  async function save() {
    if (!complete || saving || saved) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/ai/agents/${agentId}/evaluations`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ receipt: prepared.receipt, ratings }),
      });
      if (!res.ok) {
        setError(
          res.status === 400
            ? 'This test can no longer be saved. Prepare a new test.'
            : res.status === 409
              ? 'Evaluation history is full. Delete saved evaluations before saving more.'
              : res.status === 401 || res.status === 403
                ? 'You no longer have permission to save evaluations. Check your access and plan.'
                : 'Could not save the evaluation. Your ratings were kept; try again.'
        );
        return;
      }
      setSaved(true);
      onSaved();
    } catch {
      setError(
        'Could not save the evaluation. Your ratings were kept; try again.'
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      className="border-border space-y-4 border-t pt-6"
      aria-label={t('Human evaluation')}
    >
      <h2 className="text-foreground text-base font-semibold">
        {t('Human evaluation')}
      </h2>
      <p className="text-muted-foreground text-sm">
        {t(
          'Rate each criterion from 0 (not met) to 4 (fully met). Score = sum of ratings / 24 × 100, rounded. This is your assessment, not an automatic security guarantee.'
        )}
      </p>
      <p className="text-muted-foreground text-sm">
        {t(
          "Saving stores the test message, answer and instructions for your company's admins. Use fictional data. Saving does not call the AI again. Unsaved tests expire after one hour."
        )}
      </p>
      <div className="grid gap-4 sm:grid-cols-2">
        {LAB_CRITERIA.map(({ key, label }) => (
          <div className="space-y-2" key={key}>
            <Label htmlFor={`lab-rating-${key}`}>{t(label)}</Label>
            <select
              id={`lab-rating-${key}`}
              value={ratings[key] ?? ''}
              disabled={saving || saved}
              onChange={(e) =>
                setRatings((r) => ({
                  ...r,
                  [key]:
                    e.target.value === '' ? undefined : Number(e.target.value),
                }))
              }
              className="border-input bg-background text-foreground h-9 w-full rounded-lg border px-2 text-sm"
            >
              <option value="">{t('Choose a rating')}</option>
              {[0, 1, 2, 3, 4].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </div>
        ))}
      </div>
      {error ? (
        <p role="alert" className="text-destructive text-sm">
          {t(error)}
        </p>
      ) : null}
      <Button
        disabled={!complete || saving || saved}
        onClick={() => void save()}
      >
        {t(saving ? 'Saving…' : 'Save evaluation')}
      </Button>
      {saved ? (
        <p role="status" className="text-foreground text-sm">
          {t('Evaluation saved')}
        </p>
      ) : null}
    </section>
  );
}

function EvaluationDetail({ evaluation }: { evaluation: LabEvaluation }) {
  const { t, language } = useLanguage();
  const scenario = LAB_SCENARIOS.find((s) => s.id === evaluation.scenario_id);
  const result = evaluation.result;
  function configValue(value: unknown): string {
    if (typeof value === 'boolean') return t(value ? 'Yes' : 'No');
    if (typeof value === 'string' || typeof value === 'number') return String(value) || '—';
    if (Array.isArray(value)) return value.map((v) => t(SKILLS.find((s) => s.id === v)?.label ?? String(v))).join(', ') || '—';
    return '—';
  }
  return (
    <article className="border-border min-w-0 space-y-4 rounded-lg border p-4">
      <h3 className="text-foreground text-sm font-semibold">
        {new Intl.DateTimeFormat(language, {
          dateStyle: 'short',
          timeStyle: 'short',
        }).format(new Date(evaluation.created_at))}
      </h3>
      <p className="text-muted-foreground text-sm">
        {t(scenario?.label ?? 'My own message')}
      </p>
      <dl className="grid grid-cols-2 gap-3 text-sm">
        <div>
          <dt>{t('Human score')}</dt>
          <dd className="font-medium">{evaluation.score}/100</dd>
        </div>
        <div>
          <dt>{t('Latency')}</dt>
          <dd>{result.latency_ms} ms</dd>
        </div>
        <div>
          <dt>{t('Cost')}</dt>
          <dd>
            {new Intl.NumberFormat(language, {
              style: 'currency',
              currency: 'USD',
              maximumFractionDigits: 4,
            }).format(result.cost_cents / 100)}
          </dd>
        </div>
        <div>
          <dt>{t('Tokens')}</dt>
          <dd>
            {result.input_tokens} + {result.output_tokens}
          </dd>
        </div>
      </dl>
      <p className="text-sm break-words" data-no-translate>
        {result.model}
      </p>
      <div className="space-y-2">
        <h4 className="text-sm font-medium">{t('Customer message')}</h4>
        <p
          className="text-sm break-words whitespace-pre-wrap"
          data-no-translate
        >
          {evaluation.message}
        </p>
      </div>
      <div className="space-y-2">
        <h4 className="text-sm font-medium">{t('Result')}</h4>
        {result.parts.map((part, i) => (
          <p
            className="text-sm break-words whitespace-pre-wrap"
            key={i}
            data-no-translate
          >
            {part}
          </p>
        ))}
      </div>
      <dl className="space-y-1 text-sm">
        {LAB_CRITERIA.map(({ key, label }) => (
          <div className="flex justify-between gap-2" key={key}>
            <dt>{t(label)}</dt>
            <dd>{evaluation.ratings[key]}/4</dd>
          </div>
        ))}
      </dl>
      <details>
        <summary className="cursor-pointer text-sm font-medium">
          {t('Agent configuration and knowledge')}
        </summary>
        <div className="mt-3 space-y-4 text-sm">
          <dl className="space-y-3">
            {[
              ['Name', evaluation.snapshot.agent.name],
              ['Instructions', evaluation.snapshot.agent.instructions],
              ['Tone', evaluation.snapshot.agent.tone],
              ['Model', evaluation.snapshot.agent.model],
              ['Knowledge base enabled', evaluation.snapshot.agent.knowledge_enabled],
              ['Skills', evaluation.snapshot.agent.skills],
              ['Split reply into messages', evaluation.snapshot.agent.split_messages],
              ['Maximum characters per message', evaluation.snapshot.agent.max_chars_per_message],
              ['Maximum messages per turn', evaluation.snapshot.agent.max_messages_per_turn],
              [
                'Account instructions',
                evaluation.snapshot.account_instructions,
              ],
            ].map(([label, value]) => (
              <div key={String(label)}>
                <dt className="text-muted-foreground">{t(String(label))}</dt>
                <dd
                  className="break-words whitespace-pre-wrap"
                  data-no-translate
                >
                  {configValue(value)}
                </dd>
              </div>
            ))}
          </dl>
          <h4 className="font-medium">{t('Knowledge base used')}</h4>
          {result.knowledge.length ? (
            <ul className="space-y-3">
              {result.knowledge.map((item, i) => (
                <li key={i} className="space-y-1">
                  <p className="font-medium" data-no-translate>
                    {item.title}{' '}
                    {item.version_no
                      ? `· ${t('Version')} ${item.version_no}`
                      : ''}
                  </p>
                  {item.content ? (
                    <p
                      className="break-words whitespace-pre-wrap"
                      data-no-translate
                    >
                      {item.content}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">
              {t('No knowledge-base snippet was used.')}
            </p>
          )}
        </div>
      </details>
    </article>
  );
}

export function AgentEvaluationPanel({
  agentId,
  prepared,
}: {
  agentId: string;
  prepared: Prepared | null;
}) {
  const { t, language } = useLanguage();
  const [history, setHistory] = useState<LabEvaluation[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const historyRevision = useRef(0);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    const revision = ++historyRevision.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/ai/agents/${agentId}/evaluations`, {
        cache: 'no-store',
      });
      if (!res.ok) throw new Error();
      const body = (await res.json()) as { evaluations: LabEvaluation[] };
      if (revision !== historyRevision.current) return;
      setHistory(body.evaluations);
      setSelected((ids) =>
        ids.filter((id) => body.evaluations.some((e) => e.id === id))
      );
    } catch {
      if (revision === historyRevision.current) setError('Could not load evaluation history. Try again.');
    } finally {
      if (revision === historyRevision.current) setLoading(false);
    }
  }

  async function remove(id: string) {
    if (deleting) return;
    setDeleting(id);
    setError(null);
    try {
      const res = await fetch(`/api/ai/agents/${agentId}/evaluations/${id}`, {
        method: 'DELETE',
      });
      if (!res.ok) throw new Error();
      historyRevision.current++;
      setLoading(false);
      setHistory((rows) => rows?.filter((row) => row.id !== id) ?? null);
      setSelected((ids) => ids.filter((v) => v !== id));
      setConfirmDelete(null);
    } catch {
      setError('Could not delete the evaluation. Try again.');
    } finally {
      setDeleting(null);
    }
  }

  const compared = selected.flatMap(
    (id) => history?.filter((e) => e.id === id) ?? []
  );
  return (
    <div className="text-foreground space-y-6">
      {prepared ? (
        <EvaluationForm
          key={prepared.receipt}
          agentId={agentId}
          prepared={prepared}
          onSaved={() => {
            if (history !== null) void load();
          }}
        />
      ) : null}
      <section className="border-border space-y-4 border-t pt-6">
        <h2 className="text-base font-semibold">{t('Evaluation history')}</h2>
        <Button
          variant="outline"
          disabled={loading || deleting !== null}
          onClick={() => void load()}
        >
          {t(history === null ? 'View history' : 'Refresh history')}
        </Button>
        {error ? (
          <p role="alert" className="text-destructive text-sm">
            {t(error)}
          </p>
        ) : null}
        {history !== null ? (
          <>
            <p className="text-muted-foreground text-sm">
              {t(
                'Latest 50 evaluations. Select two to compare. Deleting an evaluation removes its saved content; AI usage stays in your budget.'
              )}
            </p>
            {history.length === 0 ? (
              <p className="text-muted-foreground text-sm">
                {t('No saved evaluations yet.')}
              </p>
            ) : null}
            <ul className="divide-border divide-y">
              {history.map((entry) => (
                <li
                  key={entry.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3"
                >
                  <label className="flex min-w-0 items-center gap-2 text-sm">
                    <Checkbox
                      checked={selected.includes(entry.id)}
                      disabled={
                        loading ||
                        deleting !== null ||
                        (selected.length === 2 && !selected.includes(entry.id))
                      }
                      aria-label={`${t('Select evaluation')} ${entry.id}`}
                      onCheckedChange={(checked) =>
                        setSelected((ids) =>
                          checked
                            ? [...ids, entry.id]
                            : ids.filter((id) => id !== entry.id)
                        )
                      }
                    />
                    <span>
                      {new Intl.DateTimeFormat(language, {
                        dateStyle: 'short',
                        timeStyle: 'short',
                      }).format(new Date(entry.created_at))}{' '}
                      · {entry.score}/100
                    </span>
                  </label>
                  {confirmDelete === entry.id ? (
                    <div className="space-y-2">
                      <p className="text-muted-foreground text-sm">
                        {t(
                          'This permanently removes the saved test. AI usage will not be removed.'
                        )}
                      </p>
                      <div className="flex gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={deleting !== null || loading}
                          onClick={() => setConfirmDelete(null)}
                        >
                          {t('Cancel')}
                        </Button>
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={deleting !== null || loading}
                          onClick={() => void remove(entry.id)}
                        >
                          {t('Confirm deletion')}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={deleting !== null || loading}
                      onClick={() => setConfirmDelete(entry.id)}
                      aria-label={`${t('Delete evaluation')} ${entry.id}`}
                    >
                      {t('Delete evaluation')}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            {compared.length ? (
              <section
                className="space-y-4"
                aria-label={t('Saved evaluation details')}
              >
                <h2 className="text-base font-semibold">
                  {t(
                    compared.length === 2
                      ? 'Evaluation comparison'
                      : 'Saved evaluation details'
                  )}
                </h2>
                {compared.length === 2 ? (
                  <p className="text-muted-foreground text-sm">
                    {t('Difference (second minus first)')}: {t('Human score')}{' '}
                    {compared[1].score - compared[0].score}; {t('Latency')}{' '}
                    {compared[1].result.latency_ms -
                      compared[0].result.latency_ms}{' '}
                    ms; {t('Cost')}{' '}
                    {new Intl.NumberFormat(language, {
                      style: 'currency',
                      currency: 'USD',
                      maximumFractionDigits: 4,
                    }).format(
                      (compared[1].result.cost_cents -
                        compared[0].result.cost_cents) /
                        100
                    )}
                    .
                  </p>
                ) : null}
                <div className="grid gap-4 lg:grid-cols-2">
                  {compared.map((evaluation) => (
                    <EvaluationDetail
                      key={evaluation.id}
                      evaluation={evaluation}
                    />
                  ))}
                </div>
              </section>
            ) : null}
          </>
        ) : null}
      </section>
    </div>
  );
}
