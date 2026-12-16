/**
 * Calendar-day helpers for the account timezone.
 *
 * A "local date" is a YYYY-MM-DD string for the civil date in the account's
 * timezone (Asia/Shanghai by default; the caller passes the timezone).
 * Date strings are calendar-only, so day arithmetic is performed in UTC and
 * is never shifted by daylight-saving transitions.
 */

const LOCAL_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;
const MIN_YEAR = 0;
const MAX_YEAR = 9999;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (formatter === undefined) {
    // Throws RangeError for an unknown time zone.
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

/**
 * Day number of a validated YYYY-MM-DD calendar date, counted in UTC days
 * from 1970-01-01.
 */
function utcDayNumber(localDate: string): number {
  const match = LOCAL_DATE_PATTERN.exec(localDate);
  if (match === null) {
    throw new RangeError(`Invalid local date "${localDate}": expected YYYY-MM-DD`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // setUTCFullYear (unlike Date.UTC) maps years 0000-0099 literally.
  const probe = new Date(0);
  probe.setUTCHours(0, 0, 0, 0);
  probe.setUTCFullYear(year, month - 1, day);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    throw new RangeError(`Invalid calendar date "${localDate}"`);
  }
  return probe.getTime() / MS_PER_DAY;
}

function formatUtcDayNumber(dayNumber: number): string {
  const date = new Date(dayNumber * MS_PER_DAY);
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year) || year < MIN_YEAR || year > MAX_YEAR) {
    throw new RangeError('Date is outside the supported range 0000-01-01..9999-12-31');
  }
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${String(year).padStart(4, '0')}-${month}-${day}`;
}

/**
 * Civil calendar date (YYYY-MM-DD) of an instant in the given IANA time zone.
 *
 * @example localDateOf(new Date('2026-12-16T16:00:00Z'), 'Asia/Shanghai') === '2026-12-17'
 */
export function localDateOf(date: Date, timeZone: string): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new RangeError('localDateOf: date must be a valid Date instance');
  }
  let year: string | undefined;
  let month: string | undefined;
  let day: string | undefined;
  for (const part of getFormatter(timeZone).formatToParts(date)) {
    if (part.type === 'year') year = part.value;
    else if (part.type === 'month') month = part.value;
    else if (part.type === 'day') day = part.value;
  }
  if (year === undefined || month === undefined || day === undefined) {
    throw new RangeError('localDateOf: could not format date parts');
  }
  return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/**
 * Adds a whole number of calendar days to a YYYY-MM-DD date.
 * `days` may be negative. Month, year and leap-year boundaries are handled
 * with UTC calendar arithmetic.
 */
export function addDays(date: string, days: number): string {
  if (!Number.isInteger(days)) {
    throw new RangeError(`addDays: days must be an integer, received ${days}`);
  }
  return formatUtcDayNumber(utcDayNumber(date) + days);
}

/**
 * Whole calendar days between two YYYY-MM-DD dates: a - b.
 * Positive when `a` is later than `b`; negative when `a` is earlier.
 */
export function diffDays(a: string, b: string): number {
  return utcDayNumber(a) - utcDayNumber(b);
}
