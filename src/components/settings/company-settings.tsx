'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { Check, Loader2 } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { useLanguage } from '@/hooks/use-language';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  FieldError,
  PersonTypeToggle,
  RegistrationFields,
  type RegistrationFieldValues,
} from '@/components/account/registration-fields';
import {
  AddressFields,
  ContactFields,
  EMPTY_CONTACT,
  type ContactFormValues,
} from '@/components/account/contact-fields';
import {
  formatTaxId,
  MAX_NAME_LEN,
  validateAccountDocument,
  type PersonType,
  type RegistrationErrors,
} from '@/lib/br/documents';
import { EMPTY_ADDRESS, validateAccountContact, type ContactErrors } from '@/lib/br/lookup';
import { SettingsGroup } from './settings-group';
import { SettingsPanelHead } from './settings-panel-head';
import { useUnsavedChanges } from '@/lib/unsaved-changes';

/** Wire keys from PATCH /api/account → field names used by the shared inputs. */
const WIRE_TO_FIELD: Record<string, keyof RegistrationErrors> = {
  person_type: 'personType',
  tax_id: 'taxId',
  legal_name: 'legalName',
};

function contactFromAccount(account: { phone?: string | null; email?: string | null; address?: Record<string, unknown> | null }): ContactFormValues {
  const raw = (account.address ?? {}) as Partial<Record<keyof typeof EMPTY_ADDRESS, unknown>>;
  const address = { ...EMPTY_ADDRESS };
  for (const key of Object.keys(EMPTY_ADDRESS) as (keyof typeof EMPTY_ADDRESS)[]) {
    if (typeof raw[key] === 'string') address[key] = raw[key] as string;
  }
  return { phone: account.phone ?? '', email: account.email ?? '', address };
}

/**
 * Settings → Empresa: the account's registration — pessoa física
 * (CPF) or pessoa jurídica (CNPJ + razão social) — and the name shown
 * across the app. Admin+. Saves through PATCH /api/account (audited).
 */
