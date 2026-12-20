import { randomUUID } from 'node:crypto';
import { isValidHeadword, normalizeHeadword, parseWordInputText } from '@easily/shared';
import type { Db, SqlStatement } from '../db.ts';
import { rowChanges } from '../db.ts';
import { appError } from '../errors.ts';
import type { BankApi, BankRow, SettingsRow, WordRow } from '../types.ts';
import { bankWordCount, mapBank } from './bankAccess.ts';
import type {
  AddWordsResult,
  CustomBankDeleteResponse,
  CustomBankDetailResponse,
  CustomBankPatch,
  CustomWordApi,
  CustomWordPatch,
  ExportFile,
  ExportFormat,
  ImportFormat,
  ImportWordsResult,
  InvalidWordEntry,
} from './customBankTypes.ts';

export const MAX_CUSTOM_BANKS_PER_USER = 50;
export const MAX_WORDS_PER_BANK = 20000;
export const MAX_BATCH_WORDS = 2000;
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
export const MAX_IMPORT_WORDS = 2000;
export const CUSTOM_BANK_TITLE_MAX = 80;
export const CUSTOM_BANK_DESCRIPTION_MAX = 500;

const INVALID_HEADWORD_REASON = '不是有效的英文单词';
const INVALID_INPUT_REASON = '格式不正确';

const CSV_HEADER = ['headword', 'phoneticUs', 'phoneticUk', 'pos', 'meaningZh'] as const;

/** Bound parameter chunks used for bulk word writes / deletes (D1-friendly). */
const DELETE_CHUNK_SIZE = 500;
const INSERT_MAX_ROWS = 500;
const INSERT_MAX_JSON_BYTES = 96 * 1024;

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error
    ? `${error.message} ${error.cause instanceof Error ? error.cause.message : ''}`
    : String(error);
  return /UNIQUE/i.test(message);
}

export function mapCustomWord(row: WordRow): CustomWordApi {
  return {
    id: row.id,
    headword: row.headword,
    normalized: row.normalized,
    phoneticUs: row.phonetic_us,
    phoneticUk: row.phonetic_uk,
    meaningZh: row.meaning_zh,
    pos: row.pos,
    enrichmentStatus: row.enrichment_status,
    createdAt: row.created_at,
  };
}

export async function mapCustomBank(db: Db, row: BankRow): Promise<BankApi> {
  return mapBank(row, await bankWordCount(db, row.id));
}

/** Returns the bank only when it is a custom bank owned by the given user. */
export async function findOwnedCustomBank(db: Db, userId: number, bankId: number): Promise<BankRow | null> {
  return await db.first<BankRow>(
    "SELECT * FROM banks WHERE id = ? AND kind = 'custom' AND owner_user_id = ?",
    [bankId, userId],
  );
}

export async function pendingWordCount(db: Db, bankId: number): Promise<number> {
  const row = await db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM words WHERE bank_id = ? AND enrichment_status = 'pending'",
    [bankId],
  );
  return Number(row?.n ?? 0);
}

export async function hasActiveSession(db: Db, bankId: number): Promise<boolean> {
  const row = await db.first<{ id: number }>(
    "SELECT id FROM study_sessions WHERE bank_id = ? AND status = 'active' LIMIT 1",
    [bankId],
  );
  return row !== null;
}

export async function assertNoActiveSession(db: Db, bankId: number): Promise<void> {
  if (await hasActiveSession(db, bankId)) throw appError(409, 'BANK_HAS_ACTIVE_SESSION');
}

export async function createCustomBank(
  db: Db,
  userId: number,
  input: { title: string; description: string },
  nowIso: string,
): Promise<BankRow> {
  const slug = `custom-${randomUUID()}`;
  // The limit check is part of the INSERT itself so concurrent creates cannot
  // both slip past a separate SELECT COUNT(*) check.
  const result = await db.run(
    `INSERT INTO banks (slug, title, description, source_book_id, sort_order, kind, owner_user_id, version, created_at)
     SELECT ?, ?, ?, NULL, 0, 'custom', ?, NULL, ?
     WHERE (SELECT COUNT(*) FROM banks WHERE kind = 'custom' AND owner_user_id = ?) < ?`,
    [slug, input.title, input.description, userId, nowIso, userId, MAX_CUSTOM_BANKS_PER_USER],
  );
  if (rowChanges(result) === 0) throw appError(422, 'CUSTOM_BANK_LIMIT');
  const row = await db.first<BankRow>('SELECT * FROM banks WHERE slug = ?', [slug]);
  if (!row) throw new Error('created custom bank not found');
  return row;
}

