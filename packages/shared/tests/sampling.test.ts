import { describe, expect, it } from 'vitest';
import {
  REVIEW_TARGET,
  REVIEW_WEIGHT_CAP,
  addDays,
  selectReviewWords,
} from '../src/index.ts';
import type { ReviewCandidate } from '../src/index.ts';

const TODAY = '2026-12-16';
const daysAgo = (n: number): string => addDays(TODAY, -n);

/** Deterministic mulberry32 PRNG; returns values in [0, 1). */
function seededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeCandidates(
  count: number,
  firstId = 1,
  ageOf: (index: number) => number = (index) => (index % 60) + 1,
): ReviewCandidate[] {
  return Array.from({ length: count }, (_, index) => ({
    wordId: firstId + index,
    learnedOn: addDays(TODAY, -ageOf(index)),
  }));
}

const idsOf = (count: number, firstId = 1): number[] =>
  Array.from({ length: count }, (_, index) => firstId + index);

describe('review constants', () => {
  it('exports the confirmed target and weight cap', () => {
    expect(REVIEW_TARGET).toBe(120);
    expect(REVIEW_WEIGHT_CAP).toBe(120);
  });
});

describe('selectReviewWords — weights, dedupe and mandatory words', () => {
  it('computes weight = min(max(1, today - learnedOn), 120)', () => {
    const candidates: ReviewCandidate[] = [
      { wordId: 1, learnedOn: TODAY }, // age 0 -> 1
      { wordId: 2, learnedOn: daysAgo(1) }, // age 1 -> 1
      { wordId: 3, learnedOn: daysAgo(2) }, // age 2 -> 2
      { wordId: 4, learnedOn: daysAgo(15) }, // age 15 -> 15
      { wordId: 5, learnedOn: daysAgo(119) }, // age 119 -> 119
      { wordId: 6, learnedOn: daysAgo(120) }, // age 120 -> 120
      { wordId: 7, learnedOn: daysAgo(365) }, // age 365 -> capped at 120
      { wordId: 8, learnedOn: addDays(TODAY, 5) }, // future -> clamped to 1
    ];
    const result = selectReviewWords({ mandatoryIds: [], candidates, today: TODAY });
    expect(result.mIds).toEqual([]);
    expect(result.mCount).toBe(0);
    expect(result.pCount).toBe(8);
    expect(result.k).toBe(8);
    expect(result.total).toBe(8);
    expect(result.available).toBe(8);
    expect(result.selected).toEqual([
      { wordId: 1, weight: 1 },
      { wordId: 2, weight: 1 },
      { wordId: 3, weight: 2 },
      { wordId: 4, weight: 15 },
      { wordId: 5, weight: 119 },
      { wordId: 6, weight: 120 },
      { wordId: 7, weight: 120 },
      { wordId: 8, weight: 1 },
    ]);
  });

  it('dedupes candidates by wordId and keeps the first occurrence', () => {
    const result = selectReviewWords({
      mandatoryIds: [],
      candidates: [
        { wordId: 9, learnedOn: daysAgo(10) },
        { wordId: 9, learnedOn: daysAgo(300) },
        { wordId: 3, learnedOn: daysAgo(2) },
        { wordId: 3, learnedOn: daysAgo(1) },
      ],
      today: TODAY,
    });
    expect(result.pCount).toBe(2);
    expect(result.selected).toEqual([
      { wordId: 3, weight: 2 },
      { wordId: 9, weight: 10 },
    ]);
    expect(result.k).toBe(2);
    expect(result.total).toBe(2);
  });

  it('dedupes mandatoryIds in first-occurrence order and never samples them from candidates', () => {
    const mandatoryIds = [3, 1, 3, 2, 2];
    const candidates: ReviewCandidate[] = [
      { wordId: 2, learnedOn: daysAgo(30) },
      { wordId: 5, learnedOn: daysAgo(40) },
      ...makeCandidates(200, 100),
      { wordId: 5, learnedOn: daysAgo(2) },
    ];
    const result = selectReviewWords({ mandatoryIds, candidates, today: TODAY, rng: seededRng(7) });
    expect(result.mIds).toEqual([3, 1, 2]);
    expect(result.mCount).toBe(3);
    // pool = word 5 + ids 100..299; word 2 was removed as mandatory, duplicate 5 ignored
    expect(result.pCount).toBe(201);
    expect(result.k).toBe(117);
    expect(result.selected).toHaveLength(117);
    expect(result.total).toBe(120);
    expect(result.available).toBe(204);
    const mandatory = new Set(result.mIds);
    const selectedIds = result.selected.map((item) => item.wordId);
    expect(new Set(selectedIds).size).toBe(117);
    expect(selectedIds.some((id) => mandatory.has(id))).toBe(false);
    expect(selectedIds).toEqual([...selectedIds].sort((a, b) => a - b));
    expect(selectedIds).not.toContain(2);
    expect(selectedIds).not.toContain(5); // not guaranteed to be sampled; still must not repeat
  });

  it('returns selected words sorted by wordId and never duplicates mandatory ids', () => {
    const result = selectReviewWords({
      mandatoryIds: [9, 9, 4],
      candidates: [
        { wordId: 8, learnedOn: daysAgo(3) },
        { wordId: 4, learnedOn: daysAgo(50) },
        { wordId: 2, learnedOn: daysAgo(1) },
      ],
      today: TODAY,
      target: 10,
      rng: () => {
        throw new Error('rng must not be called when the whole pool is taken');
      },
    });
    expect(result.mIds).toEqual([9, 4]);
    expect(result.selected).toEqual([
      { wordId: 2, weight: 1 },
      { wordId: 8, weight: 3 },
    ]);
    expect(result.mCount).toBe(2);
    expect(result.pCount).toBe(2);
    expect(result.k).toBe(2);
    expect(result.total).toBe(4);
  });
});

