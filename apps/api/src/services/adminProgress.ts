import type { DB } from '../db/client.ts';
import { appError } from '../lib/errors.ts';
import type { BankKind, UserRole, WordStatus } from '../lib/rows.ts';

export interface AdminProgressUser {
  id: number; username: string; role: UserRole; disabled: boolean; timezone: string; createdAt: string; lastLoginAt: string | null;
}
export interface AdminProgressSummary {
  totalTracked: number; known: number; toLearn: number; learning: number; learned: number; banksWithProgress: number; activeSessions: number;
}
export interface AdminProgressBank {
  id: number; title: string; kind: BankKind; wordCount: number; tracked: number; known: number; toLearn: number; learning: number; learned: number;
}
export interface AdminProgressWord {
  id: number; wordId: number; bankId: number; bankTitle: string; headword: string; phoneticUs: string | null; phoneticUk: string | null;
  meaningZh: string; pos: string | null; status: WordStatus; firstQueuedAt: string | null; firstHeardAt: string | null; learnedOn: string | null; learnedAt: string | null; createdAt: string; updatedAt: string;
}
export interface AdminProgressCandidate { id: number; headword: string; phoneticUs: string | null; phoneticUk: string | null; meaningZh: string; pos: string | null; }

interface TargetUserRow { id: number; username: string; role: UserRole; disabled_at: string | null; timezone: string; created_at: string; last_login_at: string | null; }
interface BankCountRow { id: number; title: string; kind: BankKind; word_count: number; tracked: number; known: number; to_learn: number; learning: number; learned: number; }

export function targetUser(db: DB, userId: number): AdminProgressUser {
  const row = db.prepare('SELECT id, username, role, disabled_at, timezone, created_at, last_login_at FROM users WHERE id = ?').get(userId) as TargetUserRow | undefined;
  if (!row) throw appError(404, 'USER_NOT_FOUND');
  return { id: row.id, username: row.username, role: row.role, disabled: row.disabled_at !== null, timezone: row.timezone, createdAt: row.created_at, lastLoginAt: row.last_login_at };
}

function accessibleBanks(db: DB, userId: number): AdminProgressBank[] {
  const rows = db.prepare(
    `SELECT b.id, b.title, b.kind,
       (SELECT COUNT(*) FROM words w WHERE w.bank_id = b.id) AS word_count,
       (SELECT COUNT(*) FROM user_words uw WHERE uw.user_id = ? AND uw.bank_id = b.id) AS tracked,
       (SELECT COUNT(*) FROM user_words uw WHERE uw.user_id = ? AND uw.bank_id = b.id AND uw.status = 'known') AS known,
       (SELECT COUNT(*) FROM user_words uw WHERE uw.user_id = ? AND uw.bank_id = b.id AND uw.status = 'to_learn') AS to_learn,
       (SELECT COUNT(*) FROM user_words uw WHERE uw.user_id = ? AND uw.bank_id = b.id AND uw.status = 'learning') AS learning,
       (SELECT COUNT(*) FROM user_words uw WHERE uw.user_id = ? AND uw.bank_id = b.id AND uw.status = 'learned') AS learned
     FROM banks b
     WHERE b.kind = 'official' OR (b.kind = 'custom' AND b.owner_user_id = ?)
     ORDER BY CASE WHEN b.kind = 'official' THEN 0 ELSE 1 END, b.sort_order ASC, b.id ASC`,
  ).all(userId, userId, userId, userId, userId, userId) as BankCountRow[];
  return rows.map((row) => ({
    id: row.id, title: row.title, kind: row.kind, wordCount: Number(row.word_count), tracked: Number(row.tracked),
    known: Number(row.known), toLearn: Number(row.to_learn), learning: Number(row.learning), learned: Number(row.learned),
  }));
}

function requireAccessibleBank(db: DB, userId: number, bankId: number): AdminProgressBank {
  const bank = accessibleBanks(db, userId).find((item) => item.id === bankId);
  if (!bank) throw appError(404, 'BANK_NOT_FOUND');
  return bank;
}

export function progressSummary(db: DB, userId: number): AdminProgressSummary {
  const banks = accessibleBanks(db, userId);
  const active = db.prepare("SELECT COUNT(*) AS c FROM study_sessions WHERE user_id = ? AND status = 'active'").get(userId) as { c: number };
  return {
    totalTracked: banks.reduce((sum, bank) => sum + bank.tracked, 0),
    known: banks.reduce((sum, bank) => sum + bank.known, 0),
    toLearn: banks.reduce((sum, bank) => sum + bank.toLearn, 0),
    learning: banks.reduce((sum, bank) => sum + bank.learning, 0),
    learned: banks.reduce((sum, bank) => sum + bank.learned, 0),
    banksWithProgress: banks.filter((bank) => bank.tracked > 0).length,
    activeSessions: Number(active.c),
  };
}

