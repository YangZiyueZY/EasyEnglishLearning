import { antiOccurrencePlan, selectReviewWords } from '@easily/shared';
import type { DB } from '../db/client.ts';
import { appError } from '../lib/errors.ts';
import { mapWord, type SessionKind, type SessionPhase, type SessionResult, type SessionStatus, type SessionWordSource, type StudySessionRow, type UserRow, type WordStatus } from '../lib/rows.ts';
import type {
  AnswerResponse, CreateSessionResponse, HeardResponse, ScreenResponse, ScreeningItem, ScreeningStats, ScreeningStep,
  SessionReport, SessionSnapshot, SessionWordApi, SessionWordStats, UndoResponse,
} from '../lib/api-types.ts';
import { todayFor } from '../lib/time.ts';
import { getAccessibleBank } from './bankAccess.ts';
import {
  expireStaleAntiSessions, getActiveAntiSessionToday, getAntiDayRows, getDueWordCounts, getDueWordIds, summarizeAntiDay,
} from './anti.ts';

const SCREENING_LIMIT = 45;
const GROUP_SIZE = 5;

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

export function getSessionById(db: DB, sessionId: number): StudySessionRow | undefined {
  return db.prepare('SELECT * FROM study_sessions WHERE id = ?').get(sessionId) as StudySessionRow | undefined;
}

function getOwnedSession(db: DB, sessionId: number, user: UserRow): StudySessionRow {
  const session = getSessionById(db, sessionId);
  if (!session || session.user_id !== user.id) throw appError(404, 'NOT_FOUND', '会话不存在');
  // Sessions are user-owned; the bank must also be accessible to that user
  // (official banks are shared, custom banks are private to their owner).
  getAccessibleBank(db, user.id, session.bank_id);
  return session;
}

function getActiveSession(db: DB, userId: number, bankId: number, kind: SessionKind): StudySessionRow | undefined {
  return db.prepare(
    `SELECT * FROM study_sessions WHERE user_id = ? AND bank_id = ? AND kind = ? AND status = 'active' ORDER BY id DESC LIMIT 1`,
  ).get(userId, bankId, kind) as StudySessionRow | undefined;
}

function parseReport(json: string | null): SessionReport | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as SessionReport;
  } catch {
    return null;
  }
}

function compareSessionWords(a: SessionWordJoinedRow, b: SessionWordJoinedRow): number {
  const ga = a.group_no ?? Number.MAX_SAFE_INTEGER;
  const gb = b.group_no ?? Number.MAX_SAFE_INTEGER;
  if (ga !== gb) return ga - gb;
  if (a.position !== b.position) return a.position - b.position;
  return a.id - b.id;
}