describe('selectReviewWords — target boundaries', () => {
  it('defaults to 120 and keeps every mandatory word, sampling 120 - mCount from a larger pool', () => {
    const result = selectReviewWords({
      mandatoryIds: idsOf(20, 1),
      candidates: makeCandidates(101, 1000),
      today: TODAY,
      rng: seededRng(42),
    });
    expect(result.mCount).toBe(20);
    expect(result.pCount).toBe(101);
    expect(result.k).toBe(100);
    expect(result.total).toBe(120);
    expect(result.available).toBe(121);
    expect(result.selected).toHaveLength(100);
    const selectedIds = result.selected.map((item) => item.wordId);
    expect(new Set(selectedIds).size).toBe(100);
    expect(selectedIds).toEqual([...selectedIds].sort((a, b) => a - b));
    expect(selectedIds.every((id) => id >= 1000 && id < 1101)).toBe(true);
    for (const item of result.selected) {
      expect(Number.isInteger(item.weight)).toBe(true);
      expect(item.weight).toBeGreaterThanOrEqual(1);
      expect(item.weight).toBeLessThanOrEqual(120);
    }
  });

  it('is deterministic for a fixed rng seed', () => {
    const args = {
      mandatoryIds: idsOf(10, 1),
      candidates: makeCandidates(300, 1000),
      today: TODAY,
    };
    const first = selectReviewWords({ ...args, rng: seededRng(20261216) });
    const second = selectReviewWords({ ...args, rng: seededRng(20261216) });
    expect(second.selected).toEqual(first.selected);
    expect(first.k).toBe(110);
    expect(first.total).toBe(120);
  });

  it('takes the whole pool when mCount + pCount equals the target (rng untouched)', () => {
    const result = selectReviewWords({
      mandatoryIds: idsOf(20, 1),
      candidates: makeCandidates(100, 1000),
      today: TODAY,
      rng: () => {
        throw new Error('rng must not be called at the exact boundary');
      },
    });
    expect(result.mCount).toBe(20);
    expect(result.pCount).toBe(100);
    expect(result.k).toBe(100);
    expect(result.total).toBe(120);
    expect(result.available).toBe(120);
    expect(result.selected).toHaveLength(100);
  });

  it('takes the whole pool when mCount + pCount is below the target', () => {
    const result = selectReviewWords({
      mandatoryIds: idsOf(2, 1),
      candidates: makeCandidates(30, 100),
      today: TODAY,
      rng: () => {
        throw new Error('rng must not be called when the pool is short');
      },
    });
    expect(result.mCount).toBe(2);
    expect(result.pCount).toBe(30);
    expect(result.k).toBe(30);
    expect(result.total).toBe(32);
    expect(result.available).toBe(32);
  });

  it('samples exactly one word when mCount is one short of the target', () => {
    const result = selectReviewWords({
      mandatoryIds: idsOf(119, 1),
      candidates: makeCandidates(5, 1000),
      today: TODAY,
      rng: seededRng(5),
    });
    expect(result.mCount).toBe(119);
    expect(result.pCount).toBe(5);
    expect(result.k).toBe(1);
    expect(result.total).toBe(120);
    expect(result.selected).toHaveLength(1);
    expect(result.selected[0]!.wordId).toBeGreaterThanOrEqual(1000);
  });

  it('drops sampling when mCount reaches the target (mCount >= target => k = 0)', () => {
    const atTarget = selectReviewWords({
      mandatoryIds: idsOf(120, 1),
      candidates: makeCandidates(50, 1000),
      today: TODAY,
      rng: () => {
        throw new Error('rng must not be called when mCount >= target');
      },
    });
    expect(atTarget.mCount).toBe(120);
    expect(atTarget.pCount).toBe(50);
    expect(atTarget.k).toBe(0);
    expect(atTarget.selected).toEqual([]);
    expect(atTarget.total).toBe(120);
    expect(atTarget.available).toBe(170);

    const aboveTarget = selectReviewWords({
      mandatoryIds: idsOf(150, 1),
      candidates: makeCandidates(50, 1000),
      today: TODAY,
      rng: () => {
        throw new Error('rng must not be called when mCount >= target');
      },
    });
    expect(aboveTarget.mCount).toBe(150);
    expect(aboveTarget.k).toBe(0);
    expect(aboveTarget.selected).toEqual([]);
    expect(aboveTarget.total).toBe(150);
    expect(aboveTarget.available).toBe(200);
  });

  it('supports a custom target (e.g. 3): k = target - mCount', () => {
    const result = selectReviewWords({
      mandatoryIds: [42],
      candidates: makeCandidates(5, 10),
      today: TODAY,
      target: 3,
      rng: seededRng(11),
    });
    expect(result.mCount).toBe(1);
    expect(result.pCount).toBe(5);
    expect(result.k).toBe(2);
    expect(result.total).toBe(3);
    expect(result.selected).toHaveLength(2);
    expect(result.available).toBe(6);
    expect(new Set(result.selected.map((item) => item.wordId)).size).toBe(2);
    expect(result.selected.some((item) => item.wordId === 42)).toBe(false);
  });

  it('selects everything when mCount + pCount <= custom target', () => {
    const result = selectReviewWords({
      mandatoryIds: [1],
      candidates: makeCandidates(2, 10),
      today: TODAY,
      target: 4,
    });
    expect(result.k).toBe(2);
    expect(result.total).toBe(3);
    expect(result.selected).toHaveLength(2);
  });

  it('target = 0 keeps only mandatory words and samples nothing', () => {
    const withMandatory = selectReviewWords({
      mandatoryIds: [7, 8],
      candidates: makeCandidates(5, 10),
      today: TODAY,
      target: 0,
      rng: () => {
        throw new Error('rng must not be called when target is 0');
      },
    });
    expect(withMandatory.mIds).toEqual([7, 8]);
    expect(withMandatory.mCount).toBe(2);
    expect(withMandatory.pCount).toBe(5);
    expect(withMandatory.k).toBe(0);
    expect(withMandatory.selected).toEqual([]);
    expect(withMandatory.total).toBe(2);
    expect(withMandatory.available).toBe(7);

    const withoutMandatory = selectReviewWords({
      mandatoryIds: [],
      candidates: makeCandidates(5, 10),
      today: TODAY,
      target: 0,
    });
    expect(withoutMandatory.k).toBe(0);
    expect(withoutMandatory.selected).toEqual([]);
    expect(withoutMandatory.total).toBe(0);
    expect(withoutMandatory.pCount).toBe(5);
  });

  it('handles an empty candidate pool with and without mandatory words', () => {
    const withMandatory = selectReviewWords({
      mandatoryIds: idsOf(5, 1),
      candidates: [],
      today: TODAY,
    });
    expect(withMandatory.mCount).toBe(5);
    expect(withMandatory.pCount).toBe(0);
    expect(withMandatory.k).toBe(0);
    expect(withMandatory.selected).toEqual([]);
    expect(withMandatory.total).toBe(5);
    expect(withMandatory.available).toBe(5);

    const empty = selectReviewWords({ mandatoryIds: [], candidates: [], today: TODAY });
    expect(empty).toEqual({
      mIds: [],
      selected: [],
      total: 0,
      mCount: 0,
      pCount: 0,
      k: 0,
      available: 0,
    });
  });

  it('uses Math.random by default and still returns a valid 120-word selection', () => {
    const result = selectReviewWords({
      mandatoryIds: [1000],
      candidates: makeCandidates(130, 1),
      today: TODAY,
    });
    expect(result.mCount).toBe(1);
    expect(result.pCount).toBe(130);
    expect(result.k).toBe(119);
    expect(result.total).toBe(120);
    const selectedIds = result.selected.map((item) => item.wordId);
    expect(new Set(selectedIds).size).toBe(119);
    expect(selectedIds).not.toContain(1000);
    expect(selectedIds).toEqual([...selectedIds].sort((a, b) => a - b));
  });
});

