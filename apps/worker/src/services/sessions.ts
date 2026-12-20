import { antiOccurrencePlan, selectReviewWords } from '@easily/shared';
import type { Db, SqlStatement } from '../db.ts';
import { lastInsertId, rowChanges } from '../db.ts';
import { appError } from '../errors.ts';
import {
  mapWord, type SessionKind, type SessionResult, type SessionWordSource, type StudySessionRow, type UserRow, type WordStatus,
} from '../types.ts';
import type {
  AnswerResponse, CreateSessionResponse, HeardResponse, ScreenResponse, ScreeningItem, ScreeningStats, ScreeningStep,
  SessionReport, SessionSnapshot, SessionWordApi, SessionWordStats, UndoResponse,
} from '../api-types.ts';
import { todayFor } from '../lib/time.ts';
import { getAccessibleBank } from './bankAccess.ts';
import {
  expireStaleAntiSessions, getActiveAntiSessionToday, getAntiDayRows, getDueWordCounts, getDueWordIds, summarizeAntiDay,
} from './anti.ts';

const SCREENING_LIMIT = 45;
const GROUP_SIZE = 5;
/** Chunk size for the learn-completion fan-out (2 user_word statements + 1 cycle + 6 occurrences per word). */
const LEARN_COMPLETE_CHUNK = 8;
const MAX_CAS_ATTEMPTS = 4;

interface SessionWordJoinedRow {
  id: number;
  headword: string;
  phonetic_us: string | null;
  phonetic_uk: string | null;
  meaning_zh: string;
  pos: string | null;
  rank: number;
  source: string;
  group_no: number | null;
  position: number;
  heard_at: string | null;
  result: string | null;
  answered_at: string | null;
  answered_on: string | null;
  weight: number | null;
}

interface ScreeningJoinedRow {
  id: number;
  headword: string;
  phonetic_us: string | null;
  phonetic_uk: string | null;
  meaning_zh: string;
  pos: string | null;
  rank: number;
  decision: string | null;
}

function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /UNIQUE constraint failed/i.test(message);
}

function parseReport(json: string | null): SessionReport | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as SessionReport;
  } catch {
    return null;
  }
}

export async function getSessionById(db: Db, sessionId: number): Promise<StudySessionRow | null> {
  return await db.first<StudySessionRow>('SELECT * FROM study_sessions WHERE id = ?', [sessionId]);
}

async function getOwnedSession(db: Db, sessionId: number, user: UserRow): Promise<StudySessionRow> {
  const session = await getSessionById(db, sessionId);
  if (!session || Number(session.user_id) !== user.id) throw appError(404, 'NOT_FOUND', '会话不存在');
  // Sessions are user-owned; the bank must also be accessible to that user
  // (official banks are shared, custom banks are private to their owner).
  await getAccessibleBank(db, user.id, session.bank_id);
  return session;
}

async function getActiveSession(db: Db, userId: number, bankId: number, kind: SessionKind): Promise<StudySessionRow | null> {
  return await db.first<StudySessionRow>(
    `SELECT * FROM study_sessions WHERE user_id = ? AND bank_id = ? AND kind = ? AND status = 'active' ORDER BY id DESC LIMIT 1`,
    [userId, bankId, kind],
  );
}

function compareSessionWords(a: SessionWordJoinedRow, b: SessionWordJoinedRow): number {
  const ga = a.group_no ?? Number.MAX_SAFE_INTEGER;
  const gb = b.group_no ?? Number.MAX_SAFE_INTEGER;
  if (ga !== gb) return Number(ga) - Number(gb);
  if (a.position !== b.position) return Number(a.position) - Number(b.position);
  return Number(a.id) - Number(b.id);
}

async function loadSessionWords(db: Db, sessionId: number): Promise<SessionWordJoinedRow[]> {
  const rows = await db.all<SessionWordJoinedRow>(
    `SELECT w.id AS id, w.headword AS headword, w.phonetic_us AS phonetic_us, w.phonetic_uk AS phonetic_uk,
            w.meaning_zh AS meaning_zh, w.pos AS pos, w.rank AS rank,
            sw.source AS source, sw.group_no AS group_no, sw.position AS position,
            sw.heard_at AS heard_at, sw.result AS result, sw.answered_at AS answered_at,
            sw.answered_on AS answered_on, sw.weight AS weight
     FROM session_words sw JOIN words w ON w.id = sw.word_id
     WHERE sw.session_id = ?`,
    [sessionId],
  );
  rows.sort(compareSessionWords);
  return rows;
}

function computeWordStats(rows: SessionWordJoinedRow[]): SessionWordStats {
  let answered = 0;
  let known = 0;
  let forgotten = 0;
  for (const row of rows) {
    if (row.result === 'known') {
      answered += 1;
      known += 1;
    } else if (row.result === 'forgot') {
      answered += 1;
      forgotten += 1;
    }
  }
  return { total: rows.length, answered, known, forgotten };
}

async function getScreeningStats(db: Db, session: StudySessionRow, userId: number): Promise<ScreeningStats> {
  const counts = await db.all<{ decision: 'known' | 'unknown'; c: number }>(
    `SELECT decision AS decision, COUNT(*) AS c FROM session_filter_steps WHERE session_id = ? AND undone_at IS NULL GROUP BY decision`,
    [session.id],
  );
  let known = 0;
  let unknown = 0;
  for (const row of counts) {
    if (row.decision === 'known') known = Number(row.c);
    else if (row.decision === 'unknown') unknown = Number(row.c);
  }
  const last = await db.first<{ m: number | null }>(
    `SELECT MAX(step_no) AS m FROM session_filter_steps WHERE session_id = ? AND undone_at IS NULL`,
    [session.id],
  );
  const remaining = await db.first<{ c: number }>(
    `SELECT COUNT(*) AS c FROM words w WHERE w.bank_id = ?
     AND NOT EXISTS (SELECT 1 FROM user_words uw WHERE uw.user_id = ? AND uw.word_id = w.id)`,
    [session.bank_id, userId],
  );
  const lastStepNo = last?.m === null || last?.m === undefined ? null : Number(last.m);
  return {
    known,
    unknown,
    limit: 45,
    remainingUnseen: Number(remaining?.c ?? 0),
    canUndo: lastStepNo !== null,
    lastStepNo,
  };
}

