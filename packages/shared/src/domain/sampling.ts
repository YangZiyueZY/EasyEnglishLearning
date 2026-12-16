import { diffDays } from './dates.ts';

/** Default total size of a review session (mandatory + weighted). */
export const REVIEW_TARGET = 120;
/** Upper bound of the learned-age weight, in days. */
export const REVIEW_WEIGHT_CAP = 120;

export interface ReviewCandidate {
  wordId: number;
  /** First-heard natural day (learned_on) of the word, YYYY-MM-DD. */
  learnedOn: string;
}

export interface SelectReviewWordsInput {
  /** Words that must be included (learned_on === today, initial test done). Deduped, first occurrence kept. */
  mandatoryIds: readonly number[];
  /** Earlier learning-list words eligible for weighted sampling. */
  candidates: readonly ReviewCandidate[];
  /** Account-local today, YYYY-MM-DD. */
  today: string;
  /** Total target (mandatory + sampled). Defaults to REVIEW_TARGET. Integer >= 0. */
  target?: number;
  /** Uniform (0, 1) random source. Defaults to Math.random. */
  rng?: () => number;
}

export interface SelectedReviewWord {
  wordId: number;
  weight: number;
}

export interface ReviewSelection {
  /** Mandatory word ids, deduped, in first-occurrence order. */
  mIds: number[];
  /** Selected weighted words, sorted by wordId ascending. */
  selected: SelectedReviewWord[];
  /** Final number of words in the session: mCount + k. */
  total: number;
  /** Number of mandatory words (deduped). */
  mCount: number;
  /** Size of the deduped candidate pool after removing mandatory ids. */
  pCount: number;
  /** Number of sampled candidates: always selected.length. */
  k: number;
  /** Available pool size before sampling: mCount + pCount. */
  available: number;
}

/** Weight grows linearly with age in days, clamped to [1, REVIEW_WEIGHT_CAP]. */
function weightOf(today: string, learnedOn: string): number {
  const age = diffDays(today, learnedOn);
  return Math.min(Math.max(1, age), REVIEW_WEIGHT_CAP);
}

/** Keeps the exponential-race key defined even for a sloppy injected rng. */
function openUnit(value: number): number {
  if (Number.isNaN(value) || value <= 0) return Number.MIN_VALUE;
  if (value >= 1) return 1 - Number.EPSILON;
  return value;
}

/**
 * Builds the word list for a "start review" session.
 *
 * - Mandatory words are always included; they are deduped and never sampled twice.
 * - Candidates are deduped by wordId (first occurrence wins) and those that are
 *   also mandatory are dropped.
 * - weight = min(max(1, diffDays(today, learnedOn)), REVIEW_WEIGHT_CAP).
 * - If pCount === 0 or mCount + pCount <= target, every candidate is taken.
 *   Otherwise k = max(0, min(pCount, target - mCount)) candidates are drawn
 *   without replacement by Efraimidis-Spirakis: key = ln(u) / weight with
 *   u in (0, 1); the k largest keys win, equal keys are broken by smaller wordId.
 * - mCount >= target implies k = 0 (mandatory words are never dropped).
 *
 * `total` is the final session size (mCount + k); `available` is mCount + pCount.
 * Pure function: no I/O, no clock access; randomness only via `rng`.
 */
export function selectReviewWords(input: SelectReviewWordsInput): ReviewSelection {
  const { mandatoryIds, candidates, today } = input;
  const target = input.target ?? REVIEW_TARGET;
  if (!Number.isInteger(target) || target < 0) {
    throw new RangeError(`selectReviewWords: target must be an integer >= 0, received ${target}`);
  }
  // Validate today even when there is nothing to sample.
  diffDays(today, today);

  const mIds: number[] = [];
  const mandatorySet = new Set<number>();
  for (const id of mandatoryIds) {
    if (!mandatorySet.has(id)) {
      mandatorySet.add(id);
      mIds.push(id);
    }
  }

  const pool: SelectedReviewWord[] = [];
  const seenCandidates = new Set<number>();
  for (const candidate of candidates) {
    if (mandatorySet.has(candidate.wordId) || seenCandidates.has(candidate.wordId)) continue;
    seenCandidates.add(candidate.wordId);
    pool.push({ wordId: candidate.wordId, weight: weightOf(today, candidate.learnedOn) });
  }

  const mCount = mIds.length;
  const pCount = pool.length;
  let selected: SelectedReviewWord[];

  if (pCount === 0) {
    selected = [];
  } else if (mCount + pCount <= target) {
    selected = pool.map((item) => ({ ...item }));
  } else {
    const k = Math.max(0, Math.min(pCount, target - mCount));
    if (k === 0) {
      selected = [];
    } else {
      const rng = input.rng ?? Math.random;
      const ranked = pool.map((item) => {
        const u = openUnit(rng());
        return { item, key: Math.log(u) / item.weight };
      });
      ranked.sort((a, b) => {
        if (a.key !== b.key) return a.key > b.key ? -1 : 1;
        return a.item.wordId - b.item.wordId;
      });
      selected = ranked.slice(0, k).map((entry) => ({ ...entry.item }));
    }
  }

  selected.sort((a, b) => a.wordId - b.wordId);
  const k = selected.length;
  return {
    mIds,
    selected,
    total: mCount + k,
    mCount,
    pCount,
    k,
    available: mCount + pCount,
  };
}
