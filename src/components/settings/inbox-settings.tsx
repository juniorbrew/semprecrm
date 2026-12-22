"use client";

import { useMemo, useState, type KeyboardEvent } from "react";
import { toast } from "sonner";
import { Loader2, X } from "lucide-react";

import { useAuth } from "@/hooks/use-auth";
import { useLanguage } from "@/hooks/use-language";
import {
  normalizeOptOutKeyword,
  PREFERENCE_LIMITS,
  UNASSIGNED_PUSH_TO,
} from "@/lib/account-preferences";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { BusinessHours, UnassignedPushTo } from "@/types";
import { SettingsGroup } from "./settings-group";
import { SettingsPanelHead } from "./settings-panel-head";
import {
  AutoAssignCard,
  BusinessHoursEditor,
  OutOfHoursCard,
  SELECT_CLASS,
  businessHoursValid,
} from "./business-hours-editor";
import { useUnsavedChanges } from "@/lib/unsaved-changes";

const UNASSIGNED_PUSH_LABELS: Record<UnassignedPushTo, string> = {
  available: "Every available agent",
  managers: "Only owners and admins",
  none: "Nobody",
};

/**
 * Settings → Atendimento (spec §3 / §5): the account's inbox SLA, the
 * "cooling" threshold and the opt-out stop words. All three live in
 * `accounts.preferences` (jsonb, migration 030); `accounts_update` RLS
 * (017) already limits writes to admin+, so everyone else sees the
 * values read-only.
 */