async function loadScreeningItems(db: Db, session: StudySessionRow): Promise<ScreeningItem[]> {
  const rows = await db.all<ScreeningJoinedRow>(
    `SELECT w.id AS id, w.headword AS headword, w.phonetic_us AS phonetic_us, w.phonetic_uk AS phonetic_uk,
            w.meaning_zh AS meaning_zh, w.pos AS pos, w.rank AS rank, fs.decision AS decision
     FROM words w
     LEFT JOIN session_filter_steps fs
       ON fs.session_id = ? AND fs.word_id = w.id AND fs.undone_at IS NULL
     WHERE w.bank_id = ?
       AND (fs.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM user_words uw WHERE uw.user_id = ? AND uw.word_id = w.id))
     ORDER BY w.rank ASC, w.id ASC`,
    [session.id, session.bank_id, session.user_id],
  );
  return rows.map((row) => ({
    id: Number(row.id),
    headword: row.headword,
    phoneticUs: row.phonetic_us,
    phoneticUk: row.phonetic_uk,
    meaningZh: row.meaning_zh,
    pos: row.pos,
    decision: row.decision === 'known' || row.decision === 'unknown' ? row.decision : null,
  }));
}

export async function buildSnapshot(db: Db, session: StudySessionRow): Promise<SessionSnapshot> {
  const bankRow = await db.first<{ title: string }>('SELECT title FROM banks WHERE id = ?', [session.bank_id]);
  const base = {
    id: Number(session.id),
    bankId: Number(session.bank_id),
    bankTitle: bankRow?.title ?? '',
    kind: session.kind,
    phase: session.phase,
    status: session.status,
    localDate: session.local_date,
    revision: Number(session.revision),
    createdAt: session.created_at,
    updatedAt: session.updated_at,
  };
  if (session.phase === 'screening') {
    return {
      ...base,
      screening: { items: await loadScreeningItems(db, session), stats: await getScreeningStats(db, session, Number(session.user_id)) },
      words: [],
      groups: [],
      stats: null,
      report: null,
    };
  }
  const rows = await loadSessionWords(db, session.id);
  const words: SessionWordApi[] = rows.map((row) => ({
    ...mapWord(row),
    heard: row.heard_at !== null && row.heard_at !== undefined,
    answer: row.result === 'known' || row.result === 'forgot' ? (row.result as SessionResult) : null,
    answeredAt: row.answered_at ?? null,
    source: row.source as SessionWordSource,
    groupNo: row.group_no === null || row.group_no === undefined ? null : Number(row.group_no),
    position: Number(row.position),
    weight: row.weight === null || row.weight === undefined ? null : Number(row.weight),
  }));
  let groups: Array<{ groupNo: number; wordIds: number[] }> = [];
  if (session.phase === 'recognizing') {
    const grouped = new Map<number, Array<{ wordId: number; position: number }>>();
    for (const row of rows) {
      if (row.group_no === null || row.group_no === undefined) continue;
      const key = Number(row.group_no);
      const list = grouped.get(key) ?? [];
      list.push({ wordId: Number(row.id), position: Number(row.position) });
      grouped.set(key, list);
    }
    groups = [...grouped.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([groupNo, list]) => ({
        groupNo,
        wordIds: list.sort((a, b) => a.position - b.position || a.wordId - b.wordId).map((item) => item.wordId),
      }));
  }
  const stats = computeWordStats(rows);
  const report = session.status === 'completed' && session.summary_json ? parseReport(session.summary_json) : null;
  return { ...base, screening: null, words, groups, stats, report };
}

async function createLearnSession(db: Db, user: UserRow, bankId: number, today: string, nowIso: string): Promise<CreateSessionResponse> {
  const active = await getActiveSession(db, user.id, bankId, 'learn');
  if (active) return { sessionId: Number(active.id), created: false };
  const unseen = await db.first<{ c: number }>(
    `SELECT COUNT(*) AS c FROM words w WHERE w.bank_id = ? AND NOT EXISTS (SELECT 1 FROM user_words uw WHERE uw.user_id = ? AND uw.word_id = w.id)`,
    [bankId, user.id],
  );
  if (Number(unseen?.c ?? 0) === 0) throw appError(409, 'NO_UNSEEN_WORDS');
  try {
    const info = await db.run(
      `INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, revision, created_at, updated_at)
       VALUES (?, ?, 'learn', 'screening', 'active', ?, ?, 1, ?, ?)`,
      [user.id, bankId, today, user.timezone, nowIso, nowIso],
    );
    return { sessionId: lastInsertId(info), created: true };
  } catch (error) {
    // The partial unique index uq_study_sessions_active arbitrates concurrent creates.
    if (isUniqueViolation(error)) {
      const again = await getActiveSession(db, user.id, bankId, 'learn');
      if (again) return { sessionId: Number(again.id), created: false };
    }
    throw error;
  }
}

