import { randomUUID } from 'node:crypto';
import { isValidHeadword, normalizeHeadword, parseWordInputText } from '@easily/shared';
import type { DB } from '../db/client.ts';
import { appError } from '../lib/errors.ts';
import type { BankApi, BankRow, SettingsRow, WordRow } from '../lib/rows.ts';
import { bankWordCount, mapBank } from './bankAccess.ts';
import type {
  AddWordsResult,
  CustomBankDeleteResponse,
  CustomBankDetailResponse,
  CustomBankPatch,
  CustomWordApi,
  CustomWordPatch,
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
const CSV_COLUMN_KEYS = ['headword', 'phoneticus', 'phoneticuk', 'pos', 'meaningzh'] as const;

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

export function mapCustomBank(db: DB, row: BankRow): BankApi {
  return mapBank(row, bankWordCount(db, row.id));
}

/** Returns the bank only when it is a custom bank owned by the given user. */
export function findOwnedCustomBank(db: DB, userId: number, bankId: number): BankRow | undefined {
  const row = db.prepare('SELECT * FROM banks WHERE id = ?').get(bankId) as BankRow | undefined;
  if (!row || row.kind !== 'custom' || row.owner_user_id !== userId) return undefined;
  return row;
}

export function pendingWordCount(db: DB, bankId: number): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM words WHERE bank_id = ? AND enrichment_status = 'pending'")
    .get(bankId) as { n: number };
  return Number(row.n);
}

export function hasActiveSession(db: DB, bankId: number): boolean {
  const row = db
    .prepare("SELECT id FROM study_sessions WHERE bank_id = ? AND status = 'active' LIMIT 1")
    .get(bankId) as { id: number } | undefined;
  return row !== undefined;
}

export function assertNoActiveSession(db: DB, bankId: number): void {
  if (hasActiveSession(db, bankId)) throw appError(409, 'BANK_HAS_ACTIVE_SESSION');
}

export function createCustomBank(
  db: DB,
  userId: number,
  input: { title: string; description: string },
  nowIso: string,
): BankRow {
  const tx = db.transaction((): BankRow => {
    const count = Number(
      (db
        .prepare("SELECT COUNT(*) AS n FROM banks WHERE kind = 'custom' AND owner_user_id = ?")
        .get(userId) as { n: number }).n,
    );
    if (count >= MAX_CUSTOM_BANKS_PER_USER) throw appError(422, 'CUSTOM_BANK_LIMIT');
    const slug = `custom-${randomUUID()}`;
    const info = db
      .prepare(
        `INSERT INTO banks (slug, title, description, source_book_id, sort_order, kind, owner_user_id, version, created_at)
         VALUES (?, ?, ?, NULL, 0, 'custom', ?, NULL, ?)`,
      )
      .run(slug, input.title, input.description, userId, nowIso);
    return db.prepare('SELECT * FROM banks WHERE id = ?').get(Number(info.lastInsertRowid)) as BankRow;
  });
  return tx();
}

export function updateCustomBank(db: DB, bankId: number, patch: CustomBankPatch): BankRow {
  if (patch.title !== undefined) {
    db.prepare('UPDATE banks SET title = ? WHERE id = ?').run(patch.title, bankId);
  }
  if (patch.description !== undefined) {
    db.prepare('UPDATE banks SET description = ? WHERE id = ?').run(patch.description, bankId);
  }
  return db.prepare('SELECT * FROM banks WHERE id = ?').get(bankId) as BankRow;
}

/**
 * Delete a custom bank. Refuses when the bank has an active study session.
 * If it is the owner's current bank, switches to the first accessible other
 * bank (official first, then the owner's custom banks) or null. Cascades to
 * words and progress via foreign keys.
 */