export function InboxSettings() {
  const { t } = useLanguage();
  const { account, preferences, canEditSettings, profileLoading, refreshAccount } =
    useAuth();

  const [sla, setSla] = useState(String(preferences.inbox_sla_minutes));
  const [cooling, setCooling] = useState(String(preferences.cooling_hours));
  const [keywords, setKeywords] = useState<string[]>(preferences.opt_out_keywords);
  const [keywordDraft, setKeywordDraft] = useState("");
  const [saving, setSaving] = useState(false);
  // Availability (spec round 2 §2)
  const [businessHours, setBusinessHours] = useState<BusinessHours>(preferences.business_hours);
  const [oohEnabled, setOohEnabled] = useState(preferences.out_of_hours_enabled);
  const [oohMessage, setOohMessage] = useState(preferences.out_of_hours_message);
  const [autoAssign, setAutoAssign] = useState(preferences.auto_assign_enabled);
  // Unassigned conversations: who is pushed, and the managers' alert delay.
  const [unassignedPushTo, setUnassignedPushTo] = useState<UnassignedPushTo>(preferences.unassigned_push_to);
  const [unassignedMinutes, setUnassignedMinutes] = useState(String(preferences.unassigned_alert_minutes));
  const [showAgentName, setShowAgentName] = useState(preferences.show_agent_name);

  // Re-seed the form when the account row (re)loads — e.g. after another
  // admin saved, or on first render before the profile resolved.
  const [seededPreferences, setSeededPreferences] = useState(preferences);
  if (seededPreferences !== preferences) {
    setSeededPreferences(preferences);
    setSla(String(preferences.inbox_sla_minutes));
    setCooling(String(preferences.cooling_hours));
    setKeywords(preferences.opt_out_keywords);
    setBusinessHours(preferences.business_hours);
    setOohEnabled(preferences.out_of_hours_enabled);
    setOohMessage(preferences.out_of_hours_message);
    setAutoAssign(preferences.auto_assign_enabled);
    setUnassignedPushTo(preferences.unassigned_push_to);
    setUnassignedMinutes(String(preferences.unassigned_alert_minutes));
    setShowAgentName(preferences.show_agent_name);
  }

  const slaNum = Number(sla);
  const coolingNum = Number(cooling);
  const slaValid =
    Number.isFinite(slaNum) &&
    slaNum >= PREFERENCE_LIMITS.inbox_sla_minutes.min &&
    slaNum <= PREFERENCE_LIMITS.inbox_sla_minutes.max;
  const coolingValid =
    Number.isFinite(coolingNum) &&
    coolingNum >= PREFERENCE_LIMITS.cooling_hours.min &&
    coolingNum <= PREFERENCE_LIMITS.cooling_hours.max;

  const unassignedNum = Number(unassignedMinutes);
  const unassignedValid =
    Number.isInteger(unassignedNum) &&
    unassignedNum >= PREFERENCE_LIMITS.unassigned_alert_minutes.min &&
    unassignedNum <= PREFERENCE_LIMITS.unassigned_alert_minutes.max;

  const hoursValid = businessHoursValid(businessHours);
  const oohValid = !oohEnabled || oohMessage.trim().length > 0;

  const dirty = useMemo(
    () =>
      slaNum !== preferences.inbox_sla_minutes ||
      coolingNum !== preferences.cooling_hours ||
      keywords.join(" ") !== preferences.opt_out_keywords.join(" ") ||
      JSON.stringify(businessHours) !== JSON.stringify(preferences.business_hours) ||
      oohEnabled !== preferences.out_of_hours_enabled ||
      oohMessage !== preferences.out_of_hours_message ||
      autoAssign !== preferences.auto_assign_enabled ||
      unassignedPushTo !== preferences.unassigned_push_to ||
      unassignedNum !== preferences.unassigned_alert_minutes ||
      showAgentName !== preferences.show_agent_name,
    [
      slaNum,
      coolingNum,
      keywords,
      businessHours,
      oohEnabled,
      oohMessage,
      autoAssign,
      unassignedPushTo,
      unassignedNum,
      showAgentName,
      preferences,
    ],
  );
  useUnsavedChanges(dirty);

  const disabled = profileLoading || !canEditSettings;

  function addKeyword(raw: string) {
    const k = normalizeOptOutKeyword(raw);
    if (!k) return;
    if (keywords.includes(k)) {
      setKeywordDraft("");
      return;
    }
    if (keywords.length >= PREFERENCE_LIMITS.opt_out_keywords_max) {
      toast.error(t("Keyword limit reached"));
      return;
    }
    setKeywords((prev) => [...prev, k]);
    setKeywordDraft("");
  }

  function onKeywordKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" || e.key === "," || e.key === "Tab") {
      if (keywordDraft.trim()) {
        e.preventDefault();
        addKeyword(keywordDraft);
      }
    } else if (e.key === "Backspace" && !keywordDraft && keywords.length > 0) {
      setKeywords((prev) => prev.slice(0, -1));
    }
  }

  async function save() {
    if (!account?.id || !slaValid || !coolingValid || !unassignedValid || !hoursValid || !oohValid) return;
    setSaving(true);
    try {
      // Saved through the API so the change is audited
      // (`preferences.updated`); the route merges over the live row so
      // keys owned by other features survive.
      const res = await fetch("/api/account/preferences", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          inbox_sla_minutes: slaNum,
          cooling_hours: coolingNum,
          opt_out_keywords: keywordDraft.trim()
            ? [...keywords, normalizeOptOutKeyword(keywordDraft) ?? ""].filter(Boolean)
            : keywords,
          business_hours: businessHours,
          out_of_hours_enabled: oohEnabled,
          out_of_hours_message: oohMessage,
          auto_assign_enabled: autoAssign,
          unassigned_push_to: unassignedPushTo,
          unassigned_alert_minutes: unassignedNum,
          show_agent_name: showAgentName,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `HTTP ${res.status}`);
      }
      setKeywordDraft("");
      await refreshAccount();
      toast.success(t("Service settings saved"));
    } catch (err) {
      console.error("[inbox-settings] save failed:", err);
      toast.error(t("Failed to save service settings"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="max-w-2xl">
      <SettingsPanelHead
        title={t("Service")}
        description={t(
          "Response-time limits behind the Radar, business hours, automatic distribution and the words a customer can send to stop receiving messages.",
        )}
      />

      <div className="space-y-8">
        <SettingsGroup
          title={t("Response times")}
          description={t(
            "Waiting means the customer has gone unanswered for longer than the SLA; cooling means the customer has not replied to you for the given hours.",
          )}
        >
          <div className="grid gap-5 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="inbox-sla">
                {t("Reply SLA (minutes)")}
              </Label>
              <Input
                id="inbox-sla"
                type="number"
                inputMode="numeric"
                min={PREFERENCE_LIMITS.inbox_sla_minutes.min}
                max={PREFERENCE_LIMITS.inbox_sla_minutes.max}
                value={sla}
                onChange={(e) => setSla(e.target.value)}
                disabled={disabled}
                aria-invalid={!slaValid || undefined}
                className="tabular-nums"
              />
              <p className="text-xs text-muted-foreground">
                {slaValid
                  ? t("Customers waiting longer than this appear under “Waiting”.")
                  : `${t("Enter a value between")} ${PREFERENCE_LIMITS.inbox_sla_minutes.min} ${t("and")} ${PREFERENCE_LIMITS.inbox_sla_minutes.max}.`}
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="inbox-cooling">
                {t("Cooling after (hours)")}
              </Label>
              <Input
                id="inbox-cooling"
                type="number"
                inputMode="numeric"
                min={PREFERENCE_LIMITS.cooling_hours.min}
                max={PREFERENCE_LIMITS.cooling_hours.max}
                value={cooling}
                onChange={(e) => setCooling(e.target.value)}
                disabled={disabled}
                aria-invalid={!coolingValid || undefined}
                className="tabular-nums"
              />
              <p className="text-xs text-muted-foreground">
                {coolingValid
                  ? t("Silence after your last message for this long marks the conversation as cooling.")
                  : `${t("Enter a value between")} ${PREFERENCE_LIMITS.cooling_hours.min} ${t("and")} ${PREFERENCE_LIMITS.cooling_hours.max}.`}
              </p>
            </div>
          </div>
        </SettingsGroup>

        <SettingsGroup
          title={t("Opt-out words")}
          description={t(
            "When a customer sends exactly one of these words (accents and punctuation ignored), the contact is marked as opted out: automations stop messaging them and broadcasts skip them. An admin can reactivate the contact from the inbox panel.",
          )}
        >
          <div className="space-y-2">
            <div
              className={cn(
                "flex min-h-9 flex-wrap items-center gap-1.5 rounded-md border border-input px-2 py-1.5 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50",
                disabled && "opacity-70",
              )}
              onClick={() => document.getElementById("opt-out-keyword-input")?.focus()}
            >
              {keywords.map((k) => (
                <span
                  key={k}
                  className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-foreground"
                >
                  {k}
                  {!disabled && (
                    <button
                      type="button"
                      aria-label={`${t("Remove")} ${k}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setKeywords((prev) => prev.filter((x) => x !== k));
                      }}
                      className="rounded-full text-muted-foreground transition-colors duration-150 hover:text-destructive focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none"
                    >
                      <X className="size-3" />
                    </button>
                  )}
                </span>
              ))}
              <input
                id="opt-out-keyword-input"
                value={keywordDraft}
                onChange={(e) => setKeywordDraft(e.target.value)}
                onKeyDown={onKeywordKeyDown}
                onBlur={() => keywordDraft.trim() && addKeyword(keywordDraft)}
                disabled={disabled}
                placeholder={keywords.length === 0 ? t("Type a word and press Enter") : ""}
                aria-label={t("Add opt-out word")}
                className="min-w-24 flex-1 bg-transparent px-1 text-sm text-foreground outline-none placeholder:text-muted-foreground"
              />
            </div>
            <p className="text-xs text-muted-foreground">
              {keywords.length === 0
                ? t("No words — opt-out by message is off for this account.")
                : t("Press Enter or comma to add a word; Backspace removes the last one.")}
            </p>
          </div>
        </SettingsGroup>

        <BusinessHoursEditor value={businessHours} onChange={setBusinessHours} disabled={disabled} />

        <OutOfHoursCard
          enabled={oohEnabled}
          message={oohMessage}
          onEnabledChange={setOohEnabled}
          onMessageChange={setOohMessage}
          disabled={disabled}
        />

        <AutoAssignCard enabled={autoAssign} onEnabledChange={setAutoAssign} disabled={disabled} />

        <SettingsGroup
          title={t("Show the agent's name to the customer")}
          description={t(
            "Each reply sent from the inbox, scheduled ones included, reaches the customer with the first name of the person answering on the first line, for example “*Ana:*”. The name comes from each person's profile. Templates, audio and automatic messages are sent unchanged.",
          )}
          action={
            <Switch
              checked={showAgentName}
              disabled={disabled}
              onCheckedChange={(v) => setShowAgentName(!!v)}
              aria-label={t("Show the agent's name to the customer")}
            />
          }
        />

        <SettingsGroup
          title={t("Unassigned conversations")}
          description={t(
            "Who gets the new-message notification while nobody has taken the conversation. Each person can still turn notifications off for themselves.",
          )}
        >
          <div className="grid gap-5 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="unassigned-push-to">{t("Notify about new messages")}</Label>
              <select
                id="unassigned-push-to"
                value={unassignedPushTo}
                onChange={(e) => setUnassignedPushTo(e.target.value as UnassignedPushTo)}
                disabled={disabled}
                className={cn(SELECT_CLASS, "w-full")}
              >
                {UNASSIGNED_PUSH_TO.map((v) => (
                  <option key={v} value={v}>
                    {t(UNASSIGNED_PUSH_LABELS[v])}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="unassigned-alert-minutes">{t("Alert managers after (minutes)")}</Label>
              <Input
                id="unassigned-alert-minutes"
                type="number"
                inputMode="numeric"
                min={PREFERENCE_LIMITS.unassigned_alert_minutes.min}
                max={PREFERENCE_LIMITS.unassigned_alert_minutes.max}
                value={unassignedMinutes}
                onChange={(e) => setUnassignedMinutes(e.target.value)}
                disabled={disabled}
                aria-invalid={!unassignedValid || undefined}
                className="tabular-nums"
              />
              <p className="text-xs text-muted-foreground">
                {unassignedValid
                  ? t("Owners and admins who turned on “Conversation with nobody assigned” are notified after this wait.")
                  : `${t("Enter a value between")} ${PREFERENCE_LIMITS.unassigned_alert_minutes.min} ${t("and")} ${PREFERENCE_LIMITS.unassigned_alert_minutes.max}.`}
              </p>
            </div>
          </div>
        </SettingsGroup>

        <div className="flex items-center justify-between gap-3 border-t border-border pt-6">
          <p className="text-xs text-muted-foreground">
            {!canEditSettings && !profileLoading
              ? t("Only admins can change service settings.")
              : null}
          </p>
          <Button
            onClick={save}
            disabled={
              disabled ||
              saving ||
              !slaValid ||
              !coolingValid ||
              !unassignedValid ||
              !hoursValid ||
              !oohValid ||
              (!dirty && !keywordDraft.trim())
            }
          >
            {saving && <Loader2 className="size-4 animate-spin" />}
            {t("Save changes")}
          </Button>
        </div>
      </div>
    </section>
  );
}