async function createReviewSession(db: Db, user: UserRow, bankId: number, today: string, nowIso: string): Promise<CreateSessionResponse> {
  const activeLearn = await getActiveSession(db, user.id, bankId, 'learn');
  if (activeLearn) throw appError(409, 'LEARN_FLOW_INCOMPLETE');
  const activeReview = await getActiveSession(db, user.id, bankId, 'review');
  if (activeReview) return { sessionId: Number(activeReview.id), created: false };
  const mRows = await db.all<{ word_id: number }>(
    `SELECT uw.word_id AS word_id FROM user_words uw JOIN words w ON w.id = uw.word_id
     WHERE uw.user_id = ? AND uw.bank_id = ? AND uw.status = 'learned' AND uw.learned_on = ?
     ORDER BY w.rank ASC, w.id ASC`,
    [user.id, bankId, today],
  );
  const pRows = await db.all<{ word_id: number; learned_on: string }>(
    `SELECT uw.word_id AS word_id, uw.learned_on AS learned_on FROM user_words uw
     WHERE uw.user_id = ? AND uw.bank_id = ? AND uw.status IN ('learning','learned')
       AND uw.learned_on IS NOT NULL AND uw.learned_on < ? ORDER BY uw.word_id ASC`,
    [user.id, bankId, today],
  );
  if (mRows.length + pRows.length === 0) throw appError(409, 'EMPTY_REVIEW_POOL');
  const selection = selectReviewWords({
    mandatoryIds: mRows.map((row) => Number(row.word_id)),
    candidates: pRows.map((row) => ({ wordId: Number(row.word_id), learnedOn: row.learned_on })),
    today,
  });
  // Insert the session and its words in one D1 batch. The partial unique index
  // arbitrates concurrent creates; if it fires the whole batch rolls back.
  const sessionSelect = `SELECT s.id FROM study_sessions s WHERE s.user_id = ? AND s.bank_id = ? AND s.kind = 'review' AND s.status = 'active'`;
  const statements: SqlStatement[] = [
    {
      sql: `INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, revision, created_at, updated_at)
            VALUES (?, ?, 'review', 'reviewing', 'active', ?, ?, 1, ?, ?)`,
      params: [user.id, bankId, today, user.timezone, nowIso, nowIso],
    },
  ];
  let position = 0;
  for (const wordId of selection.mIds) {
    statements.push({
      sql: `INSERT INTO session_words (session_id, word_id, source, group_no, position, heard_at, result, answered_at, answered_on, weight)
            SELECT (${sessionSelect}), ?, 'today', NULL, ?, NULL, NULL, NULL, NULL, NULL`,
      params: [user.id, bankId, wordId, position],
    });
    position += 1;
  }
  for (const item of selection.selected) {
    statements.push({
      sql: `INSERT INTO session_words (session_id, word_id, source, group_no, position, heard_at, result, answered_at, answered_on, weight)
            SELECT (${sessionSelect}), ?, 'weighted', NULL, ?, NULL, NULL, NULL, NULL, ?`,
      params: [user.id, bankId, item.wordId, position, item.weight],
    });
    position += 1;
  }
  try {
    await db.batch(statements);
  } catch (error) {
    if (isUniqueViolation(error)) {
      const again = await getActiveSession(db, user.id, bankId, 'review');
      if (again) return { sessionId: Number(again.id), created: false };
    }
    throw error;
  }
  const created = await getActiveSession(db, user.id, bankId, 'review');
  if (!created) throw new Error('review session insert did not persist');
  return { sessionId: Number(created.id), created: true };
}

async function createAntiSession(db: Db, user: UserRow, bankId: number, today: string, nowIso: string): Promise<CreateSessionResponse> {
  await expireStaleAntiSessions(db, user.id, bankId, today, nowIso);
  const activeAnti = await getActiveAntiSessionToday(db, user.id, bankId, today);
  if (activeAnti) return { sessionId: Number(activeAnti.id), created: false };
  const dueIds = await getDueWordIds(db, user.id, bankId, today);
  if (dueIds.length === 0) throw appError(409, 'NO_DUE_WORDS');
  const sessionSelect = `SELECT s.id FROM study_sessions s WHERE s.user_id = ? AND s.bank_id = ? AND s.kind = 'anti' AND s.status = 'active' AND s.local_date = ?`;
  const statements: SqlStatement[] = [
    {
      sql: `INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, revision, created_at, updated_at)
            VALUES (?, ?, 'anti', 'anti_answering', 'active', ?, ?, 1, ?, ?)`,
      params: [user.id, bankId, today, user.timezone, nowIso, nowIso],
    },
  ];
  dueIds.forEach((wordId, index) => {
    statements.push({
      sql: `INSERT INTO session_words (session_id, word_id, source, group_no, position, heard_at, result, answered_at, answered_on, weight)
            SELECT (${sessionSelect}), ?, 'due', NULL, ?, NULL, NULL, NULL, NULL, NULL`,
      params: [user.id, bankId, today, wordId, index],
    });
  });
  try {
    await db.batch(statements);
  } catch (error) {
    if (isUniqueViolation(error)) {
      const again = await getActiveAntiSessionToday(db, user.id, bankId, today);
      if (again) return { sessionId: Number(again.id), created: false };
    }
    throw error;
  }
  const created = await getActiveAntiSessionToday(db, user.id, bankId, today);
  if (!created) throw new Error('anti session insert did not persist');
  return { sessionId: Number(created.id), created: true };
}

export async function createSession(db: Db, user: UserRow, bankId: number, kind: SessionKind, now: Date): Promise<CreateSessionResponse> {
  await getAccessibleBank(db, user.id, bankId);
  const today = todayFor(user.timezone, now);
  const nowIso = now.toISOString();
  if (kind === 'learn') return await createLearnSession(db, user, bankId, today, nowIso);
  if (kind === 'review') return await createReviewSession(db, user, bankId, today, nowIso);
  return await createAntiSession(db, user, bankId, today, nowIso);
}

/**
 * Add newly learned same-day (M) words to an active review session. Runs on a
 * write session. The revision bump and the inserts share one D1 batch and are
 * guarded by the same revision, so concurrent top-ups cannot double-apply.
 */
