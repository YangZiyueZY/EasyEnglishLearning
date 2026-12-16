import { describe, expect, it } from 'vitest';
import { addDays, diffDays, localDateOf } from '../src/index.ts';

describe('localDateOf', () => {
  it('returns the YYYY-MM-DD civil date in Asia/Shanghai around midnight', () => {
    expect(localDateOf(new Date('2026-12-16T15:59:59.999Z'), 'Asia/Shanghai')).toBe('2026-12-16');
    expect(localDateOf(new Date('2026-12-16T16:00:00.000Z'), 'Asia/Shanghai')).toBe('2026-12-17');
  });

  it('handles the year boundary in Asia/Shanghai', () => {
    expect(localDateOf(new Date('2026-12-31T15:59:59.999Z'), 'Asia/Shanghai')).toBe('2026-12-31');
    expect(localDateOf(new Date('2026-12-31T16:00:00.000Z'), 'Asia/Shanghai')).toBe('2027-01-01');
  });

  it('handles positive and negative offsets', () => {
    expect(localDateOf(new Date('2026-12-16T12:00:00.000Z'), 'UTC')).toBe('2026-12-16');
    expect(localDateOf(new Date('2026-12-16T12:00:00.000Z'), 'Europe/London')).toBe('2026-12-16');
    expect(localDateOf(new Date('2026-12-16T23:30:00.000Z'), 'Pacific/Auckland')).toBe('2026-12-17');
    expect(localDateOf(new Date('2026-12-17T02:30:00.000Z'), 'America/Los_Angeles')).toBe('2026-12-16');
  });

  it('handles DST transitions in America/New_York', () => {
    // 2026-03-08: DST starts (UTC-5 -> UTC-4).
    expect(localDateOf(new Date('2026-03-08T04:59:59.999Z'), 'America/New_York')).toBe('2026-03-07');
    expect(localDateOf(new Date('2026-03-08T05:00:00.000Z'), 'America/New_York')).toBe('2026-03-08');
    expect(localDateOf(new Date('2026-03-09T03:59:59.999Z'), 'America/New_York')).toBe('2026-03-08');
    expect(localDateOf(new Date('2026-03-09T04:00:00.000Z'), 'America/New_York')).toBe('2026-03-09');
    // 2026-11-01: DST ends (UTC-4 -> UTC-5); the repeated 01:00 hour stays on the same date.
    expect(localDateOf(new Date('2026-11-01T04:30:00.000Z'), 'America/New_York')).toBe('2026-11-01');
    expect(localDateOf(new Date('2026-11-01T05:30:00.000Z'), 'America/New_York')).toBe('2026-11-01');
    expect(localDateOf(new Date('2026-11-01T06:30:00.000Z'), 'America/New_York')).toBe('2026-11-01');
    expect(localDateOf(new Date('2026-11-02T04:59:59.999Z'), 'America/New_York')).toBe('2026-11-01');
    expect(localDateOf(new Date('2026-11-02T05:00:00.000Z'), 'America/New_York')).toBe('2026-11-02');
  });

  it('pads months and days to two digits', () => {
    expect(localDateOf(new Date('2027-01-05T00:00:00.000Z'), 'Asia/Shanghai')).toBe('2027-01-05');
    expect(localDateOf(new Date('2026-02-03T02:00:00.000Z'), 'Asia/Shanghai')).toBe('2026-02-03');
  });

  it('throws RangeError for an invalid Date', () => {
    expect(() => localDateOf(new Date('not a date'), 'Asia/Shanghai')).toThrow(RangeError);
    expect(() => localDateOf(new Date(Number.NaN), 'Asia/Shanghai')).toThrow(RangeError);
  });

  it('throws RangeError for an unknown time zone', () => {
    expect(() => localDateOf(new Date('2026-01-01T00:00:00.000Z'), 'Mars/Olympus')).toThrow(RangeError);
  });
});