export function deleteCustomBank(
  db: DB,
  userId: number,
  bank: BankRow,
  nowIso: string,
): CustomBankDeleteResponse {
  const tx = db.transaction((): CustomBankDeleteResponse => {
    assertNoActiveSession(db, bank.id);
    const settings = db
      .prepare('SELECT * FROM user_settings WHERE user_id = ?')
      .get(userId) as SettingsRow | undefined;
    let currentBankId = settings?.current_bank_id ?? null;
    if (settings && settings.current_bank_id === bank.id) {
      const next = db
        .prepare(
          `SELECT id FROM banks
           WHERE id <> ? AND (kind = 'official' OR (kind = 'custom' AND owner_user_id = ?))
           ORDER BY CASE kind WHEN 'official' THEN 0 ELSE 1 END, sort_order ASC, id ASC
           LIMIT 1`,
        )
        .get(bank.id, userId) as { id: number } | undefined;
      currentBankId = next ? next.id : null;
      db.prepare('UPDATE user_settings SET current_bank_id = ?, updated_at = ? WHERE user_id = ?')
        .run(currentBankId, nowIso, userId);
    }
    // Defensive: no other user's settings should point at this private bank, but
    // clear stray references so the FK on user_settings.current_bank_id cannot
    // block the delete.
    db.prepare('UPDATE user_settings SET current_bank_id = NULL, updated_at = ? WHERE current_bank_id = ? AND user_id <> ?')
      .run(nowIso, bank.id, userId);
    db.prepare('DELETE FROM banks WHERE id = ?').run(bank.id);
    return { ok: true, currentBankId };
  });
  return tx();
}

function escapeLike(value: string): string {
  return value.replace(/[!%_]/g, '!$&');
}

