import type { Db, SqlStatement } from '../db.ts';
import { rowChanges } from '../db.ts';
import { appError } from '../errors.ts';
import type { BankKind, UserRole, UserRow, WordStatus } from '../types.ts';
import { getAccessibleBank, bankWordCount } from './bankAccess.ts';

export const ADMIN_PROGRESS_STATUSES = ['known', 'to_learn', 'learning', 'learned'] as const;
export type AdminProgressStatus = (typeof ADMIN_PROGRESS_STATUSES)[number];
export const MAX_ADMIN_PROGRESS_WORD_IDS = 100;
export const ACTIVE_SESSION_MESSAGE = '该用户在此词库有进行中的学习会话，请先完成会话再调整进度';
export const PROGRESS_WORD_NOT_FOUND_MESSAGE = '该用户的学习进度中没有这个单词';
export const WORD_NOT_IN_BANK_MESSAGE = '单词不存在或不属于该词库';

export interface AdminProgressUser {
  id: number;
  username: string;
  role: UserRole;
  disabled: boolean;
  timezone: string;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface AdminProgressSummary {
  totalTracked: number;
  known: number;
  toLearn: number;
  learning: number;
  learned: number;
  banksWithProgress: number;
  activeSessions: number;
}

export interface AdminProgressBank {
  id: number;
  title: string;
  kind: BankKind;
  wordCount: number;
  tracked: number;
  known: number;
  toLearn: number;
  learning: number;
  learned: number;
}

export interface AdminProgressWord {
  id: number;
  wordId: number;
  bankId: number;
  bankTitle: string;
  headword: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  meaningZh: string;
  pos: string | null;
  status: WordStatus;
  firstQueuedAt: string | null;
  firstHeardAt: string | null;
  learnedOn: string | null;
  learnedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminProgressResponse {
  user: AdminProgressUser;
  summary: AdminProgressSummary;
  banks: AdminProgressBank[];
  words: AdminProgressWord[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  filters: { bankId: number | null; status: WordStatus | ''; q: string };
}

export interface AdminProgressWordsQuery {
  bankId: number | null;
  status: WordStatus | '';
  q: string;
  page: number;
  limit: number;
}

export interface AdminProgressCandidateWord {
  id: number;
  headword: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  meaningZh: string;
  pos: string | null;
}

export interface AdminProgressCandidatesResponse {
  bank: { id: number; title: string; kind: BankKind; wordCount: number };
  words: AdminProgressCandidateWord[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  filters: { q: string };
}

export interface AddAdminProgressWordsInput {
  bankId: number;
  wordIds: number[];
  status: 'known';
}

export interface AdminAddProgressWordsResult {
  ok: true;
  added: number;
  skipped: number;
  summary: AdminProgressSummary;
}

export interface AdminRemoveProgressWordResult {
  ok: true;
  removed: 1;
  summary: AdminProgressSummary;
}

interface BankProgressRow {
  id: number;
  title: string;
  kind: BankKind;
  word_count: number;
  tracked: number;
  known: number | null;
  to_learn: number | null;
  learning: number | null;
  learned: number | null;
}

interface ProgressWordRow {
  id: number;
  word_id: number;
  bank_id: number;
  bank_title: string;
  headword: string;
  phonetic_us: string | null;
  phonetic_uk: string | null;
  meaning_zh: string;
  pos: string | null;
  status: WordStatus;
  first_queued_at: string | null;
  first_heard_at: string | null;
  learned_on: string | null;
  learned_at: string | null;
  created_at: string;
  updated_at: string;
}

interface CandidateWordRow {
  id: number;
  headword: string;
  phonetic_us: string | null;
  phonetic_uk: string | null;
  meaning_zh: string;
  pos: string | null;
}

async function findProgressUser(db: Db, userId: number): Promise<UserRow> {
  const row = await db.first<UserRow>('SELECT * FROM users WHERE id = ?', [userId]);
  if (!row) throw appError(404, 'USER_NOT_FOUND');
  return row;
}

function mapProgressUser(row: UserRow): AdminProgressUser {
  return {
    id: Number(row.id),
    username: row.username,
    role: row.role,
    disabled: row.disabled_at !== null,
    timezone: row.timezone,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
  };
}

async function loadBankProgressRows(db: Db, userId: number): Promise<BankProgressRow[]> {
  return await db.all<BankProgressRow>(
    `SELECT b.id AS id, b.title AS title, b.kind AS kind,
            (SELECT COUNT(*) FROM words w WHERE w.bank_id = b.id) AS word_count,
            COUNT(uw.word_id) AS tracked,
            COALESCE(SUM(CASE WHEN uw.status = 'known' THEN 1 ELSE 0 END), 0) AS known,
            COALESCE(SUM(CASE WHEN uw.status = 'to_learn' THEN 1 ELSE 0 END), 0) AS to_learn,
            COALESCE(SUM(CASE WHEN uw.status = 'learning' THEN 1 ELSE 0 END), 0) AS learning,
            COALESCE(SUM(CASE WHEN uw.status = 'learned' THEN 1 ELSE 0 END), 0) AS learned
     FROM banks b
     LEFT JOIN user_words uw ON uw.user_id = ? AND uw.bank_id = b.id
     WHERE b.kind = 'official' OR (b.kind = 'custom' AND b.owner_user_id = ?)
     GROUP BY b.id, b.title, b.kind, b.sort_order
     ORDER BY CASE WHEN b.kind = 'official' THEN 0 ELSE 1 END, b.sort_order ASC, b.id ASC`,
    [userId, userId],
  );
}

function mapBankProgress(row: BankProgressRow): AdminProgressBank {
  return {
    id: Number(row.id),
    title: row.title,
    kind: row.kind,
    wordCount: Number(row.word_count),
    tracked: Number(row.tracked),
    known: Number(row.known ?? 0),
    toLearn: Number(row.to_learn ?? 0),
    learning: Number(row.learning ?? 0),
    learned: Number(row.learned ?? 0),
  };
}

async function countActiveProgressSessions(db: Db, userId: number): Promise<number> {
  const row = await db.first<{ c: number }>(
    "SELECT COUNT(*) AS c FROM study_sessions WHERE user_id = ? AND status = 'active'",
    [userId],
  );
  return Number(row?.c ?? 0);
}

async function buildSummary(db: Db, userId: number, rows: BankProgressRow[]): Promise<AdminProgressSummary> {
  const banks = rows.map(mapBankProgress);
  return {
    totalTracked: banks.reduce((sum, bank) => sum + bank.tracked, 0),
    known: banks.reduce((sum, bank) => sum + bank.known, 0),
    toLearn: banks.reduce((sum, bank) => sum + bank.toLearn, 0),
    learning: banks.reduce((sum, bank) => sum + bank.learning, 0),
    learned: banks.reduce((sum, bank) => sum + bank.learned, 0),
    banksWithProgress: banks.filter((bank) => bank.tracked > 0).length,
    activeSessions: await countActiveProgressSessions(db, userId),
  };
}

export async function getAdminProgressSummary(db: Db, userId: number): Promise<AdminProgressSummary> {
  await findProgressUser(db, userId);
  const rows = await loadBankProgressRows(db, userId);
  return await buildSummary(db, userId, rows);
}

function mapProgressWord(row: ProgressWordRow): AdminProgressWord {
  return {
    id: Number(row.id),
    wordId: Number(row.word_id),
    bankId: Number(row.bank_id),
    bankTitle: row.bank_title,
    headword: row.headword,
    phoneticUs: row.phonetic_us,
    phoneticUk: row.phonetic_uk,
    meaningZh: row.meaning_zh,
    pos: row.pos,
    status: row.status,
    firstQueuedAt: row.first_queued_at,
    firstHeardAt: row.first_heard_at,
    learnedOn: row.learned_on,
    learnedAt: row.learned_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function escapedLike(q: string): string {
  return '%' + q.replace(/[\\%_]/g, (char) => '\\' + char) + '%';
}

export async function getAdminProgress(
  db: Db,
  userId: number,
  query: AdminProgressWordsQuery,
): Promise<AdminProgressResponse> {
  const user = await findProgressUser(db, userId);
  if (query.bankId !== null) await getAccessibleBank(db, userId, query.bankId);

  const bankRows = await loadBankProgressRows(db, userId);
  const summary = await buildSummary(db, userId, bankRows);
  const banks = bankRows.map(mapBankProgress);
  const q = query.q.trim().slice(0, 80);
  const page = Math.max(1, query.page);
  const limit = Math.min(100, Math.max(1, query.limit));

  const where: string[] = ['uw.user_id = ?'];
  const params: unknown[] = [userId];
  if (query.bankId !== null) {
    where.push('uw.bank_id = ?');
    params.push(query.bankId);
  }
  if (query.status !== '') {
    where.push('uw.status = ?');
    params.push(query.status);
  }
  if (q !== '') {
    where.push("(w.headword LIKE ? ESCAPE '\\' COLLATE NOCASE OR w.meaning_zh LIKE ? ESCAPE '\\' COLLATE NOCASE)");
    params.push(escapedLike(q), escapedLike(q));
  }
  const whereSql = where.join(' AND ');
  const fromSql = 'FROM user_words uw JOIN words w ON w.id = uw.word_id JOIN banks b ON b.id = uw.bank_id WHERE ' + whereSql;
  const totalRow = await db.first<{ c: number }>(`SELECT COUNT(*) AS c ${fromSql}`, params);
  const total = Number(totalRow?.c ?? 0);
  const offset = (page - 1) * limit;
  const rows = await db.all<ProgressWordRow>(
    `SELECT w.id AS id, w.id AS word_id, uw.bank_id AS bank_id, b.title AS bank_title,
            w.headword AS headword, w.phonetic_us AS phonetic_us, w.phonetic_uk AS phonetic_uk,
            w.meaning_zh AS meaning_zh, w.pos AS pos,
            uw.status AS status, uw.first_queued_at AS first_queued_at, uw.first_heard_at AS first_heard_at,
            uw.learned_on AS learned_on, uw.learned_at AS learned_at,
            uw.created_at AS created_at, uw.updated_at AS updated_at
     ${fromSql}
     ORDER BY CASE WHEN b.kind = 'official' THEN 0 ELSE 1 END, b.sort_order ASC, b.id ASC, w.rank ASC, w.id ASC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );

  return {
    user: mapProgressUser(user),
    summary,
    banks,
    words: rows.map(mapProgressWord),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    filters: { bankId: query.bankId, status: query.status, q },
  };
}

export async function getAdminProgressCandidates(
  db: Db,
  userId: number,
  query: { bankId: number; q: string; page: number; limit: number },
): Promise<AdminProgressCandidatesResponse> {
  await findProgressUser(db, userId);
  const bank = await getAccessibleBank(db, userId, query.bankId);
  const wordCount = await bankWordCount(db, bank.id);
  const q = query.q.trim().slice(0, 80);
  const page = Math.max(1, query.page);
  const limit = Math.min(50, Math.max(1, query.limit));

  const where = [
    'w.bank_id = ?',
    'NOT EXISTS (SELECT 1 FROM user_words uw WHERE uw.user_id = ? AND uw.word_id = w.id)',
  ];
  const params: unknown[] = [bank.id, userId];
  if (q !== '') {
    where.push("(w.headword LIKE ? ESCAPE '\\' COLLATE NOCASE OR w.meaning_zh LIKE ? ESCAPE '\\' COLLATE NOCASE)");
    params.push(escapedLike(q), escapedLike(q));
  }
  const whereSql = where.join(' AND ');
  const totalRow = await db.first<{ c: number }>(`SELECT COUNT(*) AS c FROM words w WHERE ${whereSql}`, params);
  const total = Number(totalRow?.c ?? 0);
  const offset = (page - 1) * limit;
  const rows = await db.all<CandidateWordRow>(
    `SELECT w.id AS id, w.headword AS headword, w.phonetic_us AS phonetic_us, w.phonetic_uk AS phonetic_uk,
            w.meaning_zh AS meaning_zh, w.pos AS pos
     FROM words w
     WHERE ${whereSql}
     ORDER BY w.rank ASC, w.id ASC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );
  return {
    bank: { id: Number(bank.id), title: bank.title, kind: bank.kind, wordCount },
    words: rows.map((row) => ({
      id: Number(row.id),
      headword: row.headword,
      phoneticUs: row.phonetic_us,
      phoneticUk: row.phonetic_uk,
      meaningZh: row.meaning_zh,
      pos: row.pos,
    })),
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    filters: { q },
  };
}

async function hasActiveProgressSession(db: Db, userId: number, bankId: number): Promise<boolean> {
  const row = await db.first<{ found: number }>(
    "SELECT 1 AS found FROM study_sessions WHERE user_id = ? AND bank_id = ? AND status = 'active' LIMIT 1",
    [userId, bankId],
  );
  return row !== null;
}

export async function addAdminProgressWords(
  db: Db,
  userId: number,
  input: AddAdminProgressWordsInput,
  nowIso: string,
): Promise<AdminAddProgressWordsResult> {
  await findProgressUser(db, userId);
  await getAccessibleBank(db, userId, input.bankId);
  if (await hasActiveProgressSession(db, userId, input.bankId)) {
    throw appError(409, 'ACTIVE_SESSION_EXISTS', ACTIVE_SESSION_MESSAGE);
  }

  const wordIds = [...new Set(input.wordIds)];
  if (wordIds.length < 1 || wordIds.length > MAX_ADMIN_PROGRESS_WORD_IDS) {
    throw appError(400, 'VALIDATION_ERROR', '请选择 1–100 个不重复的单词');
  }
  const placeholders = wordIds.map(() => '?').join(',');
  const foundRows = await db.all<{ id: number }>(
    `SELECT id FROM words WHERE bank_id = ? AND id IN (${placeholders})`,
    [input.bankId, ...wordIds],
  );
  const found = new Set(foundRows.map((row) => Number(row.id)));
  const missing = wordIds.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw appError(404, 'WORD_NOT_FOUND', WORD_NOT_IN_BANK_MESSAGE, { wordIds: missing });
  }

  const statement: SqlStatement = {
    sql: `INSERT OR IGNORE INTO user_words
            (user_id, word_id, bank_id, status, first_queued_at, first_heard_at, learned_on, learned_at, created_at, updated_at)
          SELECT ?, w.id, w.bank_id, 'known', NULL, NULL, NULL, NULL, ?, ?
          FROM words w
          WHERE w.bank_id = ? AND w.id IN (${placeholders})
            AND NOT EXISTS (
              SELECT 1 FROM study_sessions ss
              WHERE ss.user_id = ? AND ss.bank_id = ? AND ss.status = 'active'
            )`,
    params: [userId, nowIso, nowIso, input.bankId, ...wordIds, userId, input.bankId],
  };
  let results = await db.batch([statement]);
  let added = rowChanges(results[0]!);
  if (added === 0) {
    if (await hasActiveProgressSession(db, userId, input.bankId)) {
      throw appError(409, 'ACTIVE_SESSION_EXISTS', ACTIVE_SESSION_MESSAGE);
    }
    // A conflicting session may have ended between the conditional insert and
    // the check above. Retry once: the insert itself is still protected by
    // NOT EXISTS(active session), and OR IGNORE makes it idempotent.
    results = await db.batch([statement]);
    added = rowChanges(results[0]!);
    if (added === 0 && await hasActiveProgressSession(db, userId, input.bankId)) {
      throw appError(409, 'ACTIVE_SESSION_EXISTS', ACTIVE_SESSION_MESSAGE);
    }
  }

  return {
    ok: true,
    added,
    skipped: wordIds.length - added,
    summary: await getAdminProgressSummary(db, userId),
  };
}

export async function deleteAdminProgressWord(
  db: Db,
  userId: number,
  wordId: number,
): Promise<AdminRemoveProgressWordResult> {
  await findProgressUser(db, userId);
  const progress = await db.first<{ word_id: number; bank_id: number }>(
    `SELECT uw.word_id AS word_id, uw.bank_id AS bank_id
     FROM user_words uw JOIN banks b ON b.id = uw.bank_id
     WHERE uw.user_id = ? AND uw.word_id = ? AND (b.kind = 'official' OR (b.kind = 'custom' AND b.owner_user_id = ?))`,
    [userId, wordId, userId],
  );
  if (!progress) throw appError(404, 'PROGRESS_WORD_NOT_FOUND', PROGRESS_WORD_NOT_FOUND_MESSAGE);
  const bankId = Number(progress.bank_id);
  if (await hasActiveProgressSession(db, userId, bankId)) {
    throw appError(409, 'ACTIVE_SESSION_EXISTS', ACTIVE_SESSION_MESSAGE);
  }

  const guard = "NOT EXISTS (SELECT 1 FROM study_sessions ss WHERE ss.user_id = ? AND ss.bank_id = ? AND ss.status = 'active')";
  const statements: SqlStatement[] = [
    {
      sql: `DELETE FROM anti_occurrences WHERE user_id = ? AND word_id = ? AND ${guard}`,
      params: [userId, wordId, userId, bankId],
    },
    {
      sql: `DELETE FROM anti_cycles WHERE user_id = ? AND word_id = ? AND ${guard}`,
      params: [userId, wordId, userId, bankId],
    },
    {
      sql: `DELETE FROM anti_day_answers WHERE user_id = ? AND word_id = ? AND ${guard}`,
      params: [userId, wordId, userId, bankId],
    },
    {
      sql: `DELETE FROM user_words WHERE user_id = ? AND word_id = ? AND ${guard}`,
      params: [userId, wordId, userId, bankId],
    },
  ];
  let results = await db.batch(statements);
  let removed = rowChanges(results[results.length - 1]!);
  if (removed === 0) {
    if (await hasActiveProgressSession(db, userId, bankId)) {
      throw appError(409, 'ACTIVE_SESSION_EXISTS', ACTIVE_SESSION_MESSAGE);
    }
    // Retry once if the guard blocked the batch because an active session
    // ended before this read; otherwise the row was already removed.
    results = await db.batch(statements);
    removed = rowChanges(results[results.length - 1]!);
    if (removed === 0) {
      if (await hasActiveProgressSession(db, userId, bankId)) {
        throw appError(409, 'ACTIVE_SESSION_EXISTS', ACTIVE_SESSION_MESSAGE);
      }
      throw appError(404, 'PROGRESS_WORD_NOT_FOUND', PROGRESS_WORD_NOT_FOUND_MESSAGE);
    }
  }
  return {
    ok: true,
    removed: 1,
    summary: await getAdminProgressSummary(db, userId),
  };
}
