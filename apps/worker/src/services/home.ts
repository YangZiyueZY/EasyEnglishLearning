import type { Db } from '../db.ts';
import type { ActiveSessionRef, HomeData, HomeStats } from '../api-types.ts';
import type { SessionKind, SessionPhase, UserRow, WordStatus } from '../types.ts';
import { todayFor } from '../lib/time.ts';
import { bankWordCount, getAccessibleBank, mapBank } from './bankAccess.ts';
import { expireStaleAntiSessions, getAntiToday } from './anti.ts';

/**
 * Home dashboard. Expires stale anti sessions, so callers must pass a write
 * (primary-anchored) session and the response must stay no-store.
 */
export async function getHomeData(db: Db, user: UserRow, bankId: number, now: Date): Promise<HomeData> {
  const today = todayFor(user.timezone, now);
  const nowIso = now.toISOString();
  // Access control: official banks are shared, custom banks only for their owner.
  const bankRow = await getAccessibleBank(db, user.id, bankId);
  const bank = mapBank(bankRow, await bankWordCount(db, bankId));

  await expireStaleAntiSessions(db, user.id, bankId, today, nowIso);

  const countRows = await db.all<{ status: WordStatus; c: number }>(
    `SELECT status AS status, COUNT(*) AS c FROM user_words WHERE user_id = ? AND bank_id = ? GROUP BY status`,
    [user.id, bankId],
  );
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
  const todayLearnedRow = await db.first<{ c: number }>(
    `SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND bank_id = ? AND learned_on = ? AND status IN ('learning','learned')`,
    [user.id, bankId, today],
  );
  const stats: HomeStats = {
    total, known, toLearn, learning, learned, unseen, inLearning, learnedTotal, remaining,
    todayLearned: Number(todayLearnedRow?.c ?? 0),
  };

  const activeRows = await db.all<{ id: number; kind: SessionKind; phase: SessionPhase }>(
    `SELECT id AS id, kind AS kind, phase AS phase FROM study_sessions WHERE user_id = ? AND bank_id = ? AND status = 'active'`,
    [user.id, bankId],
  );
  const activeSessions: { learn: ActiveSessionRef | null; review: ActiveSessionRef | null; anti: ActiveSessionRef | null } = {
    learn: null,
    review: null,
    anti: null,
  };
  for (const row of activeRows) {
    if (row.kind === 'learn' || row.kind === 'review' || row.kind === 'anti') {
      activeSessions[row.kind] = { id: Number(row.id), phase: row.phase };
    }
  }

  const mCountRow = await db.first<{ c: number }>(
    `SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND bank_id = ? AND status = 'learned' AND learned_on = ?`,
    [user.id, bankId, today],
  );
  const pCountRow = await db.first<{ c: number }>(
    `SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND bank_id = ? AND status IN ('learning','learned') AND learned_on IS NOT NULL AND learned_on < ?`,
    [user.id, bankId, today],
  );
  const mCount = Number(mCountRow?.c ?? 0);
  const pCount = Number(pCountRow?.c ?? 0);

  const anti = await getAntiToday(db, user.id, bankId, today, nowIso);
  return {
    bank,
    stats,
    activeSessions,
    reviewPool: { mCount, pCount, total: mCount + pCount },
    anti,
    today,
  };
}