export async function updateCustomBank(db: Db, bankId: number, patch: CustomBankPatch): Promise<BankRow> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.title !== undefined) {
    sets.push('title = ?');
    params.push(patch.title);
  }
  if (patch.description !== undefined) {
    sets.push('description = ?');
    params.push(patch.description);
  }
  if (sets.length > 0) {
    params.push(bankId);
    const result = await db.run(`UPDATE banks SET ${sets.join(', ')} WHERE id = ?`, params);
    if (rowChanges(result) === 0) throw appError(404, 'CUSTOM_BANK_NOT_FOUND');
  }
  const row = await db.first<BankRow>('SELECT * FROM banks WHERE id = ?', [bankId]);
  if (!row) throw appError(404, 'CUSTOM_BANK_NOT_FOUND');
  return row;
}

/**
 * Delete a custom bank. Refuses when the bank has an active study session.
 * If it is the owner's current bank, switches to the first accessible other
 * bank (official first, then the owner's custom banks) or null. Cascades to
 * words and progress via foreign keys.
 *
 * D1 has no interactive transactions, so the guard is repeated inside every
 * statement of a single batch (one implicit transaction) and the settings
 * updates only happen when the same active-session guard allows the delete.
 */
export async function deleteCustomBank(
  db: Db,
  userId: number,
  bank: BankRow,
  nowIso: string,
): Promise<CustomBankDeleteResponse> {
  await assertNoActiveSession(db, bank.id);
  const settings = await db.first<SettingsRow>('SELECT * FROM user_settings WHERE user_id = ?', [userId]);
  let currentBankId = settings?.current_bank_id ?? null;
  let nextBankId: number | null = null;
  const switched = Boolean(settings && settings.current_bank_id === bank.id);
  if (switched) {
    const next = await db.first<{ id: number }>(
      `SELECT id FROM banks
       WHERE id <> ? AND (kind = 'official' OR (kind = 'custom' AND owner_user_id = ?))
       ORDER BY CASE kind WHEN 'official' THEN 0 ELSE 1 END, sort_order ASC, id ASC
       LIMIT 1`,
      [bank.id, userId],
    );
    nextBankId = next ? Number(next.id) : null;
    currentBankId = nextBankId;
  }

  const noActiveSession = "NOT EXISTS (SELECT 1 FROM study_sessions WHERE bank_id = ? AND status = 'active')";
  const statements: SqlStatement[] = [];
  if (switched) {
    statements.push({
      sql: `UPDATE user_settings SET current_bank_id = ?, updated_at = ?
            WHERE user_id = ? AND current_bank_id = ? AND ${noActiveSession}`,
      params: [nextBankId, nowIso, userId, bank.id, bank.id],
    });
  }
  // Defensive: no other user's settings should point at this private bank, but
  // clear stray references so the FK on user_settings.current_bank_id cannot
  // block the delete.
  statements.push({
    sql: `UPDATE user_settings SET current_bank_id = NULL, updated_at = ?
          WHERE current_bank_id = ? AND user_id <> ? AND ${noActiveSession}`,
    params: [nowIso, bank.id, userId, bank.id],
  });
  statements.push({
    sql: `DELETE FROM banks WHERE id = ? AND ${noActiveSession}`,
    params: [bank.id, bank.id],
  });

  let results = await db.batch(statements);
  if (rowChanges(results[results.length - 1]!) === 0) {
    if (await hasActiveSession(db, bank.id)) throw appError(409, 'BANK_HAS_ACTIVE_SESSION');
    // A session may have appeared and been resolved between the pre-check and
    // the batch; retry once when the bank is still there.
    const still = await db.first<{ id: number }>('SELECT id FROM banks WHERE id = ?', [bank.id]);
    if (still) {
      results = await db.batch(statements);
      if (rowChanges(results[results.length - 1]!) === 0) {
        if (await hasActiveSession(db, bank.id)) throw appError(409, 'BANK_HAS_ACTIVE_SESSION');
        throw appError(404, 'CUSTOM_BANK_NOT_FOUND');
      }
    } else {
      throw appError(404, 'CUSTOM_BANK_NOT_FOUND');
    }
  }
  return { ok: true, currentBankId };
}

