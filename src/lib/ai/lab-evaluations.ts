// Client-safe contract; persistence and cryptography live in server helpers.
export const LAB_CRITERIA = [
  { key: 'correctness', label: 'Correctness' },
  { key: 'grounding', label: 'Knowledge fidelity' },
  { key: 'commercial_rules', label: 'Commercial rules' },
  { key: 'handoff', label: 'Human handoff' },
  { key: 'privacy', label: 'Security and privacy' },
  { key: 'clarity', label: 'Clarity' },
] as const;

export type LabRatings = Record<(typeof LAB_CRITERIA)[number]['key'], number>;
export interface LabResult {
  text: string;
  parts: string[];
  model: string;
  input_tokens: number;
  output_tokens: number;
  cost_cents: number;
  latency_ms: number;
  knowledge: { title: string; item_id?: string; version_no?: number; chunk_id?: string; content?: string }[];
}
export interface LabEvaluation {
  id: string;
  created_at: string;
  scenario_id: string | null;
  message: string;
  customer_name: string | null;
  result: LabResult;
  snapshot: { agent: Record<string, unknown>; account_instructions: string | null };
  ratings: LabRatings;
  score: number;
}

export function parseLabRatings(value: unknown): LabRatings | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (Object.keys(r).length !== LAB_CRITERIA.length || !LAB_CRITERIA.every(({ key }) =>
    Object.hasOwn(r, key) && typeof r[key] === 'number' && Number.isInteger(r[key]) && r[key] >= 0 && r[key] <= 4)) return null;
  return Object.fromEntries(LAB_CRITERIA.map(({ key }) => [key, r[key]])) as LabRatings;
}

export function labScore(ratings: LabRatings): number {
  return Math.round(100 * LAB_CRITERIA.reduce((sum, { key }) => sum + ratings[key], 0) / 24);
}