async function topUpReviewSession(
  db: Db, session: StudySessionRow, today: string, nowIso: string,
): Promise<{ addedIds: number[]; session: StudySessionRow }> {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const current = await getSessionById(db, session.id);
    if (!current || current.kind !== 'review' || current.status !== 'active' || current.local_date !== today) {
      return { addedIds: [], session: current ?? session };
    }
    const missing = await db.all<{ word_id: number }>(
      `SELECT uw.word_id AS word_id FROM user_words uw JOIN words w ON w.id = uw.word_id
       WHERE uw.user_id = ? AND uw.bank_id = ? AND uw.status = 'learned' AND uw.learned_on = ?
         AND NOT EXISTS (SELECT 1 FROM session_words sw WHERE sw.session_id = ? AND sw.word_id = uw.word_id)
       ORDER BY w.rank ASC, w.id ASC`,
      [current.user_id, current.bank_id, today, current.id],
    );
    if (missing.length === 0) return { addedIds: [], session: current };
    const rev = Number(current.revision);
    const nextRev = rev + 1;
    const statements: SqlStatement[] = [
      {
        sql: `UPDATE study_sessions SET revision = revision + 1, updated_at = ?
              WHERE id = ? AND revision = ? AND status = 'active' AND kind = 'review' AND local_date = ?
                AND EXISTS (SELECT 1 FROM user_words uw JOIN words w ON w.id = uw.word_id
                            WHERE uw.user_id = study_sessions.user_id AND uw.bank_id = study_sessions.bank_id
                              AND uw.status = 'learned' AND uw.learned_on = ?
                              AND NOT EXISTS (SELECT 1 FROM session_words sw WHERE sw.session_id = study_sessions.id AND sw.word_id = uw.word_id))`,
        params: [nowIso, current.id, rev, today, today],
      },
    ];
    for (const row of missing) {
      statements.push({
        sql: `INSERT OR IGNORE INTO session_words (session_id, word_id, source, group_no, position, heard_at, result, answered_at, answered_on, weight)
              SELECT ?, ?, 'today', NULL, (SELECT COALESCE(MAX(position), -1) + 1 FROM session_words WHERE session_id = ?), NULL, NULL, NULL, NULL, NULL
              WHERE EXISTS (SELECT 1 FROM study_sessions WHERE id = ? AND revision = ? AND status = 'active' AND kind = 'review' AND local_date = ?)
                AND NOT EXISTS (SELECT 1 FROM session_words WHERE session_id = ? AND word_id = ?)`,
        params: [current.id, row.word_id, current.id, current.id, nextRev, today, current.id, row.word_id],
      });
    }
    const results = await db.batch(statements);
    if (rowChanges(results[0]!) === 1) {
      const after = await getSessionById(db, current.id);
      return { addedIds: missing.map((row) => Number(row.word_id)), session: after ?? current };
    }
    // Revision changed or the session moved on: re-read and decide again.
  }
  const final = await getSessionById(db, session.id);
  return { addedIds: [], session: final ?? session };
}

export async function readSession(db: Db, user: UserRow, sessionId: number, now: Date): Promise<SessionSnapshot> {
  let session = await getOwnedSession(db, sessionId, user);
  const today = todayFor(user.timezone, now);
  const nowIso = now.toISOString();
  if (session.kind === 'anti' && session.status !== 'completed' && session.local_date !== today) {
    if (session.status === 'active') {
      await db.run(`UPDATE study_sessions SET status = 'abandoned', updated_at = ? WHERE id = ? AND status = 'active'`, [nowIso, session.id]);
    }
    throw appError(409, 'SESSION_EXPIRED');
  }
  if (session.kind === 'review' && session.status === 'active' && session.local_date === today) {
    await topUpReviewSession(db, session, today, nowIso);
    // Re-read so the snapshot carries the revision the top-up may have bumped.
    session = (await getSessionById(db, session.id)) ?? session;
  }
  return await buildSnapshot(db, session);
}

export async function screenWord(
  db: Db, user: UserRow, sessionId: number, wordId: number, decision: 'known' | 'unknown', now: Date,
): Promise<ScreenResponse> {
  const nowIso = now.toISOString();
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const session = await getOwnedSession(db, sessionId, user);
    if (session.status !== 'active' || session.phase !== 'screening') throw appError(409, 'INVALID_PHASE');
    const word = await db.first<{ id: number; bank_id: number }>('SELECT id, bank_id FROM words WHERE id = ?', [wordId]);
    if (!word || Number(word.bank_id) !== Number(session.bank_id)) throw appError(404, 'WORD_NOT_FOUND', '单词不存在或不属于当前词库');
    const existingStep = await db.first<{ id: number }>(
      'SELECT id FROM session_filter_steps WHERE session_id = ? AND word_id = ? AND undone_at IS NULL',
      [session.id, wordId],
    );
    const existingWord = await db.first<{ user_id: number }>('SELECT user_id FROM user_words WHERE user_id = ? AND word_id = ?', [user.id, wordId]);
    if (existingStep || existingWord) throw appError(409, 'ALREADY_DECIDED');
    const statsBefore = await getScreeningStats(db, session, user.id);
    if (statsBefore.unknown >= SCREENING_LIMIT) throw appError(422, 'SCREENING_FULL');
    const status = decision === 'known' ? 'known' : 'to_learn';
    const firstQueuedAt = decision === 'unknown' ? nowIso : null;
    // The 45-word limit, the per-word uniqueness and the step number are all
    // evaluated inside the serialized D1 batch, so concurrent screens cannot
    // overshoot the limit or reuse a step number. No revision CAS is needed:
    // a revision guard here would livelock under many simultaneous screens.
    let results;
    try {
      results = await db.batch([
        {
          sql: `INSERT INTO session_filter_steps (session_id, step_no, word_id, decision, created_at)
                SELECT ?, (SELECT COALESCE(MAX(step_no), 0) + 1 FROM session_filter_steps WHERE session_id = ?), ?, ?, ?
                WHERE EXISTS (SELECT 1 FROM study_sessions WHERE id = ? AND status = 'active' AND phase = 'screening')
                  AND (SELECT COUNT(*) FROM session_filter_steps WHERE session_id = ? AND undone_at IS NULL AND decision = 'unknown') < ?
                  AND NOT EXISTS (SELECT 1 FROM session_filter_steps WHERE session_id = ? AND word_id = ? AND undone_at IS NULL)
                  AND NOT EXISTS (SELECT 1 FROM user_words WHERE user_id = ? AND word_id = ?)`,
          params: [session.id, session.id, wordId, decision, nowIso, session.id, session.id, SCREENING_LIMIT, session.id, wordId, user.id, wordId],
        },
        {
          sql: `INSERT OR IGNORE INTO user_words (user_id, word_id, bank_id, status, first_queued_at, first_heard_at, learned_on, learned_at, created_at, updated_at)
                SELECT ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?
                WHERE EXISTS (SELECT 1 FROM session_filter_steps WHERE session_id = ? AND word_id = ? AND undone_at IS NULL AND created_at = ?)`,
          params: [user.id, wordId, session.bank_id, status, firstQueuedAt, nowIso, nowIso, session.id, wordId, nowIso],
        },
      ]);
    } catch (error) {
      if (isUniqueViolation(error)) continue;
      throw error;
    }
    if (rowChanges(results[0]!) === 1) {
      const inserted = await db.first<{ step_no: number }>(
        'SELECT step_no FROM session_filter_steps WHERE session_id = ? AND word_id = ? AND undone_at IS NULL AND created_at = ?',
        [session.id, wordId, nowIso],
      );
      // Revision is a change counter: bump it only after the step really landed.
      await db.run(
        `UPDATE study_sessions SET revision = revision + 1, updated_at = ? WHERE id = ? AND status = 'active' AND phase = 'screening'`,
        [nowIso, session.id],
      );
      return {
        step: { stepNo: Number(inserted?.step_no ?? 0), wordId, decision },
        stats: await getScreeningStats(db, session, user.id),
      };
    }
    // The guarded insert did not apply; re-read state to return the right error or retry.
  }
  throw appError(409, 'INVALID_PHASE');
}

