import { addDays } from './dates.ts';

/**
 * Anti-forgetting review offsets in natural days after a word's learned_on
 * (D0): D+1, D+2, D+4, D+7, D+15, D+21. Six occurrences in the 21-day cycle.
 */
export const ANTI_OFFSETS = [1, 2, 4, 7, 15, 21] as const;

export interface AntiOccurrencePlanItem {
  /** 1-based occurrence ordinal (1..6); stored as anti_occurrences.day_index. */
  dayIndex: number;
  /** Due date (YYYY-MM-DD) in the account timezone. */
  dueOn: string;
}

/**
 * The six due dates for a cycle anchored at `baseOn` (learned_on).
 * Always returned in ascending due-date order: D+1, D+2, D+4, D+7, D+15, D+21.
 */
export function antiDueDates(baseOn: string): string[] {
  return ANTI_OFFSETS.map((offset) => addDays(baseOn, offset));
}

/**
 * The six planned occurrences for a cycle anchored at `baseOn`, pairing each
 * 1-based dayIndex with its due date. Dates equal antiDueDates(baseOn).
 */
export function antiOccurrencePlan(baseOn: string): AntiOccurrencePlanItem[] {
  return ANTI_OFFSETS.map((offset, index) => ({
    dayIndex: index + 1,
    dueOn: addDays(baseOn, offset),
  }));
}
