import { describe, expect, it } from 'vitest';
import { contactListQuery, readContactListFilters } from './list-filters';

describe('contact list filters in the URL', () => {
  it('reads defaults from an empty query', () => {
    expect(readContactListFilters(new URLSearchParams(''))).toEqual({
      search: '', optedOutOnly: false, originChannel: '', originText: '', page: 0,
    });
  });

  it('round-trips every filter and keeps unrelated params', () => {
    const f = { search: 'ana silva', optedOutOnly: true, originChannel: 'instagram' as const, originText: 'Black Friday', page: 2 };
    const q = contactListQuery('contact=abc', f);
    const params = new URLSearchParams(q);
    expect(params.get('contact')).toBe('abc');
    expect(params.get('page')).toBe('3');
    expect(readContactListFilters(params)).toEqual(f);
  });

  it('drops empty filters from the query', () => {
    const q = contactListQuery('q=x&page=4&origin=instagram', {
      search: '', optedOutOnly: false, originChannel: '', originText: '', page: 0,
    });
    expect(q).toBe('');
  });

  it('ignores an unknown channel and a bad page', () => {
    const f = readContactListFilters(new URLSearchParams('origin=fax&page=-3'));
    expect(f.originChannel).toBe('');
    expect(f.page).toBe(0);
  });
});