export function CompanySettings() {
  const { t } = useLanguage();
  const { account, canManageMembers, profileLoading, refreshAccount } = useAuth();

  const [personType, setPersonType] = useState<PersonType>('pf');
  const [name, setName] = useState('');
  const [values, setValues] = useState<RegistrationFieldValues>({ taxId: '', legalName: '', tradeName: '' });
  const [errors, setErrors] = useState<RegistrationErrors>({});
  const [contact, setContact] = useState<ContactFormValues>(EMPTY_CONTACT);
  const [contactErrors, setContactErrors] = useState<ContactErrors>({});
  const [saving, setSaving] = useState(false);

  // Seed from the account row (and re-seed after a successful save).
  const [seededAccount, setSeededAccount] = useState<typeof account>(null);
  if (seededAccount !== account) {
    setSeededAccount(account);
    if (account) {
      const type: PersonType = account.person_type === 'pj' ? 'pj' : 'pf';
      setPersonType(type);
      setName(account.name);
      setValues({
        taxId: account.tax_id ? formatTaxId(type, account.tax_id) : '',
        legalName: account.legal_name ?? '',
        tradeName: '',
      });
      setErrors({});
      setContact(contactFromAccount(account));
      setContactErrors({});
    }
  }

  const trimmedName = name.trim();
  const nameError =
    trimmedName.length === 0
      ? t('Enter the account name')
      : trimmedName.length > MAX_NAME_LEN
        ? t('Use at most 80 characters')
        : null;

  const savedTaxId = account?.tax_id ? formatTaxId(personType, account.tax_id) : '';
  const contactDirty = !!account && JSON.stringify(contact) !== JSON.stringify(contactFromAccount(account));
  const dirty =
    !!account &&
    (contactDirty ||
      personType !== (account.person_type ?? 'pf') ||
      trimmedName !== account.name ||
      formatTaxId(personType, values.taxId) !== savedTaxId ||
      (personType === 'pj' && values.legalName.trim() !== (account.legal_name ?? '')));
  useUnsavedChanges(dirty);

  async function save() {
    if (!account || nameError) return;
    const doc = validateAccountDocument({ personType, taxId: values.taxId, legalName: values.legalName });
    const con = validateAccountContact(contact);
    if (!doc.ok || !con.ok) {
      setErrors(doc.ok ? {} : doc.errors);
      setContactErrors(con.ok ? {} : con.errors);
      return;
    }
    setErrors({});
    setContactErrors({});
    setSaving(true);
    try {
      const res = await fetch('/api/account', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: trimmedName,
          person_type: doc.value.personType,
          tax_id: doc.value.taxId,
          legal_name: doc.value.legalName ?? '',
          phone: con.value.phone ?? '',
          email: con.value.email ?? '',
          address: con.value.address ?? {},
        }),
      });
      if (!res.ok) {
        const payload = (await res.json().catch(() => null)) as
          | { error?: string; errors?: Record<string, string> }
          | null;
        if (payload?.errors) {
          const mapped: RegistrationErrors = {};
          const mappedContact: ContactErrors = {};
          for (const [wire, code] of Object.entries(payload.errors)) {
            const field = WIRE_TO_FIELD[wire];
            if (field) mapped[field] = code as RegistrationErrors[keyof RegistrationErrors];
            else mappedContact[wire as keyof ContactErrors] = code as ContactErrors[keyof ContactErrors];
          }
          setErrors(mapped);
          setContactErrors(mappedContact);
          return;
        }
        throw new Error(payload?.error ?? `HTTP ${res.status}`);
      }
      await refreshAccount();
      toast.success(t('Company registration saved'));
    } catch (err) {
      console.error('[company] save failed:', err);
      toast.error(t('Could not save the company registration'));
    } finally {
      setSaving(false);
    }
  }

  const title = t('Company');
  const description = t(
    'Who this account belongs to: a person (CPF) or a company (CNPJ). Every member works inside this registration.',
  );

  if (profileLoading || !account) {
    return (
      <section className="max-w-2xl">
        <SettingsPanelHead title={title} />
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
      <section className="max-w-2xl">
        <SettingsPanelHead title={title} description={description} />
        <div role="note">
          <p className="text-sm font-medium text-foreground">{t('Admins only')}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('Only account admins can change the company registration.')}
          </p>
        </div>
      </section>
    );
  }

  const disabled = saving;

  return (
    <section className="max-w-2xl">
      <SettingsPanelHead title={title} description={description} />

      <div className="space-y-8">
        <SettingsGroup title={t('Account type')}>
          <div className="max-w-md">
            <PersonTypeToggle
              value={personType}
              onChange={(next) => {
                setPersonType(next);
                setValues((prev) => ({ ...prev, taxId: '' }));
                setErrors({});
              }}
              disabled={disabled}
            />
          </div>

          <div className="grid max-w-md gap-4 pt-2">
            <RegistrationFields
              personType={personType}
              values={values}
              errors={errors}
              onChange={(patch) => setValues((prev) => ({ ...prev, ...patch }))}
              disabled={disabled}
              showTradeName={false}
              onCompany={(company) =>
                setContact({ phone: company.phone, email: company.email, address: company.address })
              }
            />

            <div className="flex flex-col gap-2">
              <Label htmlFor="account-name" className="text-muted-foreground">
                {personType === 'pj' ? t('Display name (nome fantasia)') : t('Account name')}
              </Label>
              <Input
                id="account-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={MAX_NAME_LEN}
                disabled={disabled}
                aria-invalid={!!nameError && name.length > 0}
              />
              <p className="text-xs text-muted-foreground">
                {t('Shown in the sidebar, invitations and reports for every member.')}
              </p>
              <FieldError message={name.length > 0 ? nameError : null} />
            </div>
          </div>
        </SettingsGroup>

        <SettingsGroup
          title={t('Contact and address')}
          description={t('Type the CEP to fill in the street, neighbourhood, city and state.')}
        >
          <div className="grid gap-4">
            <ContactFields
              values={contact}
              errors={contactErrors}
              onChange={(patch) => setContact((prev) => ({ ...prev, ...patch }))}
              disabled={disabled}
              emailLabel={personType === 'pj' ? 'Company e-mail' : 'Contact e-mail'}
            />
            <AddressFields
              address={contact.address}
              errors={contactErrors}
              onChange={(address) => setContact((prev) => ({ ...prev, address }))}
              disabled={disabled}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button disabled={disabled || !dirty || !!nameError} onClick={save}>
              {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
              {t('Save')}
            </Button>
          </div>
        </SettingsGroup>
      </div>
    </section>
  );
}