describe('selectReviewWords — weighted sampling', () => {
  it('prefers earlier-learned words when the random source is equal for all candidates', () => {
    const result = selectReviewWords({
      mandatoryIds: [],
      candidates: [
        { wordId: 1, learnedOn: TODAY }, // weight 1
        { wordId: 2, learnedOn: daysAgo(10) }, // weight 10
        { wordId: 3, learnedOn: daysAgo(30) }, // weight 30
      ],
      today: TODAY,
      target: 1,
      rng: () => 0.5,
    });
    expect(result.k).toBe(1);
    expect(result.total).toBe(1);
    expect(result.selected).toEqual([{ wordId: 3, weight: 30 }]);
  });

  it('ranks by ln(u) / weight, so a larger weight wins at equal u and equal weights fall back to smaller wordId', () => {
    const result = selectReviewWords({
      mandatoryIds: [],
      candidates: [
        { wordId: 9, learnedOn: daysAgo(1) }, // weight 1
        { wordId: 4, learnedOn: daysAgo(1) }, // weight 1
        { wordId: 7, learnedOn: daysAgo(1) }, // weight 1
      ],
      today: TODAY,
      target: 2,
      rng: () => 0.5,
    });
    expect(result.k).toBe(2);
    expect(result.total).toBe(2);
    expect(result.selected.map((item) => item.wordId)).toEqual([4, 7]);
  });

  it('breaks key ties by smaller wordId regardless of candidate input order', () => {
    const forward = selectReviewWords({
      mandatoryIds: [],
      candidates: [
        { wordId: 4, learnedOn: daysAgo(2) },
        { wordId: 9, learnedOn: daysAgo(2) },
      ],
      today: TODAY,
      target: 1,
      rng: () => 0.25,
    });
    const reversed = selectReviewWords({
      mandatoryIds: [],
      candidates: [
        { wordId: 9, learnedOn: daysAgo(2) },
        { wordId: 4, learnedOn: daysAgo(2) },
      ],
      today: TODAY,
      target: 1,
      rng: () => 0.25,
    });
    expect(forward.selected).toEqual([{ wordId: 4, weight: 2 }]);
    expect(reversed.selected).toEqual([{ wordId: 4, weight: 2 }]);
  });

  it('selects the earlier word with probability about w_old / (w_old + w_new) (large sample, seeded rng)', () => {
    const oldWord: ReviewCandidate = { wordId: 1, learnedOn: daysAgo(10) }; // weight 10
    const newWord: ReviewCandidate = { wordId: 2, learnedOn: TODAY }; // weight 1
    const trials = 5000;
    const rng = seededRng(20261216);
    let oldChosen = 0;
    let invalidSelections = 0;
    for (let trial = 0; trial < trials; trial += 1) {
      const result = selectReviewWords({
        mandatoryIds: [],
        candidates: trial % 2 === 0 ? [newWord, oldWord] : [oldWord, newWord],
        today: TODAY,
        target: 1,
        rng,
      });
      if (result.selected.length !== 1) {
        invalidSelections += 1;
        continue;
      }
      if (result.selected[0]!.wordId === oldWord.wordId) oldChosen += 1;
    }
    expect(invalidSelections).toBe(0);
    expect(oldChosen + (trials - oldChosen)).toBe(trials);
    const share = oldChosen / trials;
    // Expected 10 / 11 ≈ 0.909; the interval is far wider than sampling noise.
    expect(share).toBeGreaterThan(0.86);
    expect(share).toBeLessThan(0.95);
  });

  it('uses the capped weight for very old words', () => {
    const result = selectReviewWords({
      mandatoryIds: [],
      candidates: [
        { wordId: 1, learnedOn: daysAgo(400) }, // capped to 120
        { wordId: 2, learnedOn: daysAgo(60) }, // 60
      ],
      today: TODAY,
      target: 1,
      rng: () => 0.5,
    });
    expect(result.selected).toEqual([{ wordId: 1, weight: 120 }]);
  });

  it('never returns duplicate or mandatory words in weighted samples', () => {
    const mandatoryIds = idsOf(5, 1);
    const candidates = [
      ...makeCandidates(40, 1), // overlaps mandatory ids 1..5
      ...makeCandidates(40, 1), // duplicates of the same ids
      ...makeCandidates(200, 100),
    ];
    const result = selectReviewWords({ mandatoryIds, candidates, today: TODAY, rng: seededRng(99) });
    expect(result.mCount).toBe(5);
    // pool = ids 6..40 (35) + ids 100..299 (200); duplicates and mandatory words excluded
    expect(result.pCount).toBe(235);
    expect(result.k).toBe(115);
    expect(result.total).toBe(120);
    const selectedIds = result.selected.map((item) => item.wordId);
    expect(selectedIds).toHaveLength(115);
    expect(new Set(selectedIds).size).toBe(115);
    expect(selectedIds.some((id) => mandatoryIds.includes(id))).toBe(false);
    expect(selectedIds.every((id) => (id >= 6 && id <= 40) || (id >= 100 && id <= 299))).toBe(true);
  });
});

