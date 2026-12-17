import type { DB } from '../db/client.ts';
import type { ActiveSessionRef, HomeData, HomeStats } from '../lib/api-types.ts';
import type { SessionKind, SessionPhase, UserRow, WordStatus } from '../lib/rows.ts';
import { todayFor } from '../lib/time.ts';
import { expireStaleAntiSessions, getAntiToday } from './anti.ts';
import { getAccessibleBankApi } from './users.ts';

export function getHomeData(db: DB, user: UserRow, bankId: number, now: Date): HomeData {
  const today = todayFor(user.timezone, now);
  const nowIso = now.toISOString();
  // Access control: official banks are shared, custom banks only for their owner.
  const bank = getAccessibleBankApi(db, user.id, bankId);

  expireStaleAntiSessions(db, user.id, bankId, today, nowIso);

  const countRows = db.prepare(
    `SELECT status AS status, COUNT(*) AS c FROM user_words WHERE user_id = ? AND bank_id = ? GROUP BY status`,
  ).all(user.id, bankId) as Array<{ status: WordStatus; c: number }>;
  const byStatus: Record<WordStatus, number> = { known: 0, to_learn: 0, learning: 0, learned: 0 };
  for (const row of countRows) {
    if (row.status in byStatus) byStatus[row.status] = Number(row.c);
  }
  const known = byStatus.known;
  const toLearn = byStatus.to_learn;
  const learning = byStatus.learning;
  const learned = byStatus.learned;
  const total = bank.wordCount;
  const unseen = Math.max(0, total - known - toLearn - learning - learned);
  const inLearning = learning + learned;
  const learnedTotal = known + inLearning;
  const remaining = unseen + toLearn;
  const todayLearnedRow = db.prepare(
    `SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND bank_id = ? AND learned_on = ? AND status IN ('learning','learned')`,
  ).get(user.id, bankId, today) as { c: number };
  const stats: HomeStats = {
    total, known, toLearn, learning, learned, unseen, inLearning, learnedTotal, remaining,
    todayLearned: Number(todayLearnedRow.c),
  };

  const activeRows = db.prepare(
    `SELECT id AS id, kind AS kind, phase AS phase FROM study_sessions WHERE user_id = ? AND bank_id = ? AND status = 'active'`,
  ).all(user.id, bankId) as Array<{ id: number; kind: SessionKind; phase: SessionPhase }>;
  const activeSessions: { learn: ActiveSessionRef | null; review: ActiveSessionRef | null; anti: ActiveSessionRef | null } = {
    learn: null,
    review: null,
    anti: null,
  };
  for (const row of activeRows) {
    if (row.kind === 'learn' || row.kind === 'review' || row.kind === 'anti') {
      activeSessions[row.kind] = { id: row.id, phase: row.phase };
    }
  }

  const mCountRow = db.prepare(
    `SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND bank_id = ? AND status = 'learned' AND learned_on = ?`,
  ).get(user.id, bankId, today) as { c: number };
  const pCountRow = db.prepare(
    `SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND bank_id = ? AND status IN ('learning','learned') AND learned_on IS NOT NULL AND learned_on < ?`,
  ).get(user.id, bankId, today) as { c: number };
  const mCount = Number(mCountRow.c);
  const pCount = Number(pCountRow.c);

  const anti = getAntiToday(db, user.id, bankId, today, nowIso);
  return {
    bank,
    stats,
    activeSessions,
    reviewPool: { mCount, pCount, total: mCount + pCount },
    anti,
    today,
  };
}