export async function undoLastScreenStep(db: Db, user: UserRow, sessionId: number, now: Date): Promise<UndoResponse> {
  const nowIso = now.toISOString();
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const session = await getOwnedSession(db, sessionId, user);
    if (session.status !== 'active' || session.phase !== 'screening') throw appError(409, 'INVALID_PHASE');
    const step = await db.first<{ id: number; step_no: number; word_id: number; decision: 'known' | 'unknown' }>(
      'SELECT id, step_no, word_id, decision FROM session_filter_steps WHERE session_id = ? AND undone_at IS NULL ORDER BY step_no DESC LIMIT 1',
      [session.id],
    );
    if (!step) throw appError(409, 'NOTHING_TO_UNDO');
    const results = await db.batch([
      {
        sql: `UPDATE session_filter_steps SET undone_at = ? WHERE id = ? AND undone_at IS NULL
              AND EXISTS (SELECT 1 FROM study_sessions WHERE id = ? AND status = 'active' AND phase = 'screening')`,
        params: [nowIso, step.id, session.id],
      },
      {
        sql: `DELETE FROM user_words WHERE user_id = ? AND word_id = ?
              AND EXISTS (SELECT 1 FROM session_filter_steps WHERE id = ? AND undone_at = ?)
              AND NOT EXISTS (SELECT 1 FROM session_filter_steps WHERE session_id = ? AND word_id = ? AND undone_at IS NULL)`,
        params: [user.id, step.word_id, step.id, nowIso, session.id, step.word_id],
      },
    ]);
    if (rowChanges(results[0]!) === 1) {
      await db.run(
        `UPDATE study_sessions SET revision = revision + 1, updated_at = ? WHERE id = ? AND status = 'active' AND phase = 'screening'`,
        [nowIso, session.id],
      );
      return {
        undoneStep: { stepNo: Number(step.step_no), wordId: Number(step.word_id), decision: step.decision },
        stats: await getScreeningStats(db, session, user.id),
      };
    }
  }
  throw appError(409, 'NOTHING_TO_UNDO');
}

export async function startRecognize(db: Db, user: UserRow, sessionId: number, now: Date): Promise<SessionSnapshot> {
  const nowIso = now.toISOString();
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const session = await getOwnedSession(db, sessionId, user);
    if (session.status === 'active' && session.phase === 'recognizing') return await buildSnapshot(db, session);
    if (session.status !== 'active' || session.phase !== 'screening') throw appError(409, 'INVALID_PHASE');
    const steps = await db.all<{ word_id: number }>(
      `SELECT word_id FROM session_filter_steps WHERE session_id = ? AND undone_at IS NULL AND decision = 'unknown' ORDER BY step_no ASC`,
      [session.id],
    );
    if (steps.length === 0) throw appError(409, 'NOTHING_TO_LEARN');
    let results;
    try {
      results = await db.batch([
        {
          sql: `INSERT OR IGNORE INTO session_words (session_id, word_id, source, group_no, position, heard_at, result, answered_at, answered_on, weight)
                SELECT ?, word_id, 'screened_unknown',
                       CAST((ROW_NUMBER() OVER (ORDER BY step_no) - 1) / ? AS INTEGER),
                       CAST((ROW_NUMBER() OVER (ORDER BY step_no) - 1) % ? AS INTEGER),
                       NULL, NULL, NULL, NULL, NULL
                FROM session_filter_steps
                WHERE session_id = ? AND undone_at IS NULL AND decision = 'unknown'
                  AND EXISTS (SELECT 1 FROM study_sessions WHERE id = ? AND status = 'active' AND phase = 'screening')`,
          params: [session.id, GROUP_SIZE, GROUP_SIZE, session.id, session.id],
        },
        {
          sql: `UPDATE study_sessions SET phase = 'recognizing', revision = revision + 1, updated_at = ?
                WHERE id = ? AND status = 'active' AND phase = 'screening'
                  AND EXISTS (SELECT 1 FROM session_words WHERE session_id = ? AND source = 'screened_unknown')`,
          params: [nowIso, session.id, session.id],
        },
      ]);
    } catch (error) {
      if (isUniqueViolation(error)) continue;
      throw error;
    }
    if (rowChanges(results[1]!) === 1) {
      const updated = await getSessionById(db, session.id);
      if (updated) return await buildSnapshot(db, updated);
    }
  }
  throw appError(409, 'INVALID_PHASE');
}