function loadSessionWords(db: DB, sessionId: number): SessionWordJoinedRow[] {
  const rows = db.prepare(
    `SELECT w.id AS id, w.headword AS headword, w.phonetic_us AS phonetic_us, w.phonetic_uk AS phonetic_uk,
            w.meaning_zh AS meaning_zh, w.pos AS pos, w.rank AS rank,
            sw.source AS source, sw.group_no AS group_no, sw.position AS position,
            sw.heard_at AS heard_at, sw.result AS result, sw.answered_at AS answered_at,
            sw.answered_on AS answered_on, sw.weight AS weight
     FROM session_words sw JOIN words w ON w.id = sw.word_id
     WHERE sw.session_id = ?`,
  ).all(sessionId) as SessionWordJoinedRow[];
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

function getScreeningStats(db: DB, session: StudySessionRow, userId: number): ScreeningStats {
  const counts = db.prepare(
    `SELECT decision AS decision, COUNT(*) AS c FROM session_filter_steps WHERE session_id = ? AND undone_at IS NULL GROUP BY decision`,
  ).all(session.id) as Array<{ decision: 'known' | 'unknown'; c: number }>;
  let known = 0;
  let unknown = 0;
  for (const row of counts) {
    if (row.decision === 'known') known = Number(row.c);
    else if (row.decision === 'unknown') unknown = Number(row.c);
  }
  const last = db.prepare(
    `SELECT MAX(step_no) AS m FROM session_filter_steps WHERE session_id = ? AND undone_at IS NULL`,
  ).get(session.id) as { m: number | null };
  const remaining = db.prepare(
    `SELECT COUNT(*) AS c FROM words w WHERE w.bank_id = ?
     AND NOT EXISTS (SELECT 1 FROM user_words uw WHERE uw.user_id = ? AND uw.word_id = w.id)`,
  ).get(session.bank_id, userId) as { c: number };
  const lastStepNo = last.m === null || last.m === undefined ? null : Number(last.m);
  return {
    known,
    unknown,
    limit: 45,
    remainingUnseen: Number(remaining.c),
    canUndo: lastStepNo !== null,
    lastStepNo,
  };
}

function loadScreeningItems(db: DB, session: StudySessionRow): ScreeningItem[] {
  const rows = db.prepare(
    `SELECT w.id AS id, w.headword AS headword, w.phonetic_us AS phonetic_us, w.phonetic_uk AS phonetic_uk,
            w.meaning_zh AS meaning_zh, w.pos AS pos, w.rank AS rank, fs.decision AS decision
     FROM words w
     LEFT JOIN session_filter_steps fs
       ON fs.session_id = ? AND fs.word_id = w.id AND fs.undone_at IS NULL
     WHERE w.bank_id = ?
       AND (fs.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM user_words uw WHERE uw.user_id = ? AND uw.word_id = w.id))
     ORDER BY w.rank ASC, w.id ASC`,
  ).all(session.id, session.bank_id, session.user_id) as ScreeningJoinedRow[];
  return rows.map((row) => ({
    id: row.id,
    headword: row.headword,
    phoneticUs: row.phonetic_us,
    phoneticUk: row.phonetic_uk,
    meaningZh: row.meaning_zh,
    pos: row.pos,
    decision: row.decision === 'known' || row.decision === 'unknown' ? row.decision : null,
  }));
}

export function buildSnapshot(db: DB, session: StudySessionRow): SessionSnapshot {
  const bankRow = db.prepare('SELECT title FROM banks WHERE id = ?').get(session.bank_id) as { title: string } | undefined;
  const base = {
    id: session.id,
    bankId: session.bank_id,
    bankTitle: bankRow?.title ?? '',
    kind: session.kind,
    phase: session.phase,
    status: session.status,
    localDate: session.local_date,
    revision: session.revision,
    createdAt: session.created_at,
    updatedAt: session.updated_at,
  };
  if (session.phase === 'screening') {
    return {
      ...base,
      screening: { items: loadScreeningItems(db, session), stats: getScreeningStats(db, session, session.user_id) },
      words: [],
      groups: [],
      stats: null,
      report: null,
    };
  }
  const rows = loadSessionWords(db, session.id);
  const words: SessionWordApi[] = rows.map((row) => ({
    ...mapWord(row),
    heard: row.heard_at !== null && row.heard_at !== undefined,
    answer: row.result === 'known' || row.result === 'forgot' ? (row.result as SessionResult) : null,
    answeredAt: row.answered_at ?? null,
    source: row.source as SessionWordSource,
    groupNo: row.group_no ?? null,
    position: Number(row.position),
    weight: row.weight === null || row.weight === undefined ? null : Number(row.weight),
  }));
  let groups: Array<{ groupNo: number; wordIds: number[] }> = [];
  if (session.phase === 'recognizing') {
    const grouped = new Map<number, Array<{ wordId: number; position: number }>>();
    for (const row of rows) {
      if (row.group_no === null || row.group_no === undefined) continue;
      const list = grouped.get(row.group_no) ?? [];
      list.push({ wordId: row.id, position: Number(row.position) });
      grouped.set(row.group_no, list);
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

export function createSession(db: DB, user: UserRow, bankId: number, kind: SessionKind, now: Date): CreateSessionResponse {
  getAccessibleBank(db, user.id, bankId);
  const today = todayFor(user.timezone, now);
  const nowIso = now.toISOString();
  const tx = db.transaction((): CreateSessionResponse => {
    if (kind === 'learn') {
      const active = getActiveSession(db, user.id, bankId, 'learn');
      if (active) return { sessionId: active.id, created: false };
      const unseen = db.prepare(
        `SELECT COUNT(*) AS c FROM words w WHERE w.bank_id = ? AND NOT EXISTS (SELECT 1 FROM user_words uw WHERE uw.user_id = ? AND uw.word_id = w.id)`,
      ).get(bankId, user.id) as { c: number };
      if (Number(unseen.c) === 0) throw appError(409, 'NO_UNSEEN_WORDS');
      const info = db.prepare(
        `INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, revision, created_at, updated_at)
         VALUES (?, ?, 'learn', 'screening', 'active', ?, ?, 1, ?, ?)`,
      ).run(user.id, bankId, today, user.timezone, nowIso, nowIso);
      return { sessionId: Number(info.lastInsertRowid), created: true };
    }

    if (kind === 'review') {
      const activeLearn = getActiveSession(db, user.id, bankId, 'learn');
      if (activeLearn) throw appError(409, 'LEARN_FLOW_INCOMPLETE');
      const activeReview = getActiveSession(db, user.id, bankId, 'review');
      if (activeReview) return { sessionId: activeReview.id, created: false };
      const mRows = db.prepare(
        `SELECT uw.word_id AS word_id FROM user_words uw JOIN words w ON w.id = uw.word_id
         WHERE uw.user_id = ? AND uw.bank_id = ? AND uw.status = 'learned' AND uw.learned_on = ?
         ORDER BY w.rank ASC, w.id ASC`,
      ).all(user.id, bankId, today) as Array<{ word_id: number }>;
      const pRows = db.prepare(
        `SELECT uw.word_id AS word_id, uw.learned_on AS learned_on FROM user_words uw
         WHERE uw.user_id = ? AND uw.bank_id = ? AND uw.status IN ('learning','learned')
           AND uw.learned_on IS NOT NULL AND uw.learned_on < ? ORDER BY uw.word_id ASC`,
      ).all(user.id, bankId, today) as Array<{ word_id: number; learned_on: string }>;
      if (mRows.length + pRows.length === 0) throw appError(409, 'EMPTY_REVIEW_POOL');
      const selection = selectReviewWords({
        mandatoryIds: mRows.map((row) => row.word_id),
        candidates: pRows.map((row) => ({ wordId: row.word_id, learnedOn: row.learned_on })),
        today,
      });
      const info = db.prepare(
        `INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, revision, created_at, updated_at)
         VALUES (?, ?, 'review', 'reviewing', 'active', ?, ?, 1, ?, ?)`,
      ).run(user.id, bankId, today, user.timezone, nowIso, nowIso);
      const sessionId = Number(info.lastInsertRowid);
      const insert = db.prepare(
        `INSERT INTO session_words (session_id, word_id, source, group_no, position, heard_at, result, answered_at, answered_on, weight)
         VALUES (?, ?, ?, NULL, ?, NULL, NULL, NULL, NULL, ?)`,
      );
      let position = 0;
      for (const wordId of selection.mIds) {
        insert.run(sessionId, wordId, 'today', position, null);
        position += 1;
      }
      for (const item of selection.selected) {
        insert.run(sessionId, item.wordId, 'weighted', position, item.weight);
        position += 1;
      }
      return { sessionId, created: true };
    }

    // kind === 'anti'
    expireStaleAntiSessions(db, user.id, bankId, today, nowIso);
    const activeAnti = getActiveAntiSessionToday(db, user.id, bankId, today);
    if (activeAnti) return { sessionId: activeAnti.id, created: false };
    const dueIds = getDueWordIds(db, user.id, bankId, today);
    if (dueIds.length === 0) throw appError(409, 'NO_DUE_WORDS');
    const info = db.prepare(
      `INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, revision, created_at, updated_at)
       VALUES (?, ?, 'anti', 'anti_answering', 'active', ?, ?, 1, ?, ?)`,
    ).run(user.id, bankId, today, user.timezone, nowIso, nowIso);
    const sessionId = Number(info.lastInsertRowid);
    const insert = db.prepare(
      `INSERT INTO session_words (session_id, word_id, source, group_no, position, heard_at, result, answered_at, answered_on, weight)
       VALUES (?, ?, 'due', NULL, ?, NULL, NULL, NULL, NULL, NULL)`,
    );
    dueIds.forEach((wordId, index) => insert.run(sessionId, wordId, index));
    return { sessionId, created: true };
  });
  return tx.immediate();
}

function topUpReviewSession(db: DB, session: StudySessionRow, today: string, nowIso: string): { addedIds: number[]; session: StudySessionRow } {
  const tx = db.transaction((): { addedIds: number[]; session: StudySessionRow } => {
    const current = getSessionById(db, session.id);
    if (!current || current.kind !== 'review' || current.status !== 'active' || current.local_date !== today) {
      return { addedIds: [], session: current ?? session };
    }
    const missing = db.prepare(
      `SELECT uw.word_id AS word_id FROM user_words uw JOIN words w ON w.id = uw.word_id
       WHERE uw.user_id = ? AND uw.bank_id = ? AND uw.status = 'learned' AND uw.learned_on = ?
         AND NOT EXISTS (SELECT 1 FROM session_words sw WHERE sw.session_id = ? AND sw.word_id = uw.word_id)
       ORDER BY w.rank ASC, w.id ASC`,
    ).all(current.user_id, current.bank_id, today, current.id) as Array<{ word_id: number }>;
    if (missing.length === 0) return { addedIds: [], session: current };
    const maxRow = db.prepare('SELECT COALESCE(MAX(position), -1) AS m FROM session_words WHERE session_id = ?').get(current.id) as { m: number };
    let nextPosition = Number(maxRow.m) + 1;
    const insert = db.prepare(
      `INSERT INTO session_words (session_id, word_id, source, group_no, position, heard_at, result, answered_at, answered_on, weight)
       VALUES (?, ?, 'today', NULL, ?, NULL, NULL, NULL, NULL, NULL)`,
    );
    const addedIds: number[] = [];
    for (const row of missing) {
      insert.run(current.id, row.word_id, nextPosition);
      nextPosition += 1;
      addedIds.push(row.word_id);
    }
    db.prepare('UPDATE study_sessions SET revision = revision + 1, updated_at = ? WHERE id = ?').run(nowIso, current.id);
    return { addedIds, session: getSessionById(db, current.id)! };
  });
  return tx.immediate();
}

export function readSession(db: DB, user: UserRow, sessionId: number, now: Date): SessionSnapshot {
  let session = getOwnedSession(db, sessionId, user);
  const today = todayFor(user.timezone, now);
  const nowIso = now.toISOString();
  if (session.kind === 'anti' && session.status !== 'completed' && session.local_date !== today) {
    if (session.status === 'active') {
      db.prepare(`UPDATE study_sessions SET status = 'abandoned', updated_at = ? WHERE id = ? AND status = 'active'`).run(nowIso, session.id);
    }
    throw appError(409, 'SESSION_EXPIRED');
  }
  if (session.kind === 'review' && session.status === 'active' && session.local_date === today) {
    const result = topUpReviewSession(db, session, today, nowIso);
    if (result.addedIds.length > 0) session = result.session;
  }
  return buildSnapshot(db, session);
}

export function screenWord(db: DB, user: UserRow, sessionId: number, wordId: number, decision: 'known' | 'unknown', now: Date): ScreenResponse {
  const nowIso = now.toISOString();
  const tx = db.transaction((): ScreenResponse => {
    const session = getOwnedSession(db, sessionId, user);
    if (session.status !== 'active' || session.phase !== 'screening') throw appError(409, 'INVALID_PHASE');
    const word = db.prepare('SELECT id, bank_id FROM words WHERE id = ?').get(wordId) as { id: number; bank_id: number } | undefined;
    if (!word || word.bank_id !== session.bank_id) throw appError(404, 'WORD_NOT_FOUND', '单词不存在或不属于当前词库');
    const existingStep = db.prepare(
      'SELECT id FROM session_filter_steps WHERE session_id = ? AND word_id = ? AND undone_at IS NULL',
    ).get(session.id, wordId) as { id: number } | undefined;
    const existingWord = db.prepare('SELECT user_id FROM user_words WHERE user_id = ? AND word_id = ?').get(user.id, wordId) as { user_id: number } | undefined;
    if (existingStep || existingWord) throw appError(409, 'ALREADY_DECIDED');
    const statsBefore = getScreeningStats(db, session, user.id);
    if (statsBefore.unknown >= SCREENING_LIMIT) throw appError(422, 'SCREENING_FULL');
    const next = db.prepare('SELECT COALESCE(MAX(step_no), 0) + 1 AS n FROM session_filter_steps WHERE session_id = ?').get(session.id) as { n: number };
    const stepNo = Number(next.n);
    db.prepare('INSERT INTO session_filter_steps (session_id, step_no, word_id, decision, created_at) VALUES (?, ?, ?, ?, ?)').run(
      session.id, stepNo, wordId, decision, nowIso,
    );
    db.prepare(
      `INSERT INTO user_words (user_id, word_id, bank_id, status, first_queued_at, first_heard_at, learned_on, learned_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)`,
    ).run(user.id, wordId, session.bank_id, decision === 'known' ? 'known' : 'to_learn', decision === 'unknown' ? nowIso : null, nowIso, nowIso);
    db.prepare('UPDATE study_sessions SET revision = revision + 1, updated_at = ? WHERE id = ?').run(nowIso, session.id);
    return { step: { stepNo, wordId, decision }, stats: getScreeningStats(db, session, user.id) };
  });
  return tx.immediate();
}

export function undoLastScreenStep(db: DB, user: UserRow, sessionId: number, now: Date): UndoResponse {
  const nowIso = now.toISOString();
  const tx = db.transaction((): UndoResponse => {
    const session = getOwnedSession(db, sessionId, user);
    if (session.status !== 'active' || session.phase !== 'screening') throw appError(409, 'INVALID_PHASE');
    const step = db.prepare(
      'SELECT id, step_no, word_id, decision FROM session_filter_steps WHERE session_id = ? AND undone_at IS NULL ORDER BY step_no DESC LIMIT 1',
    ).get(session.id) as { id: number; step_no: number; word_id: number; decision: 'known' | 'unknown' } | undefined;
    if (!step) throw appError(409, 'NOTHING_TO_UNDO');
    const updated = db.prepare('UPDATE session_filter_steps SET undone_at = ? WHERE id = ? AND undone_at IS NULL').run(nowIso, step.id);
    if (updated.changes !== 1) throw appError(409, 'NOTHING_TO_UNDO');
    db.prepare('DELETE FROM user_words WHERE user_id = ? AND word_id = ?').run(user.id, step.word_id);
    db.prepare('UPDATE study_sessions SET revision = revision + 1, updated_at = ? WHERE id = ?').run(nowIso, session.id);
    return {
      undoneStep: { stepNo: step.step_no, wordId: step.word_id, decision: step.decision },
      stats: getScreeningStats(db, session, user.id),
    };
  });
  return tx.immediate();
}

export function startRecognize(db: DB, user: UserRow, sessionId: number, now: Date): SessionSnapshot {
  const nowIso = now.toISOString();
  const pre = getOwnedSession(db, sessionId, user);
  if (pre.status === 'active' && pre.phase === 'recognizing') return buildSnapshot(db, pre);
  const tx = db.transaction((): SessionSnapshot => {
    const session = getOwnedSession(db, sessionId, user);
    if (session.status !== 'active' || session.phase !== 'screening') throw appError(409, 'INVALID_PHASE');
    const steps = db.prepare(
      `SELECT word_id FROM session_filter_steps WHERE session_id = ? AND undone_at IS NULL AND decision = 'unknown' ORDER BY step_no ASC`,
    ).all(session.id) as Array<{ word_id: number }>;
    if (steps.length === 0) throw appError(409, 'NOTHING_TO_LEARN');
    const insert = db.prepare(
      `INSERT INTO session_words (session_id, word_id, source, group_no, position, heard_at, result, answered_at, answered_on, weight)
       VALUES (?, ?, 'screened_unknown', ?, ?, NULL, NULL, NULL, NULL, NULL)`,
    );
    steps.forEach((step, index) => {
      insert.run(session.id, step.word_id, Math.floor(index / GROUP_SIZE), index % GROUP_SIZE);
    });
    db.prepare(`UPDATE study_sessions SET phase = 'recognizing', revision = revision + 1, updated_at = ? WHERE id = ?`).run(nowIso, session.id);
    return buildSnapshot(db, getSessionById(db, session.id)!);
  });
  return tx.immediate();
}

export function markHeard(db: DB, user: UserRow, sessionId: number, wordId: number, now: Date): HeardResponse {
  const today = todayFor(user.timezone, now);
  const nowIso = now.toISOString();
  const tx = db.transaction((): HeardResponse => {
    const session = getOwnedSession(db, sessionId, user);
    if (session.status !== 'active' || session.phase !== 'recognizing') throw appError(409, 'INVALID_PHASE');
    const sw = db.prepare('SELECT heard_at FROM session_words WHERE session_id = ? AND word_id = ?').get(session.id, wordId) as { heard_at: string | null } | undefined;
    if (!sw) throw appError(404, 'WORD_NOT_IN_SESSION');
    const before = db.prepare('SELECT status, learned_on FROM user_words WHERE user_id = ? AND word_id = ?').get(user.id, wordId) as { status: WordStatus; learned_on: string | null } | undefined;
    if (sw.heard_at !== null && sw.heard_at !== undefined) {
      return { wordId, heard: true, learnedOn: before?.learned_on ?? null };
    }
    db.prepare('UPDATE session_words SET heard_at = ? WHERE session_id = ? AND word_id = ? AND heard_at IS NULL').run(nowIso, session.id, wordId);
    if (!before) {
      db.prepare(
        `INSERT INTO user_words (user_id, word_id, bank_id, status, first_queued_at, first_heard_at, learned_on, learned_at, created_at, updated_at)
         VALUES (?, ?, ?, 'learning', NULL, ?, ?, NULL, ?, ?)`,
      ).run(user.id, wordId, session.bank_id, nowIso, today, nowIso, nowIso);
    } else if (before.status === 'to_learn') {
      db.prepare(
        `UPDATE user_words SET status = 'learning', first_heard_at = COALESCE(first_heard_at, ?), learned_on = COALESCE(learned_on, ?), learned_at = NULL, updated_at = ?
         WHERE user_id = ? AND word_id = ?`,
      ).run(nowIso, today, nowIso, user.id, wordId);
    } else if (before.status === 'learning') {
      db.prepare(
        `UPDATE user_words SET first_heard_at = COALESCE(first_heard_at, ?), learned_on = COALESCE(learned_on, ?), updated_at = ?
         WHERE user_id = ? AND word_id = ?`,
      ).run(nowIso, today, nowIso, user.id, wordId);
    }
    db.prepare('UPDATE study_sessions SET revision = revision + 1, updated_at = ? WHERE id = ?').run(nowIso, session.id);
    const after = db.prepare('SELECT learned_on FROM user_words WHERE user_id = ? AND word_id = ?').get(user.id, wordId) as { learned_on: string | null } | undefined;
    return { wordId, heard: true, learnedOn: after?.learned_on ?? null };
  });
  return tx.immediate();
}

export function startTest(db: DB, user: UserRow, sessionId: number, now: Date): SessionSnapshot {
  const nowIso = now.toISOString();
  const pre = getOwnedSession(db, sessionId, user);
  if (pre.status === 'active' && pre.phase === 'testing') return buildSnapshot(db, pre);
  const tx = db.transaction((): SessionSnapshot => {
    const session = getOwnedSession(db, sessionId, user);
    if (session.status !== 'active' || session.phase !== 'recognizing') throw appError(409, 'INVALID_PHASE');
    const rows = loadSessionWords(db, session.id);
    const missingWordIds = rows.filter((row) => row.heard_at === null || row.heard_at === undefined).map((row) => row.id);
    if (missingWordIds.length > 0) throw appError(422, 'NOT_ALL_HEARD', undefined, { missingWordIds });
    db.prepare(`UPDATE study_sessions SET phase = 'testing', revision = revision + 1, updated_at = ? WHERE id = ?`).run(nowIso, session.id);
    return buildSnapshot(db, getSessionById(db, session.id)!);
  });
  return tx.immediate();
}

export function answerWord(db: DB, user: UserRow, sessionId: number, wordId: number, result: SessionResult, now: Date): AnswerResponse {
  const today = todayFor(user.timezone, now);
  const nowIso = now.toISOString();
  const pre = getOwnedSession(db, sessionId, user);
  if (pre.status !== 'active') {
    if (pre.kind === 'anti' && pre.local_date !== today) throw appError(409, 'SESSION_EXPIRED');
    throw appError(409, 'INVALID_PHASE');
  }
  if (pre.phase !== 'testing' && pre.phase !== 'reviewing' && pre.phase !== 'anti_answering') throw appError(409, 'INVALID_PHASE');
  if (pre.kind === 'anti' && pre.local_date !== today) {
    db.prepare(`UPDATE study_sessions SET status = 'abandoned', updated_at = ? WHERE id = ? AND status = 'active'`).run(nowIso, pre.id);
    throw appError(409, 'SESSION_EXPIRED');
  }

  const tx = db.transaction((): AnswerResponse => {
    const session = getSessionById(db, sessionId)!;
    if (session.status !== 'active') throw appError(409, 'INVALID_PHASE');
    if (session.phase !== 'testing' && session.phase !== 'reviewing' && session.phase !== 'anti_answering') throw appError(409, 'INVALID_PHASE');
    if (session.kind === 'anti' && session.local_date !== today) throw appError(409, 'SESSION_EXPIRED');
    const sw = db.prepare('SELECT result, answered_at FROM session_words WHERE session_id = ? AND word_id = ?').get(session.id, wordId) as { result: SessionResult | null; answered_at: string | null } | undefined;
    if (!sw) throw appError(404, 'WORD_NOT_IN_SESSION');
    if (sw.result !== null && sw.result !== undefined) {
      return {
        accepted: false,
        item: { wordId, result: sw.result, answeredAt: sw.answered_at ?? nowIso },
        stats: computeWordStats(loadSessionWords(db, session.id)),
      };
    }
    const updated = db.prepare(
      'UPDATE session_words SET result = ?, answered_at = ?, answered_on = ? WHERE session_id = ? AND word_id = ? AND result IS NULL',
    ).run(result, nowIso, today, session.id, wordId);
    if (updated.changes !== 1) {
      const again = db.prepare('SELECT result, answered_at FROM session_words WHERE session_id = ? AND word_id = ?').get(session.id, wordId) as { result: SessionResult | null; answered_at: string | null } | undefined;
      if (again?.result) {
        return {
          accepted: false,
          item: { wordId, result: again.result, answeredAt: again.answered_at ?? nowIso },
          stats: computeWordStats(loadSessionWords(db, session.id)),
        };
      }
      throw appError(409, 'INVALID_PHASE');
    }
    if (session.kind === 'anti') {
      db.prepare(
        `UPDATE anti_occurrences SET status = 'done', result = ?, resolved_at = ?, resolved_on = ?, resolved_session_id = ?
         WHERE user_id = ? AND bank_id = ? AND word_id = ? AND status = 'pending' AND due_on <= ?`,
      ).run(result, nowIso, session.local_date, session.id, user.id, session.bank_id, wordId, session.local_date);
      db.prepare(
        `INSERT INTO anti_day_answers (user_id, bank_id, local_date, word_id, result, first_session_id, answered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, bank_id, local_date, word_id) DO NOTHING`,
      ).run(user.id, session.bank_id, session.local_date, wordId, result, session.id, nowIso);
      const cycle = db.prepare('SELECT id FROM anti_cycles WHERE user_id = ? AND word_id = ?').get(user.id, wordId) as { id: number } | undefined;
      if (cycle) {
        const counts = db.prepare(
          `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done FROM anti_occurrences WHERE cycle_id = ?`,
        ).get(cycle.id) as { total: number; done: number };
        if (Number(counts.total) > 0 && Number(counts.done) === Number(counts.total)) {
          db.prepare('UPDATE anti_cycles SET completed_at = COALESCE(completed_at, ?) WHERE id = ?').run(nowIso, cycle.id);
        }
      }
    }
    db.prepare('UPDATE study_sessions SET revision = revision + 1, updated_at = ? WHERE id = ?').run(nowIso, session.id);
    return {
      accepted: true,
      item: { wordId, result, answeredAt: nowIso },
      stats: computeWordStats(loadSessionWords(db, session.id)),
    };
  });
  return tx.immediate();
}

function finishSession(db: DB, sessionId: number, report: SessionReport, nowIso: string): void {
  db.prepare(
    `UPDATE study_sessions SET status = 'completed', phase = 'completed', completed_at = ?, summary_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
  ).run(nowIso, JSON.stringify(report), nowIso, sessionId);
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
    forgottenWords: rows.filter((row) => row.result === 'forgot').map((row) => ({ id: row.id, headword: row.headword, meaningZh: row.meaning_zh })),
    sessionTotal: null,
    sessionKnown: null,
    remainingDue: null,
    completedAt,
  };
}

export function completeSession(db: DB, user: UserRow, sessionId: number, now: Date): { report: SessionReport } {
  const today = todayFor(user.timezone, now);
  const nowIso = now.toISOString();
  const pre = getOwnedSession(db, sessionId, user);
  if (pre.status === 'completed') {
    const report = parseReport(pre.summary_json);
    if (!report) throw appError(500, 'INTERNAL_ERROR');
    return { report };
  }
  if (pre.status === 'abandoned') {
    if (pre.kind === 'anti' && pre.local_date !== today) throw appError(409, 'SESSION_EXPIRED');
    throw appError(409, 'INVALID_PHASE');
  }
  if (pre.kind === 'learn' && pre.phase !== 'testing') throw appError(409, 'INVALID_PHASE');
  if (pre.kind === 'review' && pre.phase !== 'reviewing') throw appError(409, 'INVALID_PHASE');
  if (pre.kind === 'anti') {
    if (pre.phase !== 'anti_answering') throw appError(409, 'INVALID_PHASE');
    if (pre.local_date !== today) {
      db.prepare(`UPDATE study_sessions SET status = 'abandoned', updated_at = ? WHERE id = ? AND status = 'active'`).run(nowIso, pre.id);
      throw appError(409, 'SESSION_EXPIRED');
    }
  }
  // Review top-up runs as its own idempotent reconcile before the completion transaction.
  if (pre.kind === 'review' && pre.local_date === today) {
    topUpReviewSession(db, pre, today, nowIso);
  }

  const tx = db.transaction((): { report: SessionReport } => {
    const session = getSessionById(db, sessionId)!;
    if (session.status === 'completed') {
      const frozen = parseReport(session.summary_json);
      if (frozen) return { report: frozen };
      throw appError(500, 'INTERNAL_ERROR');
    }
    if (session.status !== 'active') throw appError(409, 'INVALID_PHASE');
    const rows = loadSessionWords(db, session.id);
    const missingWordIds = rows.filter((row) => row.result === null || row.result === undefined).map((row) => row.id);
    if (missingWordIds.length > 0) throw appError(422, 'NOT_ALL_ANSWERED', undefined, { missingWordIds });

    if (session.kind === 'learn') {
      const insertWord = db.prepare(
        `INSERT INTO user_words (user_id, word_id, bank_id, status, first_queued_at, first_heard_at, learned_on, learned_at, created_at, updated_at)
         VALUES (?, ?, ?, 'learned', NULL, ?, ?, ?, ?, ?)`,
      );
      const updateWord = db.prepare(
        `UPDATE user_words SET status = 'learned', learned_at = ?, learned_on = COALESCE(learned_on, ?), updated_at = ? WHERE user_id = ? AND word_id = ?`,
      );
      const findCycle = db.prepare('SELECT id FROM anti_cycles WHERE user_id = ? AND word_id = ?');
      const insertCycle = db.prepare('INSERT INTO anti_cycles (user_id, bank_id, word_id, base_on, created_at) VALUES (?, ?, ?, ?, ?)');
      const insertOccurrence = db.prepare(
        `INSERT INTO anti_occurrences (cycle_id, user_id, bank_id, word_id, day_index, due_on, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      );
      for (const row of rows) {
        const uw = db.prepare('SELECT status, learned_on FROM user_words WHERE user_id = ? AND word_id = ?').get(user.id, row.id) as { status: WordStatus; learned_on: string | null } | undefined;
        const learnedOn = uw?.learned_on ?? today;
        if (uw) {
          updateWord.run(nowIso, today, nowIso, user.id, row.id);
        } else {
          insertWord.run(user.id, row.id, session.bank_id, nowIso, learnedOn, nowIso, nowIso, nowIso);
        }
        const cycle = findCycle.get(user.id, row.id) as { id: number } | undefined;
        if (!cycle) {
          const cycleInfo = insertCycle.run(user.id, session.bank_id, row.id, learnedOn, nowIso);
          const cycleId = Number(cycleInfo.lastInsertRowid);
          for (const planItem of antiOccurrencePlan(learnedOn)) {
            insertOccurrence.run(cycleId, user.id, session.bank_id, row.id, planItem.dayIndex, planItem.dueOn);
          }
        }
      }
      const report = buildTestReport('learn_test', rows, nowIso);
      finishSession(db, session.id, report, nowIso);
      return { report };
    }

    if (session.kind === 'review') {
      const report = buildTestReport('review', rows, nowIso);
      finishSession(db, session.id, report, nowIso);
      return { report };
    }

    if (session.kind === 'anti') {
      const dayRows = getAntiDayRows(db, user.id, session.bank_id, session.local_date);
      const summary = summarizeAntiDay(dayRows);
      const sessionKnown = rows.reduce((count, row) => count + (row.result === 'known' ? 1 : 0), 0);
      const remainingDue = getDueWordCounts(db, user.id, session.bank_id, today).dueCount;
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
      finishSession(db, session.id, report, nowIso);
      return { report };
    }

    throw appError(409, 'INVALID_PHASE');
  });
  return tx.immediate();
}