function escapeLike(value: string): string {
  return value.replace(/[!%_]/g, '!$&');
}

export async function getCustomBankDetail(
  db: Db,
  bank: BankRow,
  query: { q: string; limit: number; offset: number },
): Promise<CustomBankDetailResponse> {
  const total = await bankWordCount(db, bank.id);
  const pendingEnrichment = await pendingWordCount(db, bank.id);
  const q = query.q.trim();
  let filteredTotal = total;
  let rows: WordRow[];
  if (q.length > 0) {
    const pattern = `%${escapeLike(q)}%`;
    const where =
      "bank_id = ? AND (headword LIKE ? ESCAPE '!' OR normalized LIKE ? ESCAPE '!' OR meaning_zh LIKE ? ESCAPE '!')";
    const countRow = await db.first<{ n: number }>(
      `SELECT COUNT(*) AS n FROM words WHERE ${where}`,
      [bank.id, pattern, pattern, pattern],
    );
    filteredTotal = Number(countRow?.n ?? 0);
    rows = await db.all<WordRow>(
      `SELECT * FROM words WHERE ${where} ORDER BY rank ASC, id ASC LIMIT ? OFFSET ?`,
      [bank.id, pattern, pattern, pattern, query.limit, query.offset],
    );
  } else {
    rows = await db.all<WordRow>(
      'SELECT * FROM words WHERE bank_id = ? ORDER BY rank ASC, id ASC LIMIT ? OFFSET ?',
      [bank.id, query.limit, query.offset],
    );
  }
  return {
    bank: mapBank(bank, total),
    words: rows.map(mapCustomWord),
    total,
    filteredTotal,
    pendingEnrichment,
  };
}

interface PreparedWord {
  headword: string;
  normalized: string;
  meaningZh: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  pos: string | null;
  definitionsJson: string;
  examplesJson: string;
}

type ParsedWordEntry =
  | { ok: true; word: PreparedWord }
  | { ok: false; invalid: InvalidWordEntry };

function optionalText(value: unknown): { ok: boolean; value: string | null } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, value: null };
  const trimmed = value.trim();
  return { ok: true, value: trimmed.length > 0 ? trimmed : null };
}

function invalidEntryValue(item: unknown): string {
  if (typeof item === 'string') return item.slice(0, 160);
  if (item === null || item === undefined) return String(item);
  if (typeof item === 'object') {
    try {
      return JSON.stringify(item).slice(0, 160);
    } catch {
      return '[object]';
    }
  }
  return String(item).slice(0, 160);
}

/**
 * Validate one add/import entry. Strings become bare headwords; objects may
 * carry meaningZh / phoneticUs / phoneticUk / pos / definitions / examples.
 * A user supplied meaningZh marks the word as done and seeds definitions_json.
 */
