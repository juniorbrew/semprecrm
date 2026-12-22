'use client';

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Webhook,
} from 'lucide-react';
import { toast } from 'sonner';

import { createClient } from '@/lib/supabase/client';
import { useAuth, useEntitlements } from '@/hooks/use-auth';
import { useLanguage } from '@/hooks/use-language';
// Not the '@/lib/lead-capture' barrel: it re-exports ingest, which pulls
// server-only code (node:crypto via lgpd/suppression) into this client bundle.
import {
  DEFAULT_FIELD_MAP,
  LEAD_STANDARD_FIELDS,
  normalizeFieldMap,
  type LeadStandardField,
} from '@/lib/lead-capture/map-fields';
import {
  curlExample,
  htmlFormExample,
  leadWebhookUrl,
  resolveSiteUrl,
} from '@/lib/lead-capture/webhook-url';
import {
  deleteLeadSource,
  listLeadSourceEvents,
  listLeadSources,
  updateLeadSource,
  type LeadSourcePatch,
} from '@/lib/lead-capture/client';
import { formatRelative } from '@/lib/automations/trigger-meta';
import type {
  AccountMember,
  CustomField,
  LeadSource,
  LeadSourceEvent,
  LeadSourceFieldMap,
  Pipeline,
  PipelineStage,
  Tag,
} from '@/types';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

import { SiteBotEditor } from './site-bot-editor';
import { SiteBotsGroup } from './site-bots-group';
import { SettingsChip } from './settings-chip';
import { SettingsGroup } from './settings-group';
import { SettingsPanelHead } from './settings-panel-head';

const SELECT_CLASS =
  'w-full rounded-md border border-border bg-muted px-2 py-1.5 text-sm text-foreground focus:border-primary focus:outline-none';

const STANDARD_FIELD_LABELS: Record<LeadStandardField, string> = {
  name: 'Name',
  phone: 'Phone',
  email: 'Email',
  company: 'Company',
};

type DialogState =
  | { mode: 'closed' }
  | { mode: 'create' }
  | { mode: 'edit'; source: LeadSource };

type BotDialogState = { mode: 'closed' } | { mode: 'create' } | { mode: 'edit'; source: LeadSource };

interface Resources {
  pipelines: Pipeline[];
  stages: PipelineStage[];
  tags: Tag[];
  members: AccountMember[];
  customFields: CustomField[];
}

const EMPTY_RESOURCES: Resources = {
  pipelines: [],
  stages: [],
  tags: [],
  members: [],
  customFields: [],
};

/**
 * Configurações → Integrações: the account's lead sources (webhook
 * endpoints that turn a form post into contact + deal + tags). Admin+
 * only — the token is the source's credential. Module `lead_capture`.
 */