function escapedLike(q: string): string {
  return '%' + q.replace(/[\\%_]/g, (char) => '\\' + char) + '%';
}

export interface ProgressListInput { bankId?: number; status?: WordStatus | ''; q?: string; page?: number; limit?: number; }

export function listUserProgress(db: DB, userId: number, input: ProgressListInput = {}) {
  const user = targetUser(db, userId);
  const banks = accessibleBanks(db, userId);
  const bankId = input.bankId ?? null;
  if (bankId !== null && !banks.some((bank) => bank.id === bankId)) throw appError(404, 'BANK_NOT_FOUND');
  const status = input.status ?? '';
  const q = (input.q ?? '').trim().slice(0, 80);
  const page = Math.max(1, input.page ?? 1);
  const limit = Math.min(100, Math.max(1, input.limit ?? 20));
  const where = ['uw.user_id = ?'];
  const params: unknown[] = [userId];
  if (bankId !== null) { where.push('uw.bank_id = ?'); params.push(bankId); }
  if (status !== '') { where.push('uw.status = ?'); params.push(status); }
  if (q !== '') { where.push("(w.headword LIKE ? ESCAPE '\\' COLLATE NOCASE OR w.meaning_zh LIKE ? ESCAPE '\\' COLLATE NOCASE)"); params.push(escapedLike(q), escapedLike(q)); }
  const join = ' FROM user_words uw JOIN words w ON w.id = uw.word_id JOIN banks b ON b.id = uw.bank_id WHERE ' + where.join(' AND ');
  const total = Number((db.prepare('SELECT COUNT(*) AS c' + join).get(...params) as { c: number }).c);
  const rows = db.prepare(
    `SELECT uw.word_id, uw.bank_id, b.title AS bank_title, w.headword, w.phonetic_us, w.phonetic_uk, w.meaning_zh, w.pos,
            uw.status, uw.first_queued_at, uw.first_heard_at, uw.learned_on, uw.learned_at, uw.created_at, uw.updated_at` + join +
     " ORDER BY CASE WHEN b.kind = 'official' THEN 0 ELSE 1 END, b.sort_order ASC, b.id ASC, w.rank ASC, w.id ASC LIMIT ? OFFSET ?",
  ).all(...params, limit, (page - 1) * limit) as Array<Record<string, unknown>>;
  const words: AdminProgressWord[] = rows.map((row) => ({
    id: Number(row.word_id), wordId: Number(row.word_id), bankId: Number(row.bank_id), bankTitle: String(row.bank_title),
    headword: String(row.headword), phoneticUs: (row.phonetic_us as string | null) ?? null, phoneticUk: (row.phonetic_uk as string | null) ?? null,
    meaningZh: String(row.meaning_zh ?? ''), pos: (row.pos as string | null) ?? null, status: row.status as WordStatus,
    firstQueuedAt: (row.first_queued_at as string | null) ?? null, firstHeardAt: (row.first_heard_at as string | null) ?? null,
    learnedOn: (row.learned_on as string | null) ?? null, learnedAt: (row.learned_at as string | null) ?? null,
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  }));
  return { user, summary: progressSummary(db, userId), banks, words, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)), filters: { bankId, status, q } };
}

export interface CandidateListInput { bankId: number; q?: string; page?: number; limit?: number; }

export function listProgressCandidates(db: DB, userId: number, input: CandidateListInput) {
  targetUser(db, userId);
  const bank = requireAccessibleBank(db, userId, input.bankId);
  const q = (input.q ?? '').trim().slice(0, 80);
  const page = Math.max(1, input.page ?? 1);
  const limit = Math.min(50, Math.max(1, input.limit ?? 20));
  const where = ['w.bank_id = ?', 'NOT EXISTS (SELECT 1 FROM user_words uw WHERE uw.user_id = ? AND uw.word_id = w.id)'];
  const params: unknown[] = [input.bankId, userId];
  if (q !== '') { where.push("(w.headword LIKE ? ESCAPE '\\' COLLATE NOCASE OR w.meaning_zh LIKE ? ESCAPE '\\' COLLATE NOCASE)"); params.push(escapedLike(q), escapedLike(q)); }
  const whereSql = ' FROM words w WHERE ' + where.join(' AND ');
  const total = Number((db.prepare('SELECT COUNT(*) AS c' + whereSql).get(...params) as { c: number }).c);
  const rows = db.prepare('SELECT w.id, w.headword, w.phonetic_us, w.phonetic_uk, w.meaning_zh, w.pos' + whereSql + ' ORDER BY w.rank ASC, w.id ASC LIMIT ? OFFSET ?').all(...params, limit, (page - 1) * limit) as Array<Record<string, unknown>>;
  const words: AdminProgressCandidate[] = rows.map((row) => ({ id: Number(row.id), headword: String(row.headword), phoneticUs: (row.phonetic_us as string | null) ?? null, phoneticUk: (row.phonetic_uk as string | null) ?? null, meaningZh: String(row.meaning_zh ?? ''), pos: (row.pos as string | null) ?? null }));
  return { bank: { id: bank.id, title: bank.title, kind: bank.kind, wordCount: bank.wordCount }, words, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)), filters: { q } };
}