export async function markHeard(db: Db, user: UserRow, sessionId: number, wordId: number, now: Date): Promise<HeardResponse> {
  const today = todayFor(user.timezone, now);
  const nowIso = now.toISOString();
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const session = await getOwnedSession(db, sessionId, user);
    if (session.status !== 'active' || session.phase !== 'recognizing') throw appError(409, 'INVALID_PHASE');
    const sw = await db.first<{ heard_at: string | null }>('SELECT heard_at FROM session_words WHERE session_id = ? AND word_id = ?', [session.id, wordId]);
    if (!sw) throw appError(404, 'WORD_NOT_IN_SESSION');
    const before = await db.first<{ status: WordStatus; learned_on: string | null }>(
      'SELECT status, learned_on FROM user_words WHERE user_id = ? AND word_id = ?',
      [user.id, wordId],
    );
    if (sw.heard_at !== null && sw.heard_at !== undefined) {
      return { wordId, heard: true, learnedOn: before?.learned_on ?? null };
    }
    const heardGuard = `EXISTS (SELECT 1 FROM session_words WHERE session_id = ? AND word_id = ? AND heard_at = ?)`;
    const heardGuardParams = [session.id, wordId, nowIso];
    const statements: SqlStatement[] = [
      {
        sql: `UPDATE session_words SET heard_at = ? WHERE session_id = ? AND word_id = ? AND heard_at IS NULL
              AND EXISTS (SELECT 1 FROM study_sessions WHERE id = ? AND status = 'active' AND phase = 'recognizing')`,
        params: [nowIso, session.id, wordId, session.id],
      },
    ];
    if (!before) {
      statements.push({
        sql: `INSERT OR IGNORE INTO user_words (user_id, word_id, bank_id, status, first_queued_at, first_heard_at, learned_on, learned_at, created_at, updated_at)
              SELECT ?, ?, ?, 'learning', NULL, ?, ?, NULL, ?, ? WHERE ${heardGuard}`,
        params: [user.id, wordId, session.bank_id, nowIso, today, nowIso, nowIso, ...heardGuardParams],
      });
    } else if (before.status === 'to_learn' || before.status === 'learning') {
      statements.push({
        sql: `UPDATE user_words SET
                status = CASE WHEN status = 'to_learn' THEN 'learning' ELSE status END,
                first_heard_at = COALESCE(first_heard_at, ?),
                learned_on = COALESCE(learned_on, ?),
                learned_at = CASE WHEN status = 'to_learn' THEN NULL ELSE learned_at END,
                updated_at = ?
              WHERE user_id = ? AND word_id = ? AND status IN ('to_learn','learning') AND ${heardGuard}`,
        params: [nowIso, today, nowIso, user.id, wordId, ...heardGuardParams],
      });
    }
    const results = await db.batch(statements);
    if (rowChanges(results[0]!) === 1) {
      await db.run(
        `UPDATE study_sessions SET revision = revision + 1, updated_at = ? WHERE id = ? AND status = 'active' AND phase = 'recognizing'`,
        [nowIso, session.id],
      );
      const after = await db.first<{ learned_on: string | null }>('SELECT learned_on FROM user_words WHERE user_id = ? AND word_id = ?', [user.id, wordId]);
      return { wordId, heard: true, learnedOn: after?.learned_on ?? null };
    }
    // Lost the first-heard race or the phase moved on: loop re-reads.
  }
  throw appError(409, 'INVALID_PHASE');
}

export async function startTest(db: Db, user: UserRow, sessionId: number, now: Date): Promise<SessionSnapshot> {
  const nowIso = now.toISOString();
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const session = await getOwnedSession(db, sessionId, user);
    if (session.status === 'active' && session.phase === 'testing') return await buildSnapshot(db, session);
    if (session.status !== 'active' || session.phase !== 'recognizing') throw appError(409, 'INVALID_PHASE');
    const rows = await loadSessionWords(db, session.id);
    const missingWordIds = rows.filter((row) => row.heard_at === null || row.heard_at === undefined).map((row) => Number(row.id));
    if (missingWordIds.length > 0) throw appError(422, 'NOT_ALL_HEARD', undefined, { missingWordIds });
    const result = await db.run(
      `UPDATE study_sessions SET phase = 'testing', revision = revision + 1, updated_at = ?
       WHERE id = ? AND status = 'active' AND phase = 'recognizing'
         AND NOT EXISTS (SELECT 1 FROM session_words WHERE session_id = ? AND heard_at IS NULL)`,
      [nowIso, session.id, session.id],
    );
    if (rowChanges(result) === 1) {
      const updated = await getSessionById(db, session.id);
      if (updated) return await buildSnapshot(db, updated);
    }
  }
  throw appError(409, 'INVALID_PHASE');
}