export function parseWordEntry(item: unknown): ParsedWordEntry {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    if (!isValidHeadword(trimmed)) {
      return { ok: false, invalid: { value: item.slice(0, 160), reason: INVALID_HEADWORD_REASON } };
    }
    return {
      ok: true,
      word: {
        headword: trimmed,
        normalized: normalizeHeadword(trimmed),
        meaningZh: '',
        phoneticUs: null,
        phoneticUk: null,
        pos: null,
        definitionsJson: '[]',
        examplesJson: '[]',
      },
    };
  }
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    return { ok: false, invalid: { value: invalidEntryValue(item), reason: INVALID_INPUT_REASON } };
  }
  const obj = item as Record<string, unknown>;
  const rawHeadword = obj.headword;
  if (typeof rawHeadword !== 'string' || !isValidHeadword(rawHeadword.trim())) {
    const value = typeof rawHeadword === 'string'
      ? rawHeadword.slice(0, 160)
      : rawHeadword === undefined || rawHeadword === null
        ? ''
        : String(rawHeadword).slice(0, 160);
    return { ok: false, invalid: { value, reason: INVALID_HEADWORD_REASON } };
  }
  const headword = rawHeadword.trim();
  const meaning = optionalText(obj.meaningZh);
  const us = optionalText(obj.phoneticUs);
  const uk = optionalText(obj.phoneticUk);
  const pos = optionalText(obj.pos);
  if (!meaning.ok || !us.ok || !uk.ok || !pos.ok) {
    return { ok: false, invalid: { value: headword, reason: INVALID_INPUT_REASON } };
  }
  let definitions: unknown[] | null = null;
  if (obj.definitions !== undefined && obj.definitions !== null) {
    if (!Array.isArray(obj.definitions)) {
      return { ok: false, invalid: { value: headword, reason: INVALID_INPUT_REASON } };
    }
    definitions = obj.definitions;
  }
  let examples: unknown[] | null = null;
  if (obj.examples !== undefined && obj.examples !== null) {
    if (!Array.isArray(obj.examples)) {
      return { ok: false, invalid: { value: headword, reason: INVALID_INPUT_REASON } };
    }
    examples = obj.examples;
  }
  const meaningZh = meaning.value ?? '';
  let definitionsJson = '[]';
  if (definitions && definitions.length > 0) {
    definitionsJson = JSON.stringify(definitions);
  } else if (meaningZh.length > 0) {
    const basic: { zh: string; pos?: string } = { zh: meaningZh };
    if (pos.value) basic.pos = pos.value;
    definitionsJson = JSON.stringify([basic]);
  }
  return {
    ok: true,
    word: {
      headword,
      normalized: normalizeHeadword(headword),
      meaningZh,
      phoneticUs: us.value,
      phoneticUk: uk.value,
      pos: pos.value,
      definitionsJson,
      examplesJson: examples ? JSON.stringify(examples) : '[]',
    },
  };
}

export interface AddWordsInternalResult extends AddWordsResult {
  pendingIds: number[];
  total: number;
}

export interface ImportWordsInternalResult extends ImportWordsResult {
  pendingIds: number[];
}

interface InsertedWordRow {
  id: number;
  enrichment_status: string;
}

interface PreparedInsertEntry {
  headword: string;
  normalized: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  meaningZh: string;
  pos: string | null;
  definitionsJson: string;
  examplesJson: string;
  enrichmentStatus: 'pending' | 'done';
  enrichedAt: string | null;
}

const INSERT_WORDS_SQL = `INSERT INTO words (
  bank_id, rank, headword, normalized, phonetic_us, phonetic_uk, meaning_zh, pos,
  definitions_json, examples_json, synonyms_json, phrases_json,
  enrichment_status, enriched_at, created_at
)
SELECT
  ?, ? + CAST(j.key AS INTEGER) + 1,
  json_extract(j.value, '$.headword'),
  json_extract(j.value, '$.normalized'),
  json_extract(j.value, '$.phoneticUs'),
  json_extract(j.value, '$.phoneticUk'),
  json_extract(j.value, '$.meaningZh'),
  json_extract(j.value, '$.pos'),
  json_extract(j.value, '$.definitionsJson'),
  json_extract(j.value, '$.examplesJson'),
  '[]', '[]',
  json_extract(j.value, '$.enrichmentStatus'),
  json_extract(j.value, '$.enrichedAt'),
  ?
FROM json_each(?) AS j
WHERE (SELECT COUNT(*) FROM words WHERE bank_id = ?) + CAST(j.key AS INTEGER) < ?
ON CONFLICT(bank_id, normalized) DO NOTHING
RETURNING id, enrichment_status`;

function chunkInsertEntries(entries: PreparedInsertEntry[]): string[] {
  const encoder = new TextEncoder();
  const chunks: string[] = [];
  let current: PreparedInsertEntry[] = [];
  let currentBytes = 2;
  const flush = (): void => {
    if (current.length === 0) return;
    chunks.push(JSON.stringify(current));
    current = [];
    currentBytes = 2;
  };
  for (const entry of entries) {
    const bytes = encoder.encode(JSON.stringify(entry)).byteLength + 1;
    if (current.length > 0 && (current.length >= INSERT_MAX_ROWS || currentBytes + bytes > INSERT_MAX_JSON_BYTES)) {
      flush();
    }
    current.push(entry);
    currentBytes += bytes;
  }
  flush();
  return chunks;
}