export function getCustomBankDetail(
  db: DB,
  bank: BankRow,
  query: { q: string; limit: number; offset: number },
): CustomBankDetailResponse {
  const total = bankWordCount(db, bank.id);
  const pendingEnrichment = pendingWordCount(db, bank.id);
  const q = query.q.trim();
  let filteredTotal = total;
  let rows: WordRow[];
  if (q.length > 0) {
    const pattern = `%${escapeLike(q)}%`;
    const where =
      "bank_id = ? AND (headword LIKE ? ESCAPE '!' OR normalized LIKE ? ESCAPE '!' OR meaning_zh LIKE ? ESCAPE '!')";
    filteredTotal = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM words WHERE ${where}`).get(bank.id, pattern, pattern, pattern) as { n: number }).n,
    );
    rows = db
      .prepare(`SELECT * FROM words WHERE ${where} ORDER BY rank ASC, id ASC LIMIT ? OFFSET ?`)
      .all(bank.id, pattern, pattern, pattern, query.limit, query.offset) as WordRow[];
  } else {
    rows = db
      .prepare('SELECT * FROM words WHERE bank_id = ? ORDER BY rank ASC, id ASC LIMIT ? OFFSET ?')
      .all(bank.id, query.limit, query.offset) as WordRow[];
  }
  return {
    bank: mapCustomBank(db, bank),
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

/**
 * Add words to a custom bank. Invalid entries are reported but do not count
 * as added/skipped; duplicates (within the batch or already in the bank) are
 * skipped. The whole batch is rejected when it would push the bank past
 * 20000 words.
 */
export function addWordsToBank(
  db: DB,
  bankId: number,
  items: unknown[],
  nowIso: string,
): AddWordsInternalResult {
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

  const tx = db.transaction((): AddWordsInternalResult => {
    const existingCount = Number(
      (db.prepare('SELECT COUNT(*) AS n FROM words WHERE bank_id = ?').get(bankId) as { n: number }).n,
    );
    const existsStmt = db.prepare('SELECT 1 AS found FROM words WHERE bank_id = ? AND normalized = ?');
    const toInsert: PreparedWord[] = [];
    for (const word of prepared) {
      if (existsStmt.get(bankId, word.normalized)) {
        skipped += 1;
        continue;
      }
      toInsert.push(word);
    }
    if (existingCount + toInsert.length > MAX_WORDS_PER_BANK) {
      throw appError(422, 'CUSTOM_BANK_WORD_LIMIT');
    }
    let maxRank = Number(
      (db.prepare('SELECT COALESCE(MAX(rank), 0) AS m FROM words WHERE bank_id = ?').get(bankId) as { m: number }).m,
    );
    const insert = db.prepare(
      `INSERT INTO words (
         bank_id, rank, headword, normalized, phonetic_us, phonetic_uk, meaning_zh, pos,
         definitions_json, examples_json, synonyms_json, phrases_json,
         enrichment_status, enriched_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', ?, ?, ?)`,
    );
    const pendingIds: number[] = [];
    for (const word of toInsert) {
      maxRank += 1;
      const hasMeaning = word.meaningZh.length > 0;
      const info = insert.run(
        bankId,
        maxRank,
        word.headword,
        word.normalized,
        word.phoneticUs,
        word.phoneticUk,
        word.meaningZh,
        word.pos,
        word.definitionsJson,
        word.examplesJson,
        hasMeaning ? 'done' : 'pending',
        hasMeaning ? nowIso : null,
        nowIso,
      );
      if (!hasMeaning) pendingIds.push(Number(info.lastInsertRowid));
    }
    return {
      added: toInsert.length,
      skipped,
      invalid,
      pendingEnrichment: pendingWordCount(db, bankId),
      pendingIds,
      total: bankWordCount(db, bankId),
    };
  });
  return tx();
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
export function importWordsIntoBank(
  db: DB,
  bankId: number,
  format: ImportFormat,
  content: string,
  nowIso: string,
): ImportWordsInternalResult {
  if (Buffer.byteLength(content, 'utf8') > MAX_IMPORT_BYTES) throw appError(413, 'IMPORT_TOO_LARGE');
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
  const result = addWordsToBank(db, bankId, items, nowIso);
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

export interface ExportFile {
  filename: string;
  contentType: string;
  body: string;
}

export function exportCustomBank(
  db: DB,
  bank: BankRow,
  format: ExportFormat,
  nowIso: string,
): ExportFile {
  const rows = db
    .prepare('SELECT * FROM words WHERE bank_id = ? ORDER BY rank ASC, id ASC')
    .all(bank.id) as WordRow[];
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
 */
export function updateCustomWord(
  db: DB,
  bank: BankRow,
  wordId: number,
  patch: CustomWordPatch,
  nowIso: string,
): { word: CustomWordApi; requeue: boolean } {
  const row = db
    .prepare('SELECT * FROM words WHERE id = ? AND bank_id = ?')
    .get(wordId, bank.id) as WordRow | undefined;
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
      const conflict = db
        .prepare('SELECT id FROM words WHERE bank_id = ? AND normalized = ? AND id <> ?')
        .get(bank.id, nextNormalized, wordId) as { id: number } | undefined;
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

  let status = row.enrichment_status;
  let enrichedAt = row.enriched_at;
  let requeue = false;
  if (meaningProvided) {
    status = 'done';
    enrichedAt = nowIso;
  } else if (headwordChanged && row.enrichment_status !== 'done') {
    status = 'pending';
    enrichedAt = null;
    requeue = true;
  }

  try {
    db.prepare(
      `UPDATE words SET headword = ?, normalized = ?, phonetic_us = ?, phonetic_uk = ?, meaning_zh = ?, pos = ?,
         definitions_json = ?, enrichment_status = ?, enriched_at = ?
       WHERE id = ? AND bank_id = ?`,
    ).run(headword, normalized, phoneticUs, phoneticUk, meaningZh, pos, definitionsJson, status, enrichedAt, wordId, bank.id);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (message.includes('UNIQUE')) throw appError(409, 'DUPLICATE_WORD');
    throw error;
  }
  const updated = db.prepare('SELECT * FROM words WHERE id = ?').get(wordId) as WordRow;
  return { word: mapCustomWord(updated), requeue };
}

export function deleteCustomWord(db: DB, bank: BankRow, wordId: number): { ok: true } {
  const tx = db.transaction((): { ok: true } => {
    assertNoActiveSession(db, bank.id);
    const info = db.prepare('DELETE FROM words WHERE id = ? AND bank_id = ?').run(wordId, bank.id);
    if (Number(info.changes) === 0) throw appError(404, 'WORD_NOT_FOUND');
    return { ok: true };
  });
  return tx();
}

export function deleteCustomWordsBatch(db: DB, bank: BankRow, wordIds: number[]): { deleted: number } {
  const tx = db.transaction((): { deleted: number } => {
    assertNoActiveSession(db, bank.id);
    const unique = [...new Set(wordIds)];
    let deleted = 0;
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const placeholders = chunk.map(() => '?').join(',');
      const info = db
        .prepare(`DELETE FROM words WHERE bank_id = ? AND id IN (${placeholders})`)
        .run(bank.id, ...chunk);
      deleted += Number(info.changes);
    }
    return { deleted };
  });
  return tx();
}

/** Put pending/failed words of a bank back into the enrichment queue. */
export function requeueCustomBankWords(db: DB, bankId: number): { queued: number; ids: number[] } {
  const rows = db
    .prepare("SELECT id FROM words WHERE bank_id = ? AND enrichment_status IN ('pending','failed') ORDER BY id ASC")
    .all(bankId) as Array<{ id: number }>;
  if (rows.length === 0) return { queued: 0, ids: [] };
  db.prepare("UPDATE words SET enrichment_status = 'pending' WHERE bank_id = ? AND enrichment_status = 'failed'").run(bankId);
  return { queued: rows.length, ids: rows.map((row) => row.id) };
}