export interface AddProgressInput { bankId: number; wordIds: number[]; status: 'known'; }

function hasActiveSession(db: DB, userId: number, bankId: number): boolean {
  return Number((db.prepare("SELECT COUNT(*) AS c FROM study_sessions WHERE user_id = ? AND bank_id = ? AND status = 'active'").get(userId, bankId) as { c: number }).c) > 0;
}

export function addUserProgressWords(db: DB, userId: number, input: AddProgressInput, nowIso: string) {
  targetUser(db, userId);
  requireAccessibleBank(db, userId, input.bankId);
  if (hasActiveSession(db, userId, input.bankId)) throw appError(409, 'ACTIVE_SESSION_EXISTS', '该用户在此词库有进行中的学习会话，请先完成会话再调整进度');
  const wordIds = Array.from(new Set(input.wordIds));
  if (wordIds.length < 1 || wordIds.length > 100) throw appError(400, 'VALIDATION_ERROR', '请选择 1–100 个不重复的单词');
  const placeholders = wordIds.map(() => '?').join(',');
  const validRows = db.prepare(`SELECT id FROM words WHERE bank_id = ? AND id IN (${placeholders})`).all(input.bankId, ...wordIds) as Array<{ id: number }>;
  const valid = new Set(validRows.map((row) => row.id));
  const invalid = wordIds.filter((id) => !valid.has(id));
  if (invalid.length > 0) throw appError(404, 'WORD_NOT_FOUND', '单词不存在或不属于该词库', { wordIds: invalid });
  const insert = db.prepare('INSERT INTO user_words (user_id, word_id, bank_id, status, first_queued_at, first_heard_at, learned_on, learned_at, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)');
  const lookup = db.prepare('SELECT status FROM user_words WHERE user_id = ? AND word_id = ?');
  let added = 0; let skipped = 0;
  const tx = db.transaction(() => {
    if (hasActiveSession(db, userId, input.bankId)) throw appError(409, 'ACTIVE_SESSION_EXISTS', '该用户在此词库有进行中的学习会话，请先完成会话再调整进度');
    for (const id of wordIds) {
      if (lookup.get(userId, id)) { skipped += 1; continue; }
      insert.run(userId, id, input.bankId, input.status, nowIso, nowIso);
      added += 1;
    }
  });
  tx.immediate();
  return { ok: true as const, added, skipped, summary: progressSummary(db, userId) };
}

export function removeUserProgressWord(db: DB, userId: number, wordId: number) {
  targetUser(db, userId);
  const row = db.prepare(
    `SELECT uw.word_id, uw.bank_id FROM user_words uw JOIN banks b ON b.id = uw.bank_id
     WHERE uw.user_id = ? AND uw.word_id = ? AND (b.kind = 'official' OR (b.kind = 'custom' AND b.owner_user_id = ?))`,
  ).get(userId, wordId, userId) as { word_id: number; bank_id: number } | undefined;
  if (!row) throw appError(404, 'PROGRESS_WORD_NOT_FOUND', '该用户的学习进度中没有这个单词');
  if (hasActiveSession(db, userId, row.bank_id)) throw appError(409, 'ACTIVE_SESSION_EXISTS', '该用户在此词库有进行中的学习会话，请先完成会话再调整进度');
  const tx = db.transaction(() => {
    if (hasActiveSession(db, userId, row.bank_id)) throw appError(409, 'ACTIVE_SESSION_EXISTS', '该用户在此词库有进行中的学习会话，请先完成会话再调整进度');
    db.prepare('DELETE FROM anti_occurrences WHERE user_id = ? AND word_id = ?').run(userId, wordId);
    db.prepare('DELETE FROM anti_cycles WHERE user_id = ? AND word_id = ?').run(userId, wordId);
    db.prepare('DELETE FROM anti_day_answers WHERE user_id = ? AND word_id = ?').run(userId, wordId);
    db.prepare('DELETE FROM user_word_marks WHERE user_id = ? AND word_id = ?').run(userId, wordId);
    const info = db.prepare('DELETE FROM user_words WHERE user_id = ? AND word_id = ?').run(userId, wordId);
    if (info.changes === 0) throw appError(404, 'PROGRESS_WORD_NOT_FOUND', '该用户的学习进度中没有这个单词');
  });
  tx.immediate();
  return { ok: true as const, removed: 1, summary: progressSummary(db, userId) };
}