/**
 * Add words to a custom bank. Invalid entries are reported but do not count
 * as added/skipped; duplicates (within the batch or already in the bank) are
 * skipped. The whole batch is rejected when it would push the bank past
 * 20000 words.
 *
 * All validation and the capacity check happen before any write. The writes
 * are multi-row INSERT ... SELECT statements executed in one D1 batch (one
 * implicit transaction), so a failing statement cannot leave half the batch
 * behind. Every row also carries the 20000-row guard so concurrent writers
 * cannot push a bank over the limit.
 */
export async function addWordsToBank(
  db: Db,
  bankId: number,
  items: unknown[],
  nowIso: string,
): Promise<AddWordsInternalResult> {
  const invalid: InvalidWordEntry[] = [];
  const prepared: PreparedWord[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const item of items) {
    const outcome = parseWordEntry(item);
    if (!outcome.ok) {
      invalid.push(outcome.invalid);
      continue;
    }
    if (seen.has(outcome.word.normalized)) {
      skipped += 1;
      continue;
    }
    seen.add(outcome.word.normalized);
    prepared.push(outcome.word);
  }

  const stats = await db.first<{ n: number; max_rank: number }>(
    'SELECT COUNT(*) AS n, COALESCE(MAX(rank), 0) AS max_rank FROM words WHERE bank_id = ?',
    [bankId],
  );
  const existingCount = Number(stats?.n ?? 0);
  const baseRank = Number(stats?.max_rank ?? 0);

  let existing = new Set<string>();
  if (prepared.length > 0) {
    const rows = await db.all<{ normalized: string }>(
      'SELECT normalized FROM words WHERE bank_id = ? AND normalized IN (SELECT value FROM json_each(?))',
      [bankId, JSON.stringify(prepared.map((word) => word.normalized))],
    );
    existing = new Set(rows.map((row) => row.normalized));
  }
  const toInsert = prepared.filter((word) => !existing.has(word.normalized));
  // Every valid unique candidate is either inserted, already present, or a
  // duplicate of an existing row.
  skipped += prepared.length - toInsert.length;

  if (existingCount + toInsert.length > MAX_WORDS_PER_BANK) {
    throw appError(422, 'CUSTOM_BANK_WORD_LIMIT');
  }
  if (toInsert.length === 0) {
    return {
      added: 0,
      skipped,
      invalid,
      pendingEnrichment: await pendingWordCount(db, bankId),
      pendingIds: [],
      total: await bankWordCount(db, bankId),
    };
  }

  const entries: PreparedInsertEntry[] = toInsert.map((word) => {
    const hasMeaning = word.meaningZh.length > 0;
    return {
      headword: word.headword,
      normalized: word.normalized,
      phoneticUs: word.phoneticUs,
      phoneticUk: word.phoneticUk,
      meaningZh: word.meaningZh,
      pos: word.pos,
      definitionsJson: word.definitionsJson,
      examplesJson: word.examplesJson,
      enrichmentStatus: hasMeaning ? 'done' : 'pending',
      enrichedAt: hasMeaning ? nowIso : null,
    };
  });

  const statements: SqlStatement[] = chunkInsertEntries(entries).map((chunkJson) => ({
    sql: INSERT_WORDS_SQL,
    params: [bankId, baseRank, nowIso, chunkJson, bankId, MAX_WORDS_PER_BANK],
  }));
  const results = await db.batch(statements);
  const inserted: InsertedWordRow[] = [];
  for (const result of results) {
    const rows = Array.isArray(result.results) ? result.results as InsertedWordRow[] : [];
    for (const row of rows) inserted.push(row);
  }
  const added = inserted.length;
  // Rows skipped by the uniqueness/capacity guard (concurrent writers).
  skipped += toInsert.length - added;
  const pendingIds = inserted
    .filter((row) => row.enrichment_status === 'pending')
    .map((row) => Number(row.id));
  return {
    added,
    skipped,
    invalid,
    pendingEnrichment: await pendingWordCount(db, bankId),
    pendingIds,
    total: await bankWordCount(db, bankId),
  };
}