describe('addDays', () => {
  it('adds zero and stays on the same date', () => {
    expect(addDays('2026-12-16', 0)).toBe('2026-12-16');
  });

  it('adds and subtracts across month ends', () => {
    expect(addDays('2026-12-16', 1)).toBe('2026-12-17');
    expect(addDays('2026-12-16', 15)).toBe('2026-12-31');
    expect(addDays('2026-12-16', 16)).toBe('2027-01-01');
    expect(addDays('2026-01-31', 1)).toBe('2026-02-01');
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2026-04-30', 1)).toBe('2026-05-01');
    expect(addDays('2026-05-01', -1)).toBe('2026-04-30');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
    expect(addDays('2026-03-31', -31)).toBe('2026-02-28');
  });

  it('handles leap years', () => {
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDays('2024-02-28', 2)).toBe('2024-03-01');
    expect(addDays('2024-03-01', -1)).toBe('2024-02-29');
    expect(addDays('2025-02-28', 1)).toBe('2025-03-01');
    expect(addDays('2024-02-29', 365)).toBe('2025-02-28');
    expect(addDays('2024-01-01', 365)).toBe('2024-12-31');
    expect(addDays('2024-01-01', 366)).toBe('2025-01-01');
    expect(addDays('2023-01-01', 365)).toBe('2024-01-01');
  });

  it('handles year boundaries with long offsets', () => {
    expect(addDays('2026-12-16', 21)).toBe('2027-01-06');
    expect(addDays('2026-12-16', -350)).toBe('2025-12-31');
    expect(addDays('2024-12-31', 366)).toBe('2026-01-01');
    expect(addDays('2026-01-01', 364)).toBe('2026-12-31');
    expect(addDays('2026-01-01', 365)).toBe('2027-01-01');
  });

  it('is reversible for a range of offsets', () => {
    const base = '2026-12-16';
    for (const offset of [-400, -100, -1, 0, 1, 7, 15, 21, 120, 400]) {
      const moved = addDays(base, offset);
      expect(addDays(moved, -offset)).toBe(base);
      expect(diffDays(moved, base)).toBe(offset);
    }
  });

  it('throws RangeError for malformed or impossible dates', () => {
    expect(() => addDays('2026-02-30', 1)).toThrow(RangeError);
    expect(() => addDays('2025-02-29', 1)).toThrow(RangeError);
    expect(() => addDays('2026-13-01', 1)).toThrow(RangeError);
    expect(() => addDays('2026-00-10', 1)).toThrow(RangeError);
    expect(() => addDays('2026-01-00', 1)).toThrow(RangeError);
    expect(() => addDays('2026-01-32', 1)).toThrow(RangeError);
    expect(() => addDays('2026-1-1', 1)).toThrow(RangeError);
    expect(() => addDays('2026-01-01T00:00:00Z', 1)).toThrow(RangeError);
    expect(() => addDays('', 1)).toThrow(RangeError);
  });

  it('throws RangeError for non-integer day counts', () => {
    expect(() => addDays('2026-01-01', 1.5)).toThrow(RangeError);
    expect(() => addDays('2026-01-01', Number.NaN)).toThrow(RangeError);
    expect(() => addDays('2026-01-01', Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });

  it('throws RangeError when the result leaves the supported year range', () => {
    expect(() => addDays('9999-12-31', 1)).toThrow(RangeError);
    expect(() => addDays('0000-01-01', -1)).toThrow(RangeError);
    expect(addDays('0000-01-01', 1)).toBe('0000-01-02');
  });
});

describe('diffDays', () => {
  it('returns a - b in whole days', () => {
    expect(diffDays('2026-12-16', '2026-12-16')).toBe(0);
    expect(diffDays('2026-12-17', '2026-12-16')).toBe(1);
    expect(diffDays('2026-12-16', '2026-12-17')).toBe(-1);
    expect(diffDays('2027-01-06', '2026-12-16')).toBe(21);
  });

  it('works across month ends, leap days and years', () => {
    expect(diffDays('2026-03-01', '2026-02-28')).toBe(1);
    expect(diffDays('2024-03-01', '2024-02-28')).toBe(2);
    expect(diffDays('2027-01-01', '2026-12-31')).toBe(1);
    expect(diffDays('2026-12-16', '2025-12-16')).toBe(365);
    expect(diffDays('2024-12-16', '2023-12-16')).toBe(366);
    expect(diffDays('2025-01-01', '2024-01-01')).toBe(366);
    expect(diffDays('2027-01-06', '2026-12-16')).toBe(21);
    expect(diffDays('2026-08-19', '2026-12-16')).toBe(-119);
  });

  it('throws RangeError when either date is invalid', () => {
    expect(() => diffDays('2026-02-29', '2026-01-01')).toThrow(RangeError);
    expect(() => diffDays('2026-01-01', '2026-1-1')).toThrow(RangeError);
    expect(() => diffDays('2026-01-01', '')).toThrow(RangeError);
    expect(() => diffDays('not-a-date', '2026-01-01')).toThrow(RangeError);
  });
});
