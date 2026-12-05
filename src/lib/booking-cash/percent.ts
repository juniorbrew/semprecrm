// A commission percent typed by a person ("12", "12,5", "12.34"): 0-100, at most two decimals.
// Empty is "no commission" (null). Anything else that is not a percent is undefined = INVALID (never zero).

export function parsePercent(input: string): number | null | undefined {
  const t = input.trim().replace('%', '').trim();
  if (t === '') return null;
  if (!/^\d{1,3}([.,]\d{1,2})?$/.test(t)) return undefined;
  const n = Number(t.replace(',', '.'));
  return n >= 0 && n <= 100 ? n : undefined;
}

/** 12.5 -> "12,5"; null -> "". */
export function percentToInput(n: number | null | undefined): string {
  return n == null ? '' : String(n).replace('.', ',');
}