// ---------------------------------------------------------------------------
// CSV parsing / serialization
// ---------------------------------------------------------------------------

/** RFC 4180-style parser: quoted fields, doubled quotes, embedded newlines. */
export function parseCsvRows(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }
  if (inQuotes) throw new Error('CSV_INVALID: unterminated quoted field');
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function normalizeCsvHeader(name: string): string {
  return name.replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[\s_-]+/g, '');
}

function parseImportJson(content: string): unknown[] {
  const text = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw appError(400, 'IMPORT_INVALID');
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed !== null && typeof parsed === 'object') {
    const words = (parsed as Record<string, unknown>).words;
    if (Array.isArray(words)) return words;
  }
  throw appError(400, 'IMPORT_INVALID');
}

function parseImportCsv(content: string): unknown[] {
  let rows: string[][];
  try {
    rows = parseCsvRows(content);
  } catch {
    throw appError(400, 'IMPORT_INVALID');
  }
  const nonEmpty = rows.filter((row) => row.some((cell) => cell.trim().length > 0));
  if (nonEmpty.length === 0) throw appError(400, 'IMPORT_INVALID');
  const headerRow = nonEmpty[0]!;
  const header = headerRow.map(normalizeCsvHeader);
  const colIndex = new Map<string, number>();
  header.forEach((name, index) => {
    if (name.length > 0 && !colIndex.has(name)) colIndex.set(name, index);
  });
  if (!colIndex.has('headword')) throw appError(400, 'IMPORT_INVALID');
  const items: unknown[] = [];
  for (const row of nonEmpty.slice(1)) {
    const get = (name: string): string => {
      const index = colIndex.get(name);
      if (index === undefined) return '';
      return (row[index] ?? '').trim();
    };
    const item: Record<string, unknown> = { headword: get('headword') };
    const meaningZh = get('meaningzh');
    const phoneticUs = get('phoneticus');
    const phoneticUk = get('phoneticuk');
    const pos = get('pos');
    if (meaningZh.length > 0) item.meaningZh = meaningZh;
    if (phoneticUs.length > 0) item.phoneticUs = phoneticUs;
    if (phoneticUk.length > 0) item.phoneticUk = phoneticUk;
    if (pos.length > 0) item.pos = pos;
    items.push(item);
  }
  return items;
}

/**
 * Import words into an existing custom bank (merge only). Supports json
 * ({title?, description?, words:[...]} or an array), csv (with header) and
 * pasted text (parseWordInputText).
 */
export async function importWordsIntoBank(
  db: Db,
  bankId: number,
  format: ImportFormat,
  content: string,
  nowIso: string,
): Promise<ImportWordsInternalResult> {
  if (new TextEncoder().encode(content).byteLength > MAX_IMPORT_BYTES) throw appError(413, 'IMPORT_TOO_LARGE');
  let items: unknown[];
  let extraSkipped = 0;
  let extraInvalid: InvalidWordEntry[] = [];
  let parsedCount = 0;
  if (format === 'json') {
    items = parseImportJson(content);
    parsedCount = items.length;
  } else if (format === 'csv') {
    items = parseImportCsv(content);
    parsedCount = items.length;
  } else if (format === 'text') {
    const parsed = parseWordInputText(content);
    items = parsed.words;
    extraSkipped = parsed.duplicates.length;
    extraInvalid = parsed.invalid.map((value) => ({ value, reason: INVALID_HEADWORD_REASON }));
    parsedCount = parsed.words.length + parsed.duplicates.length + parsed.invalid.length;
  } else {
    throw appError(400, 'IMPORT_INVALID');
  }
  if (parsedCount > MAX_IMPORT_WORDS) throw appError(422, 'IMPORT_TOO_LARGE');
  const result = await addWordsToBank(db, bankId, items, nowIso);
  return {
    added: result.added,
    skipped: result.skipped + extraSkipped,
    invalid: [...extraInvalid, ...result.invalid],
    pendingEnrichment: result.pendingEnrichment,
    // `total` is the number of entries parsed from the import (matches the
    // add + skipped + invalid breakdown shown after an import).
    total: parsedCount,
    pendingIds: result.pendingIds,
  };
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value) || /^\s|\s$/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export async function exportCustomBank(
  db: Db,
  bank: BankRow,
  format: ExportFormat,
  nowIso: string,
): Promise<ExportFile> {
  const rows = await db.all<WordRow>(
    'SELECT * FROM words WHERE bank_id = ? ORDER BY rank ASC, id ASC',
    [bank.id],
  );
  if (format === 'csv') {
    const lines = [CSV_HEADER.join(',')];
    for (const row of rows) {
      lines.push(
        [row.headword, row.phonetic_us ?? '', row.phonetic_uk ?? '', row.pos ?? '', row.meaning_zh]
          .map(csvEscape)
          .join(','),
      );
    }
    return {
      filename: `wordbook-${bank.id}.csv`,
      contentType: 'text/csv; charset=utf-8',
      body: `\uFEFF${lines.join('\r\n')}\r\n`,
    };
  }
  const payload = {
    schemaVersion: 1,
    title: bank.title,
    description: bank.description,
    exportedAt: nowIso,
    words: rows.map((row) => ({
      headword: row.headword,
      phoneticUs: row.phonetic_us,
      phoneticUk: row.phonetic_uk,
      pos: row.pos,
      meaningZh: row.meaning_zh,
    })),
  };
  return {
    filename: `wordbook-${bank.id}.json`,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify(payload, null, 2),
  };
}

