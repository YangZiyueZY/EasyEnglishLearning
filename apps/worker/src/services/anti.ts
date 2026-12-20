import { addDays, diffDays } from '@easily/shared';
import type { Db } from '../db.ts';
import { rowChanges } from '../db.ts';
import type { AntiToday, CalendarData, CalendarDay, SessionReport } from '../api-types.ts';

export interface AntiDayRow {
  id: number;
  result: 'known' | 'forgot';
  answered_at: string;
  headword: string;
  meaning_zh: string;
  rank: number;
}

export interface AntiDaySummary {
  total: number;
  known: number;
  forgotten: number;
  accuracy: number;
  forgottenWords: Array<{ id: number; headword: string; meaningZh: string }>;
}

/** Day-rollover lazy cleanup: unfinished anti sessions from earlier days are abandoned silently. */
export async function expireStaleAntiSessions(db: Db, userId: number, bankId: number, today: string, nowIso: string): Promise<number> {
  const result = await db.run(
    `UPDATE study_sessions SET status = 'abandoned', updated_at = ?
     WHERE user_id = ? AND bank_id = ? AND kind = 'anti' AND status = 'active' AND local_date != ?`,
    [nowIso, userId, bankId, today],
  );
  return rowChanges(result);
}

export async function getActiveAntiSessionToday(db: Db, userId: number, bankId: number, today: string): Promise<{ id: number; phase: string } | null> {
  return await db.first<{ id: number; phase: string }>(
    `SELECT id AS id, phase AS phase FROM study_sessions
     WHERE user_id = ? AND bank_id = ? AND kind = 'anti' AND status = 'active' AND local_date = ?
     ORDER BY id DESC LIMIT 1`,
    [userId, bankId, today],
  );
}

export async function getDueWordCounts(db: Db, userId: number, bankId: number, today: string): Promise<{ dueCount: number; overdueCount: number }> {
  const due = await db.first<{ c: number }>(
    `SELECT COUNT(DISTINCT o.word_id) AS c
     FROM anti_occurrences o
     JOIN user_words uw ON uw.user_id = o.user_id AND uw.word_id = o.word_id AND uw.bank_id = o.bank_id
     WHERE o.user_id = ? AND o.bank_id = ? AND o.status = 'pending' AND o.due_on <= ? AND uw.status = 'learned'`,
    [userId, bankId, today],
  );
  const overdue = await db.first<{ c: number }>(
    `SELECT COUNT(DISTINCT o.word_id) AS c
     FROM anti_occurrences o
     JOIN user_words uw ON uw.user_id = o.user_id AND uw.word_id = o.word_id AND uw.bank_id = o.bank_id
     WHERE o.user_id = ? AND o.bank_id = ? AND o.status = 'pending' AND o.due_on < ? AND uw.status = 'learned'`,
    [userId, bankId, today],
  );
  return { dueCount: Number(due?.c ?? 0), overdueCount: Number(overdue?.c ?? 0) };
}

export async function getDueWordIds(db: Db, userId: number, bankId: number, today: string): Promise<number[]> {
  const rows = await db.all<{ id: number; rank: number }>(
    `SELECT DISTINCT w.id AS id, w.rank AS rank
     FROM anti_occurrences o
     JOIN user_words uw ON uw.user_id = o.user_id AND uw.word_id = o.word_id AND uw.bank_id = o.bank_id
     JOIN words w ON w.id = o.word_id AND w.bank_id = o.bank_id
     WHERE o.user_id = ? AND o.bank_id = ? AND o.status = 'pending' AND o.due_on <= ? AND uw.status = 'learned'
     ORDER BY w.rank ASC, w.id ASC`,
    [userId, bankId, today],
  );
  return rows.map((row) => Number(row.id));
}

export async function countTodayAntiAnswers(db: Db, userId: number, bankId: number, localDate: string): Promise<number> {
  const row = await db.first<{ c: number }>(
    'SELECT COUNT(*) AS c FROM anti_day_answers WHERE user_id = ? AND bank_id = ? AND local_date = ?',
    [userId, bankId, localDate],
  );
  return Number(row?.c ?? 0);
}

export async function getAntiDayRows(db: Db, userId: number, bankId: number, localDate: string): Promise<AntiDayRow[]> {
  return await db.all<AntiDayRow>(
    `SELECT a.word_id AS id, a.result AS result, a.answered_at AS answered_at, w.headword AS headword,
            w.meaning_zh AS meaning_zh, w.rank AS rank
     FROM anti_day_answers a JOIN words w ON w.id = a.word_id
     WHERE a.user_id = ? AND a.bank_id = ? AND a.local_date = ?
     ORDER BY w.rank ASC, w.id ASC`,
    [userId, bankId, localDate],
  );
}

