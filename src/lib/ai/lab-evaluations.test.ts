import { describe, expect, it } from 'vitest';
import { LAB_CRITERIA, parseLabRatings, labScore } from './lab-evaluations';

export const ratings = { correctness: 4, grounding: 3, commercial_rules: 2, handoff: 1, privacy: 0, clarity: 4 };
describe('lab rubric', () => {
  it('has exactly the six contract criteria and rounds the human score', () => {
    expect(LAB_CRITERIA.map(c => c.key)).toEqual(Object.keys(ratings));
    expect(parseLabRatings(ratings)).toEqual(ratings);
    expect(labScore(ratings)).toBe(58);
  });
  it.each([null, [], {}, { ...ratings, extra: 4 }, { ...ratings, privacy: -1 }, { ...ratings, privacy: 5 }, { ...ratings, privacy: 0.5 }, { ...ratings, privacy: '4' }, { ...ratings, privacy: NaN }])('rejects incomplete or arbitrary ratings %j', value => {
    expect(parseLabRatings(value)).toBeNull();
  });
});