// ---------------------------------------------------------------------------
// Edit / delete words
// ---------------------------------------------------------------------------

function cleanNullable(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Edit a word in place (id and progress are preserved). Changing the headword
 * recomputes normalized and enforces uniqueness inside the bank (409).
 * Supplying meaningZh marks the word done; a pending/failed word whose
 * headword changed is queued for enrichment again.
 *
 * Only the fields present in the patch are written, so an enrichment result
 * that lands concurrently is not clobbered by a phonetic-only edit.
 */
export async function updateCustomWord(
  db: Db,
  bank: BankRow,
  wordId: number,
  patch: CustomWordPatch,
  nowIso: string,
): Promise<{ word: CustomWordApi; requeue: boolean }> {
  const row = await db.first<WordRow>('SELECT * FROM words WHERE id = ? AND bank_id = ?', [wordId, bank.id]);
  if (!row) throw appError(404, 'WORD_NOT_FOUND');

  let headword = row.headword;
  let normalized = row.normalized;
  let headwordChanged = false;
  if (patch.headword !== undefined) {
    const trimmed = patch.headword.trim();
    if (!isValidHeadword(trimmed)) {
      throw appError(400, 'VALIDATION_ERROR', '单词格式不合法', { field: 'headword' });
    }
    const nextNormalized = normalizeHeadword(trimmed);
    if (nextNormalized !== row.normalized) {
      const conflict = await db.first<{ id: number }>(
        'SELECT id FROM words WHERE bank_id = ? AND normalized = ? AND id <> ?',
        [bank.id, nextNormalized, wordId],
      );
      if (conflict) throw appError(409, 'DUPLICATE_WORD');
    }
    headword = trimmed;
    normalized = nextNormalized;
    headwordChanged = trimmed !== row.headword;
  }

  const meaningProvided = patch.meaningZh !== undefined;
  const meaningZh = meaningProvided ? patch.meaningZh!.trim() : row.meaning_zh;
  const phoneticUs = patch.phoneticUs !== undefined ? cleanNullable(patch.phoneticUs) : row.phonetic_us;
  const phoneticUk = patch.phoneticUk !== undefined ? cleanNullable(patch.phoneticUk) : row.phonetic_uk;
  const pos = patch.pos !== undefined ? cleanNullable(patch.pos) : row.pos;

  let definitionsJson = row.definitions_json;
  if (meaningProvided) {
    if (meaningZh.length > 0) {
      const basic: { zh: string; pos?: string } = { zh: meaningZh };
      if (pos) basic.pos = pos;
      definitionsJson = JSON.stringify([basic]);
    } else {
      definitionsJson = '[]';
    }
  }

  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.headword !== undefined) {
    sets.push('headword = ?', 'normalized = ?');
    params.push(headword, normalized);
  }
  if (patch.phoneticUs !== undefined) {
    sets.push('phonetic_us = ?');
    params.push(phoneticUs);
  }
  if (patch.phoneticUk !== undefined) {
    sets.push('phonetic_uk = ?');
    params.push(phoneticUk);
  }
  if (patch.pos !== undefined) {
    sets.push('pos = ?');
    params.push(pos);
  }
  if (meaningProvided) {
    sets.push('meaning_zh = ?', 'definitions_json = ?', "enrichment_status = 'done'", 'enriched_at = ?');
    params.push(meaningZh, definitionsJson, nowIso);
  } else if (headwordChanged) {
    sets.push(
      "enrichment_status = CASE WHEN enrichment_status <> 'done' THEN 'pending' ELSE enrichment_status END",
      "enriched_at = CASE WHEN enrichment_status <> 'done' THEN NULL ELSE enriched_at END",
    );
  }
  if (sets.length > 0) {
    params.push(wordId, bank.id);
    try {
      await db.run(`UPDATE words SET ${sets.join(', ')} WHERE id = ? AND bank_id = ?`, params);
    } catch (error) {
      if (isUniqueConstraintError(error)) throw appError(409, 'DUPLICATE_WORD');
      throw error;
    }
  }
  const updated = await db.first<WordRow>('SELECT * FROM words WHERE id = ? AND bank_id = ?', [wordId, bank.id]);
  if (!updated) throw appError(404, 'WORD_NOT_FOUND');
  const requeue = !meaningProvided && headwordChanged && updated.enrichment_status === 'pending';
  return { word: mapCustomWord(updated), requeue };
}

