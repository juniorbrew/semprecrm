// ============================================================
// Per-area pt-BR dictionaries, merged into EN_TO_PT (src/lib/i18n.ts).
//
// One file per area so parallel work never collides in one giant
// object literal. Keys are the exact English string rendered by the
// component (or returned by the API); values are pt-BR. Later files win
// on duplicate keys, so keep each key in one place.
// ============================================================

import { DICT_AI } from './ai';
import { DICT_API } from './api';
import { DICT_API_WEBHOOKS } from './api-webhooks';
import { DICT_AUTH } from './auth';
import { DICT_BILLING } from './billing';
import { DICT_BOOKING_COMMISSION } from './booking-commission';
import { DICT_BOOKING_DEPOSITS } from './booking-deposits';
import { DICT_BOOKING_PACKAGES } from './booking-packages';
import { DICT_BOOKING_SUBSCRIPTIONS } from './booking-subscriptions';
import { DICT_BOOKING_PAGE } from './booking-page';
import { DICT_COMPANIES } from './companies';
import { DICT_CONTACTS } from './contacts';
import { DICT_DASHBOARD } from './dashboard';
import { DICT_DEAL_FIELDS } from './deal-fields';
import { DICT_FLOWS } from './flows';
import { DICT_FORECAST } from './forecast';
import { DICT_INBOX } from './inbox';
import { DICT_INDICATORS } from './indicators';
import { DICT_META_CAPI } from './meta-capi';
import { DICT_MISC } from './misc';
import { DICT_ORIGINS } from './origins';
import { DICT_SETTINGS } from './settings';
import { DICT_SITE_BOT } from './site-bot';
import { DICT_PLATFORM } from './platform';
import { DICT_PRODUCTS } from './products';

export const EN_TO_PT_AREAS: Record<string, string> = {
  ...DICT_API_WEBHOOKS,
  ...DICT_AI,
  ...DICT_API,
  ...DICT_AUTH,
  ...DICT_BILLING,
  ...DICT_BOOKING_PAGE,
  ...DICT_BOOKING_DEPOSITS,
  ...DICT_BOOKING_COMMISSION,
  ...DICT_BOOKING_PACKAGES,
  ...DICT_BOOKING_SUBSCRIPTIONS,
  ...DICT_COMPANIES,
  ...DICT_CONTACTS,
  ...DICT_DASHBOARD,
  ...DICT_DEAL_FIELDS,
  ...DICT_FLOWS,
  ...DICT_FORECAST,
  ...DICT_INBOX,
  ...DICT_INDICATORS,
  ...DICT_META_CAPI,
  ...DICT_MISC,
  ...DICT_ORIGINS,
  ...DICT_SETTINGS,
  ...DICT_PLATFORM,
  ...DICT_PRODUCTS,
  ...DICT_SITE_BOT,
};
