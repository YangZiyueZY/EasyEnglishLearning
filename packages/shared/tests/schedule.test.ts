import { describe, expect, it } from 'vitest';
import { ANTI_OFFSETS, antiDueDates, antiOccurrencePlan } from '../src/index.ts';

describe('ANTI_OFFSETS', () => {
  it('is the six confirmed review offsets D+1/D+2/D+4/D+7/D+15/D+21', () => {
    expect([...ANTI_OFFSETS]).toEqual([1, 2, 4, 7, 15, 21]);
    expect(ANTI_OFFSETS).toHaveLength(6);
  });

  it('is strictly increasing and stays within the 21-day cycle', () => {
    for (let i = 1; i < ANTI_OFFSETS.length; i += 1) {
      expect(ANTI_OFFSETS[i]).toBeGreaterThan(ANTI_OFFSETS[i - 1]!);
    }
    expect(ANTI_OFFSETS[0]).toBe(1);
    expect(ANTI_OFFSETS[ANTI_OFFSETS.length - 1]).toBe(21);
  });
});

describe('antiDueDates', () => {
  it('returns six dates anchored on learned_on', () => {
    expect(antiDueDates('2026-12-16')).toEqual([
      '2026-12-17',
      '2026-12-18',
      '2026-12-20',
      '2026-12-23',
      '2026-12-31',
      '2027-01-06',
    ]);
  });

  it('returns six strictly ascending, unique dates', () => {
    const due = antiDueDates('2026-12-16');
    expect(due).toHaveLength(6);
    expect(new Set(due).size).toBe(6);
    for (let i = 1; i < due.length; i += 1) {
      expect(due[i]! > due[i - 1]!).toBe(true);
    }
  });

  it('crosses leap days, month ends and year ends', () => {
    expect(antiDueDates('2024-02-28')).toEqual([
      '2024-02-29',
      '2024-03-01',
      '2024-03-03',
      '2024-03-06',
      '2024-03-14',
      '2024-03-20',
    ]);
    expect(antiDueDates('2026-12-31')).toEqual([
      '2027-01-01',
      '2027-01-02',
      '2027-01-04',
      '2027-01-07',
      '2027-01-15',
      '2027-01-21',
    ]);
    expect(antiDueDates('2026-01-31')).toEqual([
      '2026-02-01',
      '2026-02-02',
      '2026-02-04',
      '2026-02-07',
      '2026-02-15',
      '2026-02-21',
    ]);
    expect(antiDueDates('2024-12-31')).toEqual([
      '2025-01-01',
      '2025-01-02',
      '2025-01-04',
      '2025-01-07',
      '2025-01-15',
      '2025-01-21',
    ]);
  });

  it('returns a fresh array on every call', () => {
    const first = antiDueDates('2026-12-16');
    first.push('1999-01-01');
    expect(antiDueDates('2026-12-16')).toHaveLength(6);
    expect(antiDueDates('2026-12-16')[0]).toBe('2026-12-17');
  });

  it('throws RangeError for an invalid base date', () => {
    expect(() => antiDueDates('2026-02-30')).toThrow(RangeError);
    expect(() => antiDueDates('2026-1-1')).toThrow(RangeError);
    expect(() => antiDueDates('')).toThrow(RangeError);
  });
});

describe('antiOccurrencePlan', () => {
  it('assigns 1-based dayIndex values 1..6 with matching due dates', () => {
    const baseOn = '2026-12-16';
    const plan = antiOccurrencePlan(baseOn);
    const due = antiDueDates(baseOn);
    expect(plan).toHaveLength(6);
    expect(plan.map((item) => item.dayIndex)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(plan.map((item) => item.dueOn)).toEqual(due);
    expect(plan).toEqual(due.map((dueOn, index) => ({ dayIndex: index + 1, dueOn })));
  });

  it('keeps dayIndex stable while due dates move with the base date', () => {
    const a = antiOccurrencePlan('2026-12-16');
    const b = antiOccurrencePlan('2026-12-17');
    expect(b[0]).toEqual({ dayIndex: 1, dueOn: '2026-12-18' });
    expect(b[5]).toEqual({ dayIndex: 6, dueOn: '2027-01-07' });
    expect(new Set(a.map((item) => item.dueOn)).size).toBe(6);
  });

  it('throws RangeError for an invalid base date', () => {
    expect(() => antiOccurrencePlan('2025-02-29')).toThrow(RangeError);
    expect(() => antiOccurrencePlan('not-a-date')).toThrow(RangeError);
  });
});
