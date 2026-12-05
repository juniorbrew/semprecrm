import { describe, expect, it } from 'vitest';

import { parsePercent, percentToInput } from './percent';

describe('parsePercent', () => {
  it('reads percents with a comma or a dot', () => {
    expect(parsePercent('12')).toBe(12);
    expect(parsePercent('12,5')).toBe(12.5);
    expect(parsePercent(' 12.34 % ')).toBe(12.34);
    expect(parsePercent('100')).toBe(100);
    expect(parsePercent('0')).toBe(0);
  });

  it('empty means no commission, never zero', () => {
    expect(parsePercent('')).toBeNull();
    expect(parsePercent('   ')).toBeNull();
  });

  it('refuses what is not a percent (undefined, never silently zero)', () => {
    for (const bad of ['abc', '-5', '101', '12,345', '1,2,3', '10.5.1', '1e2']) expect(parsePercent(bad)).toBeUndefined();
  });

  it('round trips for the field', () => {
    expect(percentToInput(12.5)).toBe('12,5');
    expect(percentToInput(null)).toBe('');
    expect(parsePercent(percentToInput(7.25))).toBe(7.25);
  });
});