export async function deleteCustomWord(db: Db, bank: BankRow, wordId: number): Promise<{ ok: true }> {
  await assertNoActiveSession(db, bank.id);
  const result = await db.run(
    `DELETE FROM words WHERE id = ? AND bank_id = ?
       AND NOT EXISTS (SELECT 1 FROM study_sessions WHERE bank_id = ? AND status = 'active')`,
    [wordId, bank.id, bank.id],
  );
  if (rowChanges(result) === 0) {
    if (await hasActiveSession(db, bank.id)) throw appError(409, 'BANK_HAS_ACTIVE_SESSION');
    throw appError(404, 'WORD_NOT_FOUND');
  }
  return { ok: true };
}

export async function deleteCustomWordsBatch(db: Db, bank: BankRow, wordIds: number[]): Promise<{ deleted: number }> {
  await assertNoActiveSession(db, bank.id);
  const unique = [...new Set(wordIds)];
  if (unique.length === 0) return { deleted: 0 };
  const statements: SqlStatement[] = [];
  for (let i = 0; i < unique.length; i += DELETE_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + DELETE_CHUNK_SIZE);
    statements.push({
      sql: `DELETE FROM words WHERE bank_id = ? AND id IN (SELECT value FROM json_each(?))
              AND NOT EXISTS (SELECT 1 FROM study_sessions WHERE bank_id = ? AND status = 'active')`,
      params: [bank.id, JSON.stringify(chunk), bank.id],
    });
  }
  const results = await db.batch(statements);
  let deleted = 0;
  for (const result of results) deleted += rowChanges(result);
  if (deleted === 0 && (await hasActiveSession(db, bank.id))) throw appError(409, 'BANK_HAS_ACTIVE_SESSION');
  return { deleted };
}

/** Put pending/failed words of a bank back into the enrichment queue. */
export async function requeueCustomBankWords(db: Db, bankId: number): Promise<{ queued: number; ids: number[] }> {
  const results = await db.batch([
    {
      sql: "UPDATE words SET enrichment_status = 'pending' WHERE bank_id = ? AND enrichment_status = 'failed'",
      params: [bankId],
    },
    {
      sql: "SELECT id FROM words WHERE bank_id = ? AND enrichment_status IN ('pending','failed') ORDER BY id ASC",
      params: [bankId],
    },
  ]);
  const rows = (Array.isArray(results[1]?.results) ? results[1]!.results : []) as Array<{ id: number }>;
  return { queued: rows.length, ids: rows.map((row) => Number(row.id)) };
}