export function LeadSourcesSettings() {
  const supabase = useMemo(() => createClient(), []);
  const { t, language } = useLanguage();
  const { accountId, canManageMembers, profileLoading } = useAuth();
  const entitlements = useEntitlements();
  const moduleOn = entitlements.modules.lead_capture;

  const [sources, setSources] = useState<LeadSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogState>({ mode: 'closed' });
  const [botDialog, setBotDialog] = useState<BotDialogState>({ mode: 'closed' });
  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [toDelete, setToDelete] = useState<LeadSource | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [resources, setResources] = useState<Resources>(EMPTY_RESOURCES);

  const reload = useCallback(() => {
    if (!accountId) return Promise.resolve();
    return listLeadSources(supabase, accountId)
      .then((rows) => {
        setSources(rows);
      })
      .catch((err) => {
        console.error(err);
        toast.error(t('Failed to load lead sources'));
      })
      .finally(() => {
        setLoading(false);
      });
  }, [accountId, supabase, t]);

  useEffect(() => {
    if (!accountId || !canManageMembers) return;
    void reload();
  }, [accountId, canManageMembers, reload]);

  // Pickers for the dialog: pipelines/stages/tags/custom fields via RLS,
  // members via the API (email-visibility rules live there).
  useEffect(() => {
    if (!accountId || !canManageMembers) return;
    let cancelled = false;
    void (async () => {
      const [pipelinesRes, stagesRes, tagsRes, fieldsRes] = await Promise.all([
        supabase.from('pipelines').select('*').eq('account_id', accountId).order('name'),
        supabase.from('pipeline_stages').select('*').order('position'),
        supabase.from('tags').select('*').eq('account_id', accountId).order('name'),
        supabase.from('custom_fields').select('*').eq('account_id', accountId).order('field_name'),
      ]);
      let members: AccountMember[] = [];
      try {
        const res = await fetch('/api/account/members', { cache: 'no-store' });
        if (res.ok) members = ((await res.json()) as { members?: AccountMember[] }).members ?? [];
      } catch {
        // No members endpoint — assignee picker stays empty.
      }
      if (cancelled) return;
      setResources({
        pipelines: (pipelinesRes.data as Pipeline[] | null) ?? [],
        stages: (stagesRes.data as PipelineStage[] | null) ?? [],
        tags: (tagsRes.data as Tag[] | null) ?? [],
        members,
        customFields: (fieldsRes.data as CustomField[] | null) ?? [],
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [accountId, canManageMembers, supabase]);

  // Site bots (migration 108) live in their own group; the webhook list
  // below is exactly what it was.
  const webhookSources = sources.filter((s) => s.kind !== 'site_bot');
  const botSources = sources.filter((s) => s.kind === 'site_bot');
  const selected = webhookSources.find((s) => s.id === selectedId) ?? null;

  function replaceSource(saved: LeadSource) {
    setSources((prev) => {
      const idx = prev.findIndex((s) => s.id === saved.id);
      if (idx === -1) return [...prev, saved];
      const next = prev.slice();
      next[idx] = saved;
      return next;
    });
  }

  async function toggleActive(source: LeadSource, isActive: boolean) {
    try {
      const saved = await updateLeadSource(supabase, source.id, { is_active: isActive });
      replaceSource(saved);
      toast.success(isActive ? t('Source activated') : t('Source paused'));
    } catch (err) {
      console.error(err);
      toast.error(t('Failed to save lead source'));
    }
  }

  async function handleDelete() {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await deleteLeadSource(supabase, toDelete.id);
      setSources((prev) => prev.filter((s) => s.id !== toDelete.id));
      if (selectedId === toDelete.id) setSelectedId(null);
      if (selectedBotId === toDelete.id) setSelectedBotId(null);
      setToDelete(null);
      toast.success(t('Lead source deleted'));
    } catch (err) {
      console.error(err);
      toast.error(t('Failed to delete lead source'));
    } finally {
      setDeleting(false);
    }
  }

  // ---- gates ---------------------------------------------------------
  if (profileLoading || !entitlements.ready) {
    return (
      <section className="max-w-3xl">
        <SettingsPanelHead title={t('Integrations')} />
        <div className="space-y-2">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-12 animate-pulse rounded-lg bg-muted/60" />
          ))}
        </div>
      </section>
    );
  }

  if (!canManageMembers) {
    return (
      <section className="max-w-3xl">
        <SettingsPanelHead title={t('Integrations')} />
        <div role="note">
          <p className="text-sm font-medium text-foreground">{t('Admins only')}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('Only account admins can manage lead sources — the webhook URL is a credential.')}
          </p>
        </div>
      </section>
    );
  }

  if (!moduleOn) {
    return (
      <section className="max-w-3xl">
        <SettingsPanelHead
          title={t('Integrations')}
          description={t('Receive leads from landing pages, forms, Zapier and n8n straight into the CRM.')}
        />
        <div role="note">
          <p className="text-sm font-medium text-foreground">{t('Module not included in your plan')}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('Lead capture by webhook is not part of your current plan. Get in touch with the SempreCRM team to add it.')}
          </p>
        </div>
      </section>
    );
  }

  return (
    <section className="max-w-3xl">
      <SettingsPanelHead
        title={t('Integrations')}
        description={t(
          'Each lead source gets its own webhook URL. Post a form to it and the lead becomes a contact (deduplicated by phone), lands in the pipeline you choose, gets tagged and fires your automations.',
        )}
        action={
          <Button onClick={() => setDialog({ mode: 'create' })}>
            <Plus className="size-4" />
            {t('New lead source')}
          </Button>
        }
      />

      <div className="space-y-8">
      <SettingsGroup
        title={t('Lead sources')}
        description={t('Pick a source to see its URL, examples and the latest submissions.')}
      >
        <div>
          {loading ? (
            <div className="space-y-2">
              {[1, 2].map((i) => (
                <div key={i} className="h-12 animate-pulse rounded-lg bg-muted/60" />
              ))}
            </div>
          ) : webhookSources.length === 0 ? (
            <div className="py-6 text-center">
              <Webhook className="mx-auto size-5 text-muted-foreground" />
              <p className="mt-2 text-sm font-medium text-foreground">{t('No lead sources yet')}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('Create one per landing page or form — each gets its own URL and counters.')}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setDialog({ mode: 'create' })}
                className="mt-3"
              >
                <Plus className="size-3.5" />
                {t('New lead source')}
              </Button>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-normal">{t('Name')}</th>
                    <th className="px-3 py-2 font-normal">{t('Active')}</th>
                    <th className="px-3 py-2 text-right font-normal">{t('Received')}</th>
                    <th className="hidden px-3 py-2 font-normal md:table-cell">{t('Last received')}</th>
                    <th className="w-24 px-3 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-border border-t border-border">
                  {webhookSources.map((source) => {
                    const isSelected = source.id === selectedId;
                    return (
                      <tr
                        key={source.id}
                        className={cn(
                          'cursor-pointer align-middle transition-colors duration-150 hover:bg-muted/50 motion-reduce:transition-none',
                          isSelected && 'bg-primary/10 shadow-[inset_3px_0_0_var(--primary)] hover:bg-primary/10',
                        )}
                        onClick={() => setSelectedId(isSelected ? null : source.id)}
                        aria-selected={isSelected}
                      >
                        <td className="px-3 py-2.5 font-medium text-foreground">
                          <span className="flex items-center gap-1.5">
                            {isSelected ? (
                              <ChevronDown className="size-3.5 text-muted-foreground" />
                            ) : (
                              <ChevronRight className="size-3.5 text-muted-foreground" />
                            )}
                            {source.name}
                          </span>
                        </td>
                        <td className="px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                          <Switch
                            checked={source.is_active}
                            onCheckedChange={(checked) => void toggleActive(source, checked)}
                            aria-label={source.is_active ? t('Active') : t('Paused source')}
                          />
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-foreground">
                          {source.received_count}
                        </td>
                        <td className="hidden px-3 py-2.5 text-muted-foreground md:table-cell">
                          {formatRelative(source.last_received_at, language)}
                        </td>
                        <td className="px-3 py-1.5" onClick={(e) => e.stopPropagation()}>
                          <div className="flex justify-end gap-1">
                            <button
                              type="button"
                              onClick={() => setDialog({ mode: 'edit', source })}
                              aria-label={t('Edit')}
                              title={t('Edit')}
                              className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none hover:bg-muted hover:text-foreground"
                            >
                              <Pencil className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setToDelete(source)}
                              aria-label={t('Delete')}
                              title={t('Delete')}
                              className="flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none hover:bg-destructive/10 hover:text-destructive"
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </SettingsGroup>

      <SiteBotsGroup
        bots={botSources}
        loading={loading}
        selectedId={selectedBotId}
        onSelect={setSelectedBotId}
        onCreate={() => setBotDialog({ mode: 'create' })}
        onEdit={(bot) => setBotDialog({ mode: 'edit', source: bot })}
        onDelete={setToDelete}
        onToggle={(bot, active) => void toggleActive(bot, active)}
      />

      {selected && (
        <SourceDetail
          key={selected.id}
          source={selected}
          resources={resources}
          onSourceChange={replaceSource}
          onRefresh={reload}
        />
      )}
      </div>

      {dialog.mode !== 'closed' && accountId && (
        <LeadSourceDialog
          source={dialog.mode === 'edit' ? dialog.source : null}
          resources={resources}
          onClose={() => setDialog({ mode: 'closed' })}
          onSave={async (input) => {
            if (dialog.mode === 'edit') {
              const saved = await updateLeadSource(supabase, dialog.source.id, input);
              replaceSource(saved);
              toast.success(t('Lead source saved'));
            } else {
              const res = await fetch('/api/lead-sources', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(input),
              });
              if (!res.ok) {
                const json = (await res.json().catch(() => ({}))) as { error?: string };
                throw new Error(json.error || `HTTP ${res.status}`);
              }
              const { source } = (await res.json()) as { source: LeadSource };
              replaceSource({ ...source, field_map: normalizeFieldMap(source.field_map) });
              setSelectedId(source.id);
              toast.success(t('Lead source created'));
            }
          }}
        />
      )}

      {botDialog.mode !== 'closed' && accountId && (
        <SiteBotEditor
          source={botDialog.mode === 'edit' ? botDialog.source : null}
          resources={resources}
          onClose={() => setBotDialog({ mode: 'closed' })}
          onSaved={(saved) => {
            replaceSource(saved);
            setSelectedBotId(saved.id);
          }}
        />
      )}

      <Dialog
        open={toDelete !== null}
        onOpenChange={(open) => {
          if (!open) setToDelete(null);
        }}
      >
        <DialogContent className="border-border bg-popover sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-popover-foreground">{t('Delete lead source?')}</DialogTitle>
            <DialogDescription className="text-muted-foreground">
              {toDelete?.name}. {t('Its URL stops working immediately and the submission log is removed. Contacts and deals stay.')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="border-border bg-popover">
            <Button
              variant="outline"
              onClick={() => setToDelete(null)}
              disabled={deleting}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('Cancel')}
            </Button>
            <Button
              onClick={() => void handleDelete()}
              disabled={deleting}
              className="bg-red-600 text-white hover:bg-red-700"
            >
              {deleting ? <Loader2 className="size-4 animate-spin" /> : null}
              {t('Delete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

// ------------------------------------------------------------
// Source detail: URL, examples, token rotation, latest events
// ------------------------------------------------------------

function useCopy() {
  const { t } = useLanguage();
  const [copied, setCopied] = useState<string | null>(null);
  const copy = useCallback(
    async (key: string, text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        setCopied(key);
        setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500);
      } catch {
        toast.error(t('Could not copy'));
      }
    },
    [t],
  );
  return { copied, copy };
}

// Nothing to subscribe to: the value only differs between server and client.
const noopSubscribe = () => () => {};

function SourceDetail({
  source,
  resources,
  onSourceChange,
  onRefresh,
}: {
  source: LeadSource;
  resources: Resources;
  onSourceChange: (s: LeadSource) => void;
  /** Re-reads the source list so the counters catch up with the log. */
  onRefresh: () => Promise<void>;
}) {
  const supabase = useMemo(() => createClient(), []);
  const { t } = useLanguage();
  const { copied, copy } = useCopy();
  const [events, setEvents] = useState<LeadSourceEvent[]>([]);
  const [eventsLoading, setEventsLoading] = useState(true);
  const [openEvent, setOpenEvent] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  // `window.location.origin` is only known on the client.
  const siteUrl = useSyncExternalStore(
    noopSubscribe,
    () => resolveSiteUrl(),
    () => resolveSiteUrl(process.env.NEXT_PUBLIC_SITE_URL, undefined),
  );

  const url = leadWebhookUrl(source.token, siteUrl);
  const curl = curlExample(url, source.field_map);
  const html = htmlFormExample(url, source.field_map);

  const loadEvents = useCallback(
    () =>
      Promise.all([listLeadSourceEvents(supabase, source.id), onRefresh()])
        .then(([rows]) => {
          setEvents(rows);
        })
        .catch((err) => {
          console.error(err);
          toast.error(t('Failed to load submissions'));
        })
        .finally(() => {
          setEventsLoading(false);
        }),
    [source.id, supabase, t, onRefresh],
  );

  // Another source starts in the loading state; the effect below fetches its submissions.
  const [eventsSourceId, setEventsSourceId] = useState(source.id);
  if (eventsSourceId !== source.id) {
    setEventsSourceId(source.id);
    setEventsLoading(true);
  }
  useEffect(() => {
    void loadEvents();
  }, [loadEvents]);

  async function rotateToken() {
    setRotating(true);
    try {
      const res = await fetch(`/api/lead-sources/${source.id}/token`, { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { source: saved } = (await res.json()) as { source: LeadSource };
      onSourceChange({ ...saved, field_map: normalizeFieldMap(saved.field_map) });
      setConfirmRotate(false);
      toast.success(t('New token generated — update your forms with the new URL.'));
    } catch (err) {
      console.error(err);
      toast.error(t('Failed to generate a new token'));
    } finally {
      setRotating(false);
    }
  }

  const pipeline = resources.pipelines.find((p) => p.id === source.pipeline_id);
  const stage = resources.stages.find((s) => s.id === source.stage_id);
  const assignee = resources.members.find((m) => m.user_id === source.assignee_user_id);
  const tags = source.tag_ids
    .map((id) => resources.tags.find((tg) => tg.id === id))
    .filter((tg): tg is Tag => Boolean(tg));

  return (
    <>
      <SettingsGroup
        title={source.name}
        description={
          <>
            {pipeline && stage
              ? `${t('Deals go to')} ${pipeline.name} → ${stage.name}`
              : t('No deal is created — the lead becomes a contact only.')}
            {assignee ? ` · ${t('Assignee')}: ${assignee.full_name}` : ''}
            {tags.length > 0 ? ` · ${t('Tags')}: ${tags.map((tg) => tg.name).join(', ')}` : ''}
          </>
        }
      >
        <div className="space-y-4">
          <div>
            <Label className="text-muted-foreground">{t('Webhook URL')}</Label>
            <div className="mt-1 flex gap-2">
              <Input readOnly value={url} className="border-border bg-muted font-mono text-xs text-foreground" />
              <Button
                variant="outline"
                size="sm"
                onClick={() => void copy('url', url)}
                className="shrink-0"
              >
                {copied === 'url' ? <Check className="size-4 text-emerald-500" /> : <Copy className="size-4" />}
                {t('Copy')}
              </Button>
            </div>
            <p className="mt-1 text-[11px] text-muted-foreground">
              {t('Accepts POST with JSON, form-urlencoded or multipart. Opening it in a browser shows { ok: true }.')}
            </p>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <CodeBlock
              label={t('curl example')}
              code={curl}
              copied={copied === 'curl'}
              onCopy={() => void copy('curl', curl)}
            />
            <CodeBlock
              label={t('HTML form example')}
              code={html}
              copied={copied === 'html'}
              onCopy={() => void copy('html', html)}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
            <div className="flex items-start gap-2 text-xs text-muted-foreground">
              <KeyRound className="mt-0.5 size-4 shrink-0" />
              <span>{t('Generating a new token changes the URL. Every form still posting to the old one will get 404.')}</span>
            </div>
            {confirmRotate ? (
              <div className="flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={rotating}
                  onClick={() => setConfirmRotate(false)}
                >
                  {t('Cancel')}
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={rotating}
                  onClick={() => void rotateToken()}
                >
                  {rotating ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
                  {t('Yes, generate new token')}
                </Button>
              </div>
            ) : (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setConfirmRotate(true)}
                className="text-muted-foreground"
              >
                <RefreshCw className="size-4" />
                {t('Generate new token')}
              </Button>
            )}
          </div>
        </div>
      </SettingsGroup>

      <SettingsGroup
        title={t('Latest submissions')}
        description={t('The last 50 payloads received, newest first. Click a row to see the payload.')}
        action={
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setEventsLoading(true);
                void loadEvents();
              }}
              disabled={eventsLoading}
              aria-label={t('Refresh')}
              className="text-muted-foreground"
            >
              <RefreshCw className={cn('size-4', eventsLoading && 'animate-spin')} />
            </Button>
        }
      >
        <div>
          {eventsLoading && events.length === 0 ? (
            <div className="space-y-2">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-10 animate-pulse rounded-lg bg-muted/60" />
              ))}
            </div>
          ) : events.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">
              {t('Nothing received yet. Try the curl example above.')}
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-normal">{t('Status')}</th>
                    <th className="px-3 py-2 font-normal">{t('Contact')}</th>
                    <th className="px-3 py-2 font-normal">{t('When')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border border-t border-border">
                  {events.map((ev) => {
                    const open = openEvent === ev.id;
                    return (
                      <EventRow
                        key={ev.id}
                        event={ev}
                        open={open}
                        onToggle={() => setOpenEvent(open ? null : ev.id)}
                      />
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </SettingsGroup>
    </>
  );
}

function CodeBlock({
  label,
  code,
  copied,
  onCopy,
}: {
  label: string;
  code: string;
  copied: boolean;
  onCopy: () => void;
}) {
  const { t } = useLanguage();
  return (
    <div className="min-w-0">
      <div className="mb-1 flex items-center justify-between">
        <Label className="text-muted-foreground">{label}</Label>
        <button
          type="button"
          onClick={onCopy}
          className="flex items-center gap-1 rounded-sm text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none"
        >
          {copied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
          {t('Copy')}
        </button>
      </div>
      <pre className="overflow-x-auto rounded-lg bg-muted p-3 font-mono text-[11px] leading-relaxed text-foreground">
        {code}
      </pre>
    </div>
  );
}

const STATUS_STYLE: Record<LeadSourceEvent['status'], { label: string; variant: 'ok' | 'warn' | 'bad' }> = {
  ok: { label: 'Contact created', variant: 'ok' },
  duplicate: { label: 'Existing contact', variant: 'warn' },
  error: { label: 'Error', variant: 'bad' },
};

const ERROR_LABELS: Record<string, string> = {
  phone_missing: 'Phone missing from payload',
  phone_invalid: 'Invalid phone number',
  account_owner_not_found: 'Account owner not found',
};

function EventRow({
  event,
  open,
  onToggle,
}: {
  event: LeadSourceEvent;
  open: boolean;
  onToggle: () => void;
}) {
  const { t, language } = useLanguage();
  const style = STATUS_STYLE[event.status] ?? STATUS_STYLE.error;
  const errorText = event.error
    ? t(ERROR_LABELS[event.error] ?? event.error)
    : null;
  return (
    <>
      <tr
        className="cursor-pointer align-middle transition-colors duration-150 hover:bg-muted/50 motion-reduce:transition-none"
        onClick={onToggle}
        aria-expanded={open}
      >
        <td className="px-3 py-2.5">
          <span className="flex items-center gap-1.5">
            {open ? (
              <ChevronDown className="size-3.5 text-muted-foreground" />
            ) : (
              <ChevronRight className="size-3.5 text-muted-foreground" />
            )}
            <SettingsChip variant={style.variant}>{t(style.label)}</SettingsChip>
            {errorText ? (
              <span className="flex items-center gap-1 text-xs text-muted-foreground">
                <AlertTriangle className="size-3" />
                {errorText}
              </span>
            ) : null}
          </span>
        </td>
        <td className="px-3 py-2.5 text-foreground">
          {event.contact ? (
            <span>
              {event.contact.name || event.contact.phone}
              <span className="ml-1 text-xs text-muted-foreground">{event.contact.phone}</span>
            </span>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </td>
        <td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground" title={new Date(event.created_at).toLocaleString(language)}>
          {formatRelative(event.created_at, language)}
        </td>
      </tr>
      {open ? (
        <tr className="bg-muted/30">
          <td colSpan={3} className="px-3 py-2">
            <pre className="overflow-x-auto font-mono text-[11px] leading-relaxed text-foreground">
              {JSON.stringify(event.payload, null, 2)}
            </pre>
            {event.deal_id ? (
              <p className="mt-1 text-[11px] text-muted-foreground">
                {t('Deal created')}: <code className="font-mono">{event.deal_id}</code>
              </p>
            ) : null}
          </td>
        </tr>
      ) : null}
    </>
  );
}

// ------------------------------------------------------------
// Create / edit dialog
// ------------------------------------------------------------

interface CustomRow {
  fieldId: string;
  key: string;
}

function LeadSourceDialog({
  source,
  resources,
  onClose,
  onSave,
}: {
  source: LeadSource | null;
  resources: Resources;
  onClose: () => void;
  onSave: (input: LeadSourcePatch & { name: string }) => Promise<void>;
}) {
  const { t } = useLanguage();
  const [name, setName] = useState(source?.name ?? '');
  const [pipelineId, setPipelineId] = useState(source?.pipeline_id ?? '');
  const [stageId, setStageId] = useState(source?.stage_id ?? '');
  const [tagIds, setTagIds] = useState<string[]>(source?.tag_ids ?? []);
  const [assignee, setAssignee] = useState(source?.assignee_user_id ?? '');
  const [standardMap, setStandardMap] = useState<Record<LeadStandardField, string>>({
    name: source?.field_map.name ?? '',
    phone: source?.field_map.phone ?? '',
    email: source?.field_map.email ?? '',
    company: source?.field_map.company ?? '',
  });
  const [customRows, setCustomRows] = useState<CustomRow[]>(
    Object.entries(source?.field_map.custom ?? {}).map(([fieldId, key]) => ({ fieldId, key })),
  );
  const [saving, setSaving] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  const stages = resources.stages.filter((s) => s.pipeline_id === pipelineId);
  const nameError = name.trim() ? null : t('Name is required');
  const stageError = pipelineId && !stageId ? t('Pick the stage new deals start in') : null;
  const valid = !nameError && !stageError;

  function buildFieldMap(): LeadSourceFieldMap {
    const custom: Record<string, string> = {};
    for (const row of customRows) {
      if (row.fieldId && row.key.trim()) custom[row.fieldId] = row.key.trim();
    }
    return normalizeFieldMap({ ...standardMap, custom });
  }

  async function submit() {
    setSubmitted(true);
    if (!valid || saving) return;
    setSaving(true);
    try {
      await onSave({
        name: name.trim(),
        pipeline_id: pipelineId || null,
        stage_id: pipelineId ? stageId || null : null,
        tag_ids: tagIds,
        assignee_user_id: assignee || null,
        field_map: buildFieldMap(),
      });
      onClose();
    } catch (err) {
      console.error(err);
      toast.error(t('Failed to save lead source'));
    } finally {
      setSaving(false);
    }
  }

  const usedCustomIds = new Set(customRows.map((r) => r.fieldId));

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto border-border bg-popover sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {source ? t('Edit lead source') : t('New lead source')}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {t('Where leads from this source land and which payload keys feed each CRM field.')}
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-5"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor="lead-source-name" className="text-muted-foreground">
              {t('Name')}
            </Label>
            <Input
              id="lead-source-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('e.g. Landing page — winter campaign')}
              autoFocus
              className="border-border bg-muted text-foreground"
            />
            {submitted && nameError ? <p className="text-xs text-red-500">{nameError}</p> : null}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t('Pipeline')}</Label>
              <select
                value={pipelineId}
                onChange={(e) => {
                  setPipelineId(e.target.value);
                  setStageId('');
                }}
                className={SELECT_CLASS}
              >
                <option value="">{t("Don't create a deal")}</option>
                {resources.pipelines.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t('Stage')}</Label>
              <select
                value={stageId}
                onChange={(e) => setStageId(e.target.value)}
                disabled={!pipelineId}
                className={SELECT_CLASS}
              >
                <option value="">{pipelineId ? t('Pick a stage') : '—'}</option>
                {stages.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              {submitted && stageError ? <p className="text-xs text-red-500">{stageError}</p> : null}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t('Assignee')}</Label>
              <select value={assignee} onChange={(e) => setAssignee(e.target.value)} className={SELECT_CLASS}>
                <option value="">{t('No assignee')}</option>
                {resources.members.map((m) => (
                  <option key={m.user_id} value={m.user_id}>
                    {m.full_name || m.email || m.user_id}
                  </option>
                ))}
              </select>
            </div>
            <div className="grid gap-2">
              <Label className="text-muted-foreground">{t('Tags')}</Label>
              {resources.tags.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('No tags yet')}</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {resources.tags.map((tag) => {
                    const on = tagIds.includes(tag.id);
                    return (
                      <button
                        key={tag.id}
                        type="button"
                        onClick={() =>
                          setTagIds((prev) => (on ? prev.filter((id) => id !== tag.id) : [...prev, tag.id]))
                        }
                        aria-pressed={on}
                        className={cn(
                          'flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors',
                          on
                            ? 'border-primary bg-primary-soft text-primary'
                            : 'border-border text-muted-foreground hover:bg-muted',
                        )}
                      >
                        <span className="size-2 rounded-full" style={{ backgroundColor: tag.color }} aria-hidden />
                        {tag.name}
                        {on ? <Check className="size-3" /> : null}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="space-y-2">
            <div>
              <Label className="text-muted-foreground">{t('Field mapping')}</Label>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t('CRM field ← payload key. Leave blank to use the default key (name, phone, email, company — Portuguese aliases work too). Dotted paths like lead.phone work.')}
              </p>
            </div>
            <div className="overflow-hidden rounded-lg border border-border">
              <table className="w-full text-sm">
                <tbody>
                  {LEAD_STANDARD_FIELDS.map((field) => (
                    <tr key={field} className="border-t border-border first:border-t-0">
                      <td className="w-40 px-3 py-1.5 text-foreground">{t(STANDARD_FIELD_LABELS[field])}</td>
                      <td className="w-6 text-center text-muted-foreground">←</td>
                      <td className="px-2 py-1.5">
                        <Input
                          value={standardMap[field]}
                          onChange={(e) => setStandardMap((m) => ({ ...m, [field]: e.target.value }))}
                          placeholder={DEFAULT_FIELD_MAP[field]}
                          aria-label={`${t(STANDARD_FIELD_LABELS[field])} ← ${t('payload key')}`}
                          className="h-8 border-border bg-muted font-mono text-xs text-foreground"
                        />
                      </td>
                      <td className="w-9" />
                    </tr>
                  ))}
                  {customRows.map((row, i) => (
                    <tr key={i} className="border-t border-border">
                      <td className="w-40 px-2 py-1.5">
                        <select
                          value={row.fieldId}
                          onChange={(e) =>
                            setCustomRows((rows) => rows.map((r, j) => (j === i ? { ...r, fieldId: e.target.value } : r)))
                          }
                          className={cn(SELECT_CLASS, 'h-8 py-1 text-xs')}
                          aria-label={t('Custom field')}
                        >
                          <option value="">{t('Custom field…')}</option>
                          {resources.customFields.map((cf) => (
                            <option
                              key={cf.id}
                              value={cf.id}
                              disabled={cf.id !== row.fieldId && usedCustomIds.has(cf.id)}
                            >
                              {cf.field_name}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="w-6 text-center text-muted-foreground">←</td>
                      <td className="px-2 py-1.5">
                        <Input
                          value={row.key}
                          onChange={(e) =>
                            setCustomRows((rows) => rows.map((r, j) => (j === i ? { ...r, key: e.target.value } : r)))
                          }
                          placeholder={t('payload key')}
                          aria-label={t('payload key')}
                          className="h-8 border-border bg-muted font-mono text-xs text-foreground"
                        />
                      </td>
                      <td className="w-9 pr-2">
                        <button
                          type="button"
                          onClick={() => setCustomRows((rows) => rows.filter((_, j) => j !== i))}
                          aria-label={t('Remove')}
                          className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-red-500/10 hover:text-red-500"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {resources.customFields.length > 0 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setCustomRows((rows) => [...rows, { fieldId: '', key: '' }])}
                disabled={customRows.length >= resources.customFields.length}
                className="border-border bg-transparent text-muted-foreground hover:bg-muted"
              >
                <Plus className="size-3.5" />
                {t('Map a custom field')}
              </Button>
            ) : (
              <p className="text-xs text-muted-foreground">
                {t('Create custom fields in Settings → Fields and tags to map extra payload keys.')}
              </p>
            )}
          </div>

          <DialogFooter className="border-border bg-popover">
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={saving}
              className="border-border text-muted-foreground hover:bg-muted"
            >
              {t('Cancel')}
            </Button>
            <Button type="submit" disabled={saving} className="bg-primary text-primary-foreground hover:bg-primary/90">
              {saving ? <Loader2 className="size-4 animate-spin" /> : null}
              {source ? t('Save') : t('Create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