export async function answerWord(
  db: Db, user: UserRow, sessionId: number, wordId: number, result: SessionResult, now: Date,
): Promise<AnswerResponse> {
  const today = todayFor(user.timezone, now);
  const nowIso = now.toISOString();
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const session = await getOwnedSession(db, sessionId, user);
    if (session.status !== 'active') {
      if (session.kind === 'anti' && session.local_date !== today) throw appError(409, 'SESSION_EXPIRED');
      throw appError(409, 'INVALID_PHASE');
    }
    if (session.phase !== 'testing' && session.phase !== 'reviewing' && session.phase !== 'anti_answering') throw appError(409, 'INVALID_PHASE');
    if (session.kind === 'anti' && session.local_date !== today) {
      await db.run(`UPDATE study_sessions SET status = 'abandoned', updated_at = ? WHERE id = ? AND status = 'active'`, [nowIso, session.id]);
      throw appError(409, 'SESSION_EXPIRED');
    }
    const sw = await db.first<{ result: SessionResult | null; answered_at: string | null }>(
      'SELECT result, answered_at FROM session_words WHERE session_id = ? AND word_id = ?',
      [session.id, wordId],
    );
    if (!sw) throw appError(404, 'WORD_NOT_IN_SESSION');
    if (sw.result !== null && sw.result !== undefined) {
      return {
        accepted: false,
        item: { wordId, result: sw.result, answeredAt: sw.answered_at ?? nowIso },
        stats: computeWordStats(await loadSessionWords(db, session.id)),
      };
    }
    const antiGuard = session.kind === 'anti' ? ` AND kind = 'anti' AND local_date = ?` : '';
    const phaseGuardParams: unknown[] = session.kind === 'anti' ? [session.id, session.local_date] : [session.id];
    const phaseGuard = `EXISTS (SELECT 1 FROM study_sessions WHERE id = ? AND status = 'active' AND phase IN ('testing','reviewing','anti_answering')${antiGuard})`;
    const acceptedGuard = `EXISTS (SELECT 1 FROM session_words WHERE session_id = ? AND word_id = ? AND result = ? AND answered_at = ?)`;
    const acceptedGuardParams = [session.id, wordId, result, nowIso];
    const statements: SqlStatement[] = [
      {
        sql: `UPDATE session_words SET result = ?, answered_at = ?, answered_on = ?
              WHERE session_id = ? AND word_id = ? AND result IS NULL AND ${phaseGuard}`,
        params: [result, nowIso, today, session.id, wordId, ...phaseGuardParams],
      },
    ];
    if (session.kind === 'anti') {
      statements.push({
        sql: `UPDATE anti_occurrences SET status = 'done', result = ?, resolved_at = ?, resolved_on = ?, resolved_session_id = ?
              WHERE user_id = ? AND bank_id = ? AND word_id = ? AND status = 'pending' AND due_on <= ? AND ${acceptedGuard}`,
        params: [result, nowIso, session.local_date, session.id, user.id, session.bank_id, wordId, session.local_date, ...acceptedGuardParams],
      });
      statements.push({
        sql: `INSERT OR IGNORE INTO anti_day_answers (user_id, bank_id, local_date, word_id, result, first_session_id, answered_at)
              SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${acceptedGuard}`,
        params: [user.id, session.bank_id, session.local_date, wordId, result, session.id, nowIso, ...acceptedGuardParams],
      });
      statements.push({
        sql: `UPDATE anti_cycles SET completed_at = COALESCE(completed_at, ?)
              WHERE user_id = ? AND word_id = ?
                AND EXISTS (SELECT 1 FROM anti_occurrences o WHERE o.cycle_id = anti_cycles.id)
                AND NOT EXISTS (SELECT 1 FROM anti_occurrences o WHERE o.cycle_id = anti_cycles.id AND o.status != 'done')
                AND ${acceptedGuard}`,
        params: [nowIso, user.id, wordId, ...acceptedGuardParams],
      });
    }
    const results = await db.batch(statements);
    if (rowChanges(results[0]!) === 1) {
      await db.run(
        `UPDATE study_sessions SET revision = revision + 1, updated_at = ? WHERE id = ? AND status = 'active'`,
        [nowIso, session.id],
      );
      return { accepted: true, item: { wordId, result, answeredAt: nowIso }, stats: computeWordStats(await loadSessionWords(db, session.id)) };
    }
    // The first write lost the race or the session moved on: re-read and decide.
  }
  throw appError(409, 'INVALID_PHASE');
}

function buildTestReport(kind: 'learn_test' | 'review', rows: SessionWordJoinedRow[], completedAt: string): SessionReport {
  const known = rows.reduce((count, row) => count + (row.result === 'known' ? 1 : 0), 0);
  const forgotten = rows.reduce((count, row) => count + (row.result === 'forgot' ? 1 : 0), 0);
  return {
    kind,
    total: rows.length,
    known,
    forgotten,
    accuracy: null,
    forgottenWords: rows.filter((row) => row.result === 'forgot').map((row) => ({ id: Number(row.id), headword: row.headword, meaningZh: row.meaning_zh })),
    sessionTotal: null,
    sessionKnown: null,
    remainingDue: null,
    completedAt,
  };
}

/**
 * Idempotent, chunked fan-out for learn completion: set each word learned and
 * ensure its anti cycle plus six occurrences exist. Every statement is guarded
 * by the session still being an active testing learn session; the final
 * completion update is a revision CAS so a concurrent answer forces a retry.
 */
async function writeLearnCompletionArtifacts(
  db: Db, user: UserRow, session: StudySessionRow, rows: SessionWordJoinedRow[], today: string, nowIso: string,
): Promise<void> {
  const userWordRows = await db.all<{ word_id: number; learned_on: string | null }>(
    'SELECT word_id, learned_on FROM user_words WHERE user_id = ?',
    [user.id],
  );
  const learnedOnByWord = new Map<number, string | null>(userWordRows.map((row) => [Number(row.word_id), row.learned_on]));
  const guard = `EXISTS (SELECT 1 FROM study_sessions WHERE id = ? AND status = 'active' AND kind = 'learn' AND phase = 'testing')`;
  for (let offset = 0; offset < rows.length; offset += LEARN_COMPLETE_CHUNK) {
    const chunk = rows.slice(offset, offset + LEARN_COMPLETE_CHUNK);
    const statements: SqlStatement[] = [];
    for (const row of chunk) {
      const wordId = Number(row.id);
      const learnedOn = learnedOnByWord.get(wordId) ?? today;
      statements.push({
        sql: `INSERT OR IGNORE INTO user_words (user_id, word_id, bank_id, status, first_queued_at, first_heard_at, learned_on, learned_at, created_at, updated_at)
              SELECT ?, ?, ?, 'learned', NULL, ?, ?, ?, ?, ? WHERE ${guard}`,
        params: [user.id, wordId, session.bank_id, nowIso, learnedOn, nowIso, nowIso, nowIso, session.id],
      });
      statements.push({
        sql: `UPDATE user_words SET status = 'learned', learned_at = ?, learned_on = COALESCE(learned_on, ?), updated_at = ?
              WHERE user_id = ? AND word_id = ? AND ${guard}`,
        params: [nowIso, today, nowIso, user.id, wordId, session.id],
      });
      statements.push({
        sql: `INSERT OR IGNORE INTO anti_cycles (user_id, bank_id, word_id, base_on, created_at)
              SELECT ?, ?, ?, ?, ? WHERE ${guard}`,
        params: [user.id, session.bank_id, wordId, learnedOn, nowIso, session.id],
      });
      for (const planItem of antiOccurrencePlan(learnedOn)) {
        statements.push({
          sql: `INSERT OR IGNORE INTO anti_occurrences (cycle_id, user_id, bank_id, word_id, day_index, due_on, status)
                SELECT c.id, ?, ?, ?, ?, ?, 'pending' FROM anti_cycles c
                WHERE c.user_id = ? AND c.word_id = ? AND c.base_on = ? AND ${guard}`,
          params: [user.id, session.bank_id, wordId, planItem.dayIndex, planItem.dueOn, user.id, wordId, learnedOn, session.id],
        });
      }
    }
    await db.batch(statements);
  }
}