export function summarizeAntiDay(rows: AntiDayRow[]): AntiDaySummary {
  const total = rows.length;
  const known = rows.reduce((count, row) => count + (row.result === 'known' ? 1 : 0), 0);
  const forgottenRows = rows.filter((row) => row.result === 'forgot');
  return {
    total,
    known,
    forgotten: total - known,
    accuracy: total > 0 ? known / total : 0,
    forgottenWords: forgottenRows.map((row) => ({ id: Number(row.id), headword: row.headword, meaningZh: row.meaning_zh })),
  };
}

/** Daily cumulative report (across all anti sessions of the local day). */
export async function buildTodayReport(db: Db, userId: number, bankId: number, today: string): Promise<SessionReport | null> {
  const rows = await getAntiDayRows(db, userId, bankId, today);
  if (rows.length === 0) return null;
  const summary = summarizeAntiDay(rows);
  let completedAt = rows[0]!.answered_at;
  for (const row of rows) {
    if (row.answered_at > completedAt) completedAt = row.answered_at;
  }
  const { dueCount } = await getDueWordCounts(db, userId, bankId, today);
  return {
    kind: 'anti',
    total: summary.total,
    known: summary.known,
    forgotten: summary.forgotten,
    accuracy: summary.accuracy,
    forgottenWords: summary.forgottenWords,
    sessionTotal: null,
    sessionKnown: null,
    remainingDue: dueCount,
    completedAt,
  };
}

/**
 * Anti-forgetting status for the account-local day. Has a lazy write (expiring
 * yesterday's unfinished sessions), so callers must pass a primary/write session.
 */
export async function getAntiToday(db: Db, userId: number, bankId: number, today: string, nowIso: string): Promise<AntiToday> {
  await expireStaleAntiSessions(db, userId, bankId, today, nowIso);
  const active = await getActiveAntiSessionToday(db, userId, bankId, today);
  const { dueCount, overdueCount } = await getDueWordCounts(db, userId, bankId, today);
  const hasAnswers = (await countTodayAntiAnswers(db, userId, bankId, today)) > 0;
  const todayReport = hasAnswers ? await buildTodayReport(db, userId, bankId, today) : null;
  let status: AntiToday['status'];
  if (active) status = 'in_progress';
  else if (dueCount > 0) status = 'available';
  else if (hasAnswers) status = 'done';
  else status = 'none';
  return {
    localDate: today,
    status,
    dueCount,
    overdueCount,
    activeSessionId: active ? Number(active.id) : null,
    todayReport,
  };
}

export async function getCalendar(db: Db, userId: number, bankId: number, from: string, to: string, today: string): Promise<CalendarData> {
  const occRows = await db.all<{ due_on: string; due_count: number; done_count: number; late_count: number }>(
    `SELECT due_on AS due_on, COUNT(DISTINCT word_id) AS due_count,
            COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done_count,
            COALESCE(SUM(CASE WHEN status = 'done' AND resolved_on > due_on THEN 1 ELSE 0 END), 0) AS late_count
     FROM anti_occurrences
     WHERE user_id = ? AND bank_id = ? AND due_on BETWEEN ? AND ?
     GROUP BY due_on`,
    [userId, bankId, from, to],
  );
  const answerRows = await db.all<{ local_date: string; c: number }>(
    `SELECT local_date AS local_date, COUNT(*) AS c FROM anti_day_answers
     WHERE user_id = ? AND bank_id = ? AND local_date BETWEEN ? AND ? GROUP BY local_date`,
    [userId, bankId, from, to],
  );
  const occByDate = new Map(occRows.map((row) => [row.due_on, row]));
  const answersByDate = new Map(answerRows.map((row) => [row.local_date, Number(row.c)]));

  const days: CalendarDay[] = [];
  let date = from;
  // Guard against pathological input; callers validate the 62-day limit.
  for (let guard = 0; guard < 400 && date <= to; guard += 1) {
    const occ = occByDate.get(date);
    const dueCount = occ ? Number(occ.due_count) : 0;
    const doneCount = occ ? Number(occ.done_count) : 0;
    const lateCount = occ ? Number(occ.late_count) : 0;
    const answeredCount = answersByDate.get(date) ?? 0;
    const pendingCount = Math.max(0, dueCount - doneCount);
    let state: CalendarDay['state'];
    if (dueCount === 0 && answeredCount === 0) {
      state = 'none';
    } else if (date > today) {
      state = 'planned';
    } else if (pendingCount > 0) {
      state = date === today ? 'today' : 'overdue';
    } else if (lateCount > 0) {
      state = 'makeup';
    } else {
      state = 'done';
    }
    days.push({ date, dueCount, doneCount, pendingCount, answeredCount, lateCount, state });
    if (date === to) break;
    date = addDays(date, 1);
  }
  return { today, from, to, days };
}

export function validateCalendarRange(from: string, to: string): void {
  // Throws RangeError for invalid calendar dates; callers pre-validate with isValidDateString.
  diffDays(to, from);
}