describe('selectReviewWords — input validation', () => {
  it('rejects invalid targets', () => {
    const base = { mandatoryIds: [], candidates: [], today: TODAY };
    expect(() => selectReviewWords({ ...base, target: -1 })).toThrow(RangeError);
    expect(() => selectReviewWords({ ...base, target: 1.5 })).toThrow(RangeError);
    expect(() => selectReviewWords({ ...base, target: Number.NaN })).toThrow(RangeError);
    expect(() => selectReviewWords({ ...base, target: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });

  it('rejects malformed today and learnedOn dates', () => {
    expect(() =>
      selectReviewWords({ mandatoryIds: [], candidates: [], today: '2026-02-30' }),
    ).toThrow(RangeError);
    expect(() =>
      selectReviewWords({ mandatoryIds: [], candidates: [], today: 'not-a-date' }),
    ).toThrow(RangeError);
    expect(() =>
      selectReviewWords({
        mandatoryIds: [],
        candidates: [{ wordId: 1, learnedOn: '2026-02-30' }],
        today: TODAY,
      }),
    ).toThrow(RangeError);
    expect(() =>
      selectReviewWords({
        mandatoryIds: [],
        candidates: [{ wordId: 1, learnedOn: '2026-12-1' }],
        today: TODAY,
      }),
    ).toThrow(RangeError);
  });
});