export async function completeSession(db: Db, user: UserRow, sessionId: number, now: Date): Promise<{ report: SessionReport }> {
  const today = todayFor(user.timezone, now);
  const nowIso = now.toISOString();
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const session = await getOwnedSession(db, sessionId, user);
    if (session.status === 'completed') {
      const report = parseReport(session.summary_json);
      if (!report) throw appError(500, 'INTERNAL_ERROR');
      return { report };
    }
    if (session.status === 'abandoned') {
      if (session.kind === 'anti' && session.local_date !== today) throw appError(409, 'SESSION_EXPIRED');
      throw appError(409, 'INVALID_PHASE');
    }
    if (session.kind === 'learn' && session.phase !== 'testing') throw appError(409, 'INVALID_PHASE');
    if (session.kind === 'review' && session.phase !== 'reviewing') throw appError(409, 'INVALID_PHASE');
    if (session.kind === 'anti') {
      if (session.phase !== 'anti_answering') throw appError(409, 'INVALID_PHASE');
      if (session.local_date !== today) {
        await db.run(`UPDATE study_sessions SET status = 'abandoned', updated_at = ? WHERE id = ? AND status = 'active'`, [nowIso, session.id]);
        throw appError(409, 'SESSION_EXPIRED');
      }
    }
    // Review top-up runs as its own idempotent reconcile before the completion update.
    if (session.kind === 'review' && session.local_date === today) {
      await topUpReviewSession(db, session, today, nowIso);
    }
    const current = (await getSessionById(db, session.id)) ?? session;
    if (current.status === 'completed') {
      const report = parseReport(current.summary_json);
      if (!report) throw appError(500, 'INTERNAL_ERROR');
      return { report };
    }
    if (current.status !== 'active') throw appError(409, 'INVALID_PHASE');
    const rows = await loadSessionWords(db, current.id);
    const missingWordIds = rows.filter((row) => row.result === null || row.result === undefined).map((row) => Number(row.id));
    if (missingWordIds.length > 0) throw appError(422, 'NOT_ALL_ANSWERED', undefined, { missingWordIds });
    const rev = Number(current.revision);
    const allAnsweredGuard = `NOT EXISTS (SELECT 1 FROM session_words WHERE session_id = ? AND result IS NULL)`;

    if (current.kind === 'learn') {
      await writeLearnCompletionArtifacts(db, user, current, rows, today, nowIso);
      const report = buildTestReport('learn_test', rows, nowIso);
      const final = await db.run(
        `UPDATE study_sessions SET status = 'completed', phase = 'completed', completed_at = ?, summary_json = ?,
                revision = revision + 1, updated_at = ?
         WHERE id = ? AND revision = ? AND status = 'active' AND kind = 'learn' AND phase = 'testing'
           AND ${allAnsweredGuard}
           AND NOT EXISTS (
             SELECT 1 FROM session_words sw WHERE sw.session_id = ? AND (
               NOT EXISTS (SELECT 1 FROM user_words uw WHERE uw.user_id = ? AND uw.word_id = sw.word_id AND uw.status = 'learned')
               OR NOT EXISTS (SELECT 1 FROM anti_cycles c WHERE c.user_id = ? AND c.word_id = sw.word_id
                              AND (SELECT COUNT(*) FROM anti_occurrences o WHERE o.cycle_id = c.id) >= 6)
             )
           )`,
        [nowIso, JSON.stringify(report), nowIso, current.id, rev, current.id, current.id, user.id, user.id],
      );
      if (rowChanges(final) === 1) return { report };
      continue;
    }

    if (current.kind === 'review') {
      const report = buildTestReport('review', rows, nowIso);
      const sameDayMissingGuard = current.local_date === today
        ? ` AND NOT EXISTS (SELECT 1 FROM user_words uw JOIN words w ON w.id = uw.word_id
             WHERE uw.user_id = study_sessions.user_id AND uw.bank_id = study_sessions.bank_id
               AND uw.status = 'learned' AND uw.learned_on = study_sessions.local_date
               AND NOT EXISTS (SELECT 1 FROM session_words sw WHERE sw.session_id = study_sessions.id AND sw.word_id = uw.word_id))`
        : '';
      const final = await db.run(
        `UPDATE study_sessions SET status = 'completed', phase = 'completed', completed_at = ?, summary_json = ?,
                revision = revision + 1, updated_at = ?
         WHERE id = ? AND revision = ? AND status = 'active' AND kind = 'review' AND phase = 'reviewing'
           AND ${allAnsweredGuard}${sameDayMissingGuard}`,
        [nowIso, JSON.stringify(report), nowIso, current.id, rev, current.id],
      );
      if (rowChanges(final) === 1) return { report };
      continue;
    }

    // kind === 'anti'
    const dayRows = await getAntiDayRows(db, user.id, current.bank_id, current.local_date);
    const summary = summarizeAntiDay(dayRows);
    const sessionKnown = rows.reduce((count, row) => count + (row.result === 'known' ? 1 : 0), 0);
    const remainingDue = (await getDueWordCounts(db, user.id, current.bank_id, today)).dueCount;
    const report: SessionReport = {
      kind: 'anti',
      total: summary.total,
      known: summary.known,
      forgotten: summary.forgotten,
      accuracy: summary.total > 0 ? summary.known / summary.total : 0,
      forgottenWords: summary.forgottenWords,
      sessionTotal: rows.length,
      sessionKnown,
      remainingDue,
      completedAt: nowIso,
    };
    const final = await db.run(
      `UPDATE study_sessions SET status = 'completed', phase = 'completed', completed_at = ?, summary_json = ?,
              revision = revision + 1, updated_at = ?
       WHERE id = ? AND revision = ? AND status = 'active' AND kind = 'anti' AND phase = 'anti_answering'
         AND local_date = ? AND ${allAnsweredGuard}`,
      [nowIso, JSON.stringify(report), nowIso, current.id, rev, current.local_date, current.id],
    );
    if (rowChanges(final) === 1) return { report };
  }
  const last = await getOwnedSession(db, sessionId, user);
  if (last.status === 'completed') {
    const report = parseReport(last.summary_json);
    if (!report) throw appError(500, 'INTERNAL_ERROR');
    return { report };
  }
  throw appError(500, 'INTERNAL_ERROR');
}