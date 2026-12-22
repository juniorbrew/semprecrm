'use client';

import { useMemo, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import { useAuth } from '@/hooks/use-auth';
import { useTheme } from '@/hooks/use-theme';
import { Settings } from 'lucide-react';
import { useLanguage } from '@/hooks/use-language';
import { PageHero } from '@/components/layout/page-hero';
import { NAV_COPY } from '@/components/layout/nav-config';
import { SettingsRail } from '@/components/settings/settings-rail';
import { SettingsOverview } from '@/components/settings/settings-overview';
import { ProfileForm } from '@/components/settings/profile-form';
import { SecurityPanel } from '@/components/settings/security-panel';
import { AppearancePanel } from '@/components/settings/appearance-panel';
import { WhatsAppConfig } from '@/components/settings/whatsapp-config';
import { MetaMessagingPanel } from '@/components/settings/meta-messaging-panel';
import { TemplateManager } from '@/components/settings/template-manager';
import { FieldsAndTagsPanel } from '@/components/settings/fields-and-tags-panel';
import { DealsSettings } from '@/components/settings/deals-settings';
import { ProductsSettings } from '@/components/settings/products-settings';
import { TaskStatusesSettings } from '@/components/settings/task-statuses-settings';
import { QuickRepliesSettings } from '@/components/settings/quick-replies-settings';
import { LeadSourcesSettings } from '@/components/settings/lead-sources-settings';
import { MetaCapiCard } from '@/components/settings/meta-capi-card';
import { ApiWebhooksSettings } from '@/components/settings/api-webhooks-settings';
import { InboxSettings } from '@/components/settings/inbox-settings';
import { SupportSettings } from '@/components/settings/support-settings';
import { AuditLogSettings } from '@/components/settings/audit-log-settings';
import { NotificationsSettings } from '@/components/settings/notifications-settings';
import { CalendarSettings } from '@/components/settings/calendar-settings';
import { AgendaServicesSettings } from '@/components/settings/agenda-services-settings';
import { BookingPageSettings } from '@/components/settings/booking-page-settings';
import { BrandingSettings } from '@/components/settings/branding-settings';
import { CompanySettings } from '@/components/settings/company-settings';
import { AiSettings } from '@/components/settings/ai-settings';
import { MembersTab } from '@/components/settings/members-tab';
import { PlanPanel } from '@/components/settings/plan-panel';
import {
  resolveSection,
  type SettingsSection,
} from '@/components/settings/settings-sections';
import { confirmDiscardChanges } from '@/lib/unsaved-changes';
import '@/lib/i18n-chunks/d-settings';

export default function SettingsPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { defaultCurrency } = useAuth();
  const { mode } = useTheme();
  const { t, language } = useLanguage();

  // The URL (`?tab=`) is the single source of truth for the active
  // section — deep-linkable, and it keeps the existing links in the
  // app sidebar/header working. Legacy tab values (tags, custom-fields)
  // resolve onto their new home; unknown/empty → the Overview landing.
  const section = resolveSection(searchParams.get('tab'));

  const go = (next: SettingsSection) => {
    // Switching section unmounts the open form: ask before dropping its edits.
    if (next !== section && !confirmDiscardChanges()) return;
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', next);
    router.replace(`/settings?${params.toString()}`, { scroll: false });
  };

  // Cheap, fetch-free rail hints. The Overview landing carries the
  // full live status/counts; the rail just surfaces the two that are
  // already in context.
  const hints: Partial<Record<SettingsSection, ReactNode>> = useMemo(
    () => ({
      appearance: mode.charAt(0).toUpperCase() + mode.slice(1),
      deals: defaultCurrency,
    }),
    [mode, defaultCurrency]
  );

  const panel: Record<SettingsSection, ReactNode> = {
    overview: <SettingsOverview onSelect={go} />,
    profile: <ProfileForm />,
    security: <SecurityPanel />,
    appearance: <AppearancePanel />,
    notifications: <NotificationsSettings />,
    calendar: <CalendarSettings />,
    scheduling: <AgendaServicesSettings />,
    booking_page: <BookingPageSettings />,
    whatsapp: (
      <>
        <WhatsAppConfig />
        <MetaMessagingPanel />
      </>
    ),
    templates: <TemplateManager />,
    fields: <FieldsAndTagsPanel />,
    deals: <DealsSettings />,
    products: <ProductsSettings />,
    tasks: <TaskStatusesSettings />,
    quick_replies: <QuickRepliesSettings />,
    inbox: <InboxSettings />,
    support: <SupportSettings />,
    integrations: (
      <>
        <LeadSourcesSettings />
        <MetaCapiCard />
      </>
    ),
    api: <ApiWebhooksSettings />,
    audit: <AuditLogSettings />,
    branding: <BrandingSettings />,
    company: <CompanySettings />,
    ai: <AiSettings />,
    members: <MembersTab />,
    plan: <PlanPanel />,
  };

  return (
    <div>
      <PageHero
        icon={Settings}
        section={(NAV_COPY[language] ?? NAV_COPY['pt-BR']).sections.work}
        title={t('Settings')}
        description={t(
          'Everything in one place — your account and your workspace. Pick a section to manage it.'
        )}
      />

      <div className="mt-6 grid gap-6 lg:grid-cols-[224px_minmax(0,1fr)] lg:items-start lg:gap-10">
        <SettingsRail active={section} onSelect={go} hints={hints} />
        <div
          key={section}
          className="min-w-0 animate-in fade-in-0 duration-200 motion-reduce:animate-none"
        >
          {panel[section]}
        </div>
      </div>
    </div>
  );
}
