import { ORIGIN_CHANNELS, type OriginChannel } from '@/lib/lead-origins';

/** Filters of the contacts list, kept in the URL so a tab switch or reload keeps them. */
export interface ContactListFilters {
  search: string;
  optedOutOnly: boolean;
  originChannel: OriginChannel | '';
  originText: string;
  /** Zero-based page index. */
  page: number;
}

type ParamsReader = Pick<URLSearchParams, 'get'>;

export function readContactListFilters(params: ParamsReader): ContactListFilters {
  const channel = params.get('origin') ?? '';
  const page = Number.parseInt(params.get('page') ?? '', 10);
  return {
    search: params.get('q') ?? '',
    optedOutOnly: params.get('optedOut') === '1',
    originChannel: (ORIGIN_CHANNELS as readonly string[]).includes(channel) ? (channel as OriginChannel) : '',
    originText: params.get('campaign') ?? '',
    page: Number.isFinite(page) && page > 1 ? page - 1 : 0,
  };
}

/** Writes the filters into `current`'s query, keeping unrelated params (e.g. `?contact=`). */
export function contactListQuery(current: string, f: ContactListFilters): string {
  const params = new URLSearchParams(current);
  const set = (key: string, value: string) => (value ? params.set(key, value) : params.delete(key));
  set('q', f.search);
  set('optedOut', f.optedOutOnly ? '1' : '');
  set('origin', f.originChannel);
  set('campaign', f.originText);
  set('page', f.page > 0 ? String(f.page + 1) : '');
  return params.toString();
}
