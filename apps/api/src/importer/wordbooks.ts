import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import type { DB } from '../db/client.ts';
import { config, resolveFromRoot } from '../config.ts';

export interface ImportResult {
  banks: number;
  words: number;
  perBank: Array<{ slug: string; inserted: number; skipped: number }>;
}

/** One official wordbook entry from manifest v2. */
export interface ManifestBook {
  slug: string;
  title: string;
  description: string;
  sourceBookId: string | null;
  sortOrder: number;
  version: string;
  /** Relative (e.g. data/source-books/x.zip) or absolute http(s) URL. */
  zipUrl: string;
  sha256: string;
  fileSize: number;
  wordCount: number;
  /** If any manifest entry sets preload, local db:seed imports only preload=true books. */
  preload?: boolean;
}

/** Parsed data/source-books/manifest.json (schema version 2). */
export interface WordbookManifestV2 {
  schemaVersion: 2;
  updatedAt: string;
  books: ManifestBook[];
}

export class ManifestValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ManifestValidationError';
  }
}

/** Fatal error while opening/validating a wordbook zip container or its size limits. */
export class WordbookZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WordbookZipError';
  }
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Validate and normalize a manifest v2 payload (JSON string or parsed object).
 * Throws ManifestValidationError with a descriptive message on invalid data.
 * Books keep their manifest order.
 */
export function parseManifest(input: unknown): WordbookManifestV2 {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (error) {
      throw new ManifestValidationError(
        `manifest JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (!isRecord(raw)) throw new ManifestValidationError('manifest 必须是 JSON 对象');
  if (raw.schemaVersion !== 2) {
    throw new ManifestValidationError(
      `不支持的 manifest schemaVersion: ${String(raw.schemaVersion)}（仅支持 2）`,
    );
  }
  const updatedAt = nonEmptyString(raw.updatedAt);
  if (!updatedAt || Number.isNaN(Date.parse(updatedAt))) {
    throw new ManifestValidationError('manifest.updatedAt 必须是有效的 ISO 时间字符串');
  }
  if (!Array.isArray(raw.books) || raw.books.length === 0) {
    throw new ManifestValidationError('manifest.books 必须是非空数组');
  }

  const books: ManifestBook[] = [];
  const seenSlugs = new Set<string>();
  raw.books.forEach((item, index) => {
    const where = `manifest.books[${index}]`;
    if (!isRecord(item)) throw new ManifestValidationError(`${where} 必须是对象`);
    const slug = nonEmptyString(item.slug);
    if (!slug) throw new ManifestValidationError(`${where}.slug 必须是非空字符串`);
    if (seenSlugs.has(slug)) {
      throw new ManifestValidationError(`manifest.books 存在重复 slug: ${slug}`);
    }
    seenSlugs.add(slug);

    const title = nonEmptyString(item.title);
    if (!title) throw new ManifestValidationError(`${where}.title 必须是非空字符串 (${slug})`);

    let description = '';
    if (item.description !== undefined && item.description !== null) {
      if (typeof item.description !== 'string') {
        throw new ManifestValidationError(`${where}.description 必须是字符串 (${slug})`);
      }
      description = item.description.trim();
    }

    let sourceBookId: string | null = null;
    if (item.sourceBookId !== undefined && item.sourceBookId !== null) {
      sourceBookId = nonEmptyString(item.sourceBookId);
      if (!sourceBookId) {
        throw new ManifestValidationError(
          `${where}.sourceBookId 必须是非空字符串或 null (${slug})`,
        );
      }
    }

    let sortOrder = index + 1;
    if (item.sortOrder !== undefined) {
      if (typeof item.sortOrder !== 'number' || !Number.isFinite(item.sortOrder)) {
        throw new ManifestValidationError(`${where}.sortOrder 必须是数字 (${slug})`);
      }
      sortOrder = item.sortOrder;
    }

    const version = nonEmptyString(item.version);
    if (!version) throw new ManifestValidationError(`${where}.version 必须是非空字符串 (${slug})`);
    const zipUrl = nonEmptyString(item.zipUrl);
    if (!zipUrl) throw new ManifestValidationError(`${where}.zipUrl 必须是非空字符串 (${slug})`);
    const sha256 = nonEmptyString(item.sha256);
    if (!sha256 || !/^[a-f0-9]{64}$/i.test(sha256)) {
      throw new ManifestValidationError(
        `${where}.sha256 必须是 64 位十六进制 SHA-256 (${slug})`,
      );
    }
    const fileSize = nonNegativeInteger(item.fileSize);
    if (fileSize === null) {
      throw new ManifestValidationError(`${where}.fileSize 必须是非负整数 (${slug})`);
    }
    const wordCount = nonNegativeInteger(item.wordCount);
    if (wordCount === null) {
      throw new ManifestValidationError(`${where}.wordCount 必须是非负整数 (${slug})`);
    }
    let preload: boolean | undefined;
    if (item.preload !== undefined) {
      if (typeof item.preload !== 'boolean') {
        throw new ManifestValidationError(`${where}.preload 必须是布尔值 (${slug})`);
      }
      preload = item.preload;
    }

    books.push({
      slug,
      title,
      description,
      sourceBookId,
      sortOrder,
      version,
      zipUrl,
      sha256: sha256.toLowerCase(),
      fileSize,
      wordCount,
      ...(preload === undefined ? {} : { preload }),
    });
  });

  return { schemaVersion: 2, updatedAt, books };
}

/**
 * Read and validate the manifest v2 file. Defaults to
 * data/source-books/manifest.json (config.sourceBooksDir).
 */
export function readManifest(
  manifestPath: string = path.join(config.sourceBooksDir, 'manifest.json'),
): WordbookManifestV2 {
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Wordbook manifest not found: ${manifestPath}`);
  }
  return parseManifest(fs.readFileSync(manifestPath, 'utf8'));
}

/** SHA-256 hex digest of a local file (used to verify manifest integrity). */
export function computeFileSha256(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/** Resolve the local zip for a manifest book: repo-relative zipUrl, then source-books by basename. */
function resolveLocalZipPath(book: ManifestBook): string {
  const candidates: string[] = [];
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(book.zipUrl)) {
    candidates.push(resolveFromRoot(book.zipUrl));
  }
  candidates.push(path.join(config.sourceBooksDir, path.basename(book.zipUrl)));
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[candidates.length - 1];
}

/** One row ready to be inserted into `words`. */
export interface MappedWord {
  rank: number;
  headword: string;
  normalized: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  meaningZh: string;
  pos: string | null;
  definitions: Array<{ pos?: string; zh: string; en?: string }>;
  examples: Array<{ en: string; zh: string }>;
  synonyms: Array<{ kind: 'synonym' | 'related'; pos?: string; zh?: string; words: string[] }>;
  phrases: Array<{ en: string; zh: string }>;
  memoryNote: string | null;
  audioUsParam: string | null;
  audioUkParam: string | null;
}

/** Trim, collapse runs of whitespace and return null for empty values. */
function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const cleaned = String(value).replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Extract the value that should be passed as the Youdao `audio` query
 * parameter from `usspeech` / `ukspeech` (e.g. "bedding&type=2" -> "bedding").
 */
export function extractAudioParam(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  const amp = raw.indexOf('&');
  const param = text(amp >= 0 ? raw.slice(0, amp) : raw);
  return param;
}

/** lower + trim normalization used for the unique (bank_id, normalized) key. */
export function normalizeWord(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Map one decoded JSONL entry (the Youdao wordbook shape) into a words row.
 * Returns null when the entry is unusable (no headword).
 */
export function mapWordEntry(entry: unknown, fallbackRank: number): MappedWord | null {
  if (!isRecord(entry)) return null;
  const wordNode = isRecord(entry.content) && isRecord(entry.content.word) ? entry.content.word : null;
  const c = wordNode && isRecord(wordNode.content) ? wordNode.content : null;
  if (!c) return null;

  const rawHeadword =
    entry.headWord ?? (wordNode ? wordNode.wordHead : undefined) ?? (c.headWord as unknown);
  const headword = text(rawHeadword);
  if (!headword) return null;
  const normalized = normalizeWord(headword);
  if (!normalized) return null;

  const rawRank = Number(entry.wordRank ?? (wordNode ? wordNode.wordRank : undefined));
  const rank = Number.isFinite(rawRank) && rawRank > 0 ? Math.trunc(rawRank) : fallbackRank;

  // --- translations -> meaning_zh / pos / definitions ---
  const definitions: Array<{ pos?: string; zh: string; en?: string }> = [];
  const posList: string[] = [];
  const zhParts: string[] = [];
  for (const t of asArray(c.trans)) {
    if (!isRecord(t)) continue;
    const zh = text(t.tranCn);
    if (!zh) continue;
    const pos = text(t.pos);
    const en = text(t.tranOther);
    zhParts.push(zh);
    if (pos && !posList.includes(pos)) posList.push(pos);
    const def: { pos?: string; zh: string; en?: string } = { zh };
    if (pos) def.pos = pos;
    if (en) def.en = en;
    definitions.push(def);
  }
  const meaningZh = zhParts.join('；');
  const pos = posList.length > 0 ? posList.join('/') : null;

  // --- example sentences (max 8) ---
  const examples: Array<{ en: string; zh: string }> = [];
  const seenExamples = new Set<string>();
  const sentenceNode = isRecord(c.sentence) ? c.sentence : null;
  for (const s of asArray(sentenceNode ? sentenceNode.sentences : undefined)) {
    if (!isRecord(s)) continue;
    const en = text(s.sContent);
    if (!en) continue;
    const key = en.toLowerCase();
    if (seenExamples.has(key)) continue;
    seenExamples.add(key);
    examples.push({ en, zh: text(s.sCn) ?? '' });
    if (examples.length >= 8) break;
  }

  // --- synonyms + related words (relWord) ---
  const synonyms: MappedWord['synonyms'] = [];
  const synoNode = isRecord(c.syno) ? c.syno : null;
  for (const s of asArray(synoNode ? synoNode.synos : undefined)) {
    if (!isRecord(s)) continue;
    const words: string[] = [];
    for (const h of asArray(s.hwds)) {
      if (isRecord(h)) {
        const w = text(h.w) ?? text(h.hwd);
        if (w) words.push(w);
      } else {
        const w = text(h);
        if (w) words.push(w);
      }
    }
    const zh = text(s.tran);
    const spos = text(s.pos);
    if (words.length === 0 && !zh) continue;
    const item: MappedWord['synonyms'][number] = { kind: 'synonym', zh: zh ?? '', words };
    if (spos) item.pos = spos;
    synonyms.push(item);
  }
  const relNode = isRecord(c.relWord) ? c.relWord : null;
  for (const r of asArray(relNode ? relNode.rels : undefined)) {
    if (!isRecord(r)) continue;
    const words: string[] = [];
    for (const w of asArray(r.words)) {
      if (!isRecord(w)) continue;
      const hwd = text(w.hwd) ?? text(w.w);
      if (!hwd) continue;
      const tran = text(w.tran);
      words.push(tran ? `${hwd} ${tran}` : hwd);
    }
    if (words.length === 0) continue;
    const rpos = text(r.pos);
    const item: MappedWord['synonyms'][number] = { kind: 'related', zh: '', words };
    if (rpos) item.pos = rpos;
    synonyms.push(item);
  }

  // --- phrases ---
  const phrases: Array<{ en: string; zh: string }> = [];
  const seenPhrases = new Set<string>();
  const phraseNode = isRecord(c.phrase) ? c.phrase : null;
  for (const p of asArray(phraseNode ? phraseNode.phrases : undefined)) {
    if (!isRecord(p)) continue;
    const en = text(p.pContent);
    if (!en) continue;
    const dedupeKey = en.toLowerCase();
    if (seenPhrases.has(dedupeKey)) continue;
    seenPhrases.add(dedupeKey);
    phrases.push({ en, zh: text(p.pCn) ?? '' });
  }

  // --- memory note ---
  const remNode = isRecord(c.remMethod) ? c.remMethod : null;
  const memoryNote = text(remNode ? remNode.val : undefined);

  // --- audio params ---
  const speechParam = extractAudioParam(c.speech) ?? extractAudioParam(c.phone);
  const audioUsParam = extractAudioParam(c.usspeech) ?? speechParam;
  const audioUkParam = extractAudioParam(c.ukspeech) ?? speechParam;

  return {
    rank,
    headword,
    normalized,
    phoneticUs: text(c.usphone),
    phoneticUk: text(c.ukphone),
    meaningZh,
    pos,
    definitions,
    examples,
    synonyms,
    phrases,
    memoryNote,
    audioUsParam,
    audioUkParam,
  };
}

function maxUncompressedBytes(): number {
  const value = Number(config.wordbookMaxUncompressedBytes);
  return Number.isFinite(value) && value > 0 ? value : 96 * 1024 * 1024;
}

const DEFAULT_ZIP_BATCH_SIZE = 500;

/**
 * Iterate a wordbook zip's JSONL entries in bounded batches of MappedWord.
 * - Checks the central-directory uncompressed size before inflating and checks
 *   the actual inflated byte length afterwards (zip-bomb guard).
 * - Splits lines by byte offsets over the inflated Buffer instead of allocating
 *   a full UTF-16 copy plus a large split() string array.
 * The generator's return value is the total number of skipped/invalid lines.
 */
export function* iterWordbookZipBatches(
  zipPath: string,
  batchSize: number = DEFAULT_ZIP_BATCH_SIZE,
): Generator<MappedWord[], number, void> {
  if (!fs.existsSync(zipPath)) {
    throw new WordbookZipError(
      `Wordbook zip not found: ${zipPath}. 词库 zip 由项目仓库随 data/source-books/ 提供；请确认 zip 已随仓库检出，并检查 manifest 中的 zipUrl 与文件名是否正确。`,
    );
  }
  let zip: AdmZip;
  try {
    zip = new AdmZip(zipPath);
  } catch (error) {
    throw new WordbookZipError(`词库压缩包无法打开: ${zipPath} (${error instanceof Error ? error.message : String(error)})`);
  }
  const entry = zip
    .getEntries()
    .find(
      (e) =>
        !e.isDirectory &&
        /\.json$/i.test(e.entryName) &&
        !e.entryName.startsWith('__MACOSX/') &&
        !path.basename(e.entryName).startsWith('.'),
    );
  if (!entry) {
    throw new WordbookZipError(
      `No JSON data file inside wordbook zip: ${zipPath}. 请检查 manifest 指向的 zip 是否为完整有效的词库文件。`,
    );
  }
  const limit = maxUncompressedBytes();
  const declaredSize = Number(entry.header.size);
  if (Number.isFinite(declaredSize) && declaredSize > limit) {
    throw new WordbookZipError(`词库解压后 JSON 大小超过限制（声明 ${declaredSize} 字节，上限 ${limit} 字节）`);
  }
  let raw: Buffer;
  try {
    raw = entry.getData();
  } catch (error) {
    throw new WordbookZipError(`词库条目解压失败: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (raw.length > limit) {
    throw new WordbookZipError(`词库解压后 JSON 大小超过限制（${raw.length} 字节，上限 ${limit} 字节）`);
  }

  const effectiveBatch = Number.isFinite(batchSize) && batchSize > 0 ? Math.floor(batchSize) : DEFAULT_ZIP_BATCH_SIZE;
  let batch: MappedWord[] = [];
  let skipped = 0;
  let lineNo = 0;
  let offset = 0;
  while (offset <= raw.length) {
    const nl = raw.indexOf(0x0a, offset);
    const end = nl === -1 ? raw.length : nl;
    const trimmedEnd = end > offset && raw[end - 1] === 0x0d ? end - 1 : end;
    lineNo += 1;
    if (trimmedEnd > offset) {
      const line = raw.toString('utf8', offset, trimmedEnd).trim();
      if (line) {
        let parsed: unknown;
        let ok = true;
        try {
          parsed = JSON.parse(line);
        } catch {
          ok = false;
        }
        const mapped = ok ? mapWordEntry(parsed, lineNo) : null;
        if (mapped) batch.push(mapped);
        else skipped += 1;
        if (batch.length >= effectiveBatch) {
          yield batch;
          batch = [];
        }
      }
    }
    if (nl === -1) break;
    offset = nl + 1;
  }
  if (batch.length > 0) yield batch;
  return skipped;
}

/** Read a source-book zip and return every JSONL record's mapped word. */
export function readWordbookZip(zipPath: string): { words: MappedWord[]; skipped: number } {
  const words: MappedWord[] = [];
  const gen = iterWordbookZipBatches(zipPath, DEFAULT_ZIP_BATCH_SIZE);
  let step = gen.next();
  while (!step.done) {
    for (const word of step.value) words.push(word);
    step = gen.next();
  }
  return { words, skipped: step.value };
}

/**
 * Import every official wordbook listed in data/source-books/manifest.json (v2).
 *
 * - Creates/updates official banks by slug (kind='official', owner_user_id=NULL,
 *   version=book.version, source_book_id, title, description, sort_order).
 * - Verifies each local zip against manifest sha256/fileSize before importing.
 * - Inserts words keeping the first occurrence of each normalized headword;
 *   existing word rows, bank ids and user progress are left untouched.
 * - Registers each book in wordbook_catalog as ready (bank_id, version, sha256,
 *   file_size, word_count, zip_url, timestamps, last_error=NULL).
 * - Fully idempotent: a second call inserts nothing and preserves ready state.
 *
 * `words` in the result is the number of rows inserted by this call;
 * `skipped` counts duplicate/invalid lines and rows that already existed.
 */
export function importWordbooks(db: DB): ImportResult {
  const manifest = readManifest();
  const now = new Date().toISOString();
  const sortedBooks = manifest.books
    .map((book, index) => ({ book, index }))
    .sort((a, b) => a.book.sortOrder - b.book.sortOrder || a.index - b.index)
    .map((item) => item.book);
  // An expanded catalog may list many downloadable books while only a small
  // preloaded set is seeded locally. If any entry declares preload, seed only
  // those; manifests without the flag keep the old "import all" behaviour.
  const hasPreloadFlag = sortedBooks.some((book) => book.preload !== undefined);
  const orderedBooks = hasPreloadFlag
    ? sortedBooks.filter((book) => book.preload === true)
    : sortedBooks;

  const selectAnyBank = db.prepare('SELECT id, kind FROM banks WHERE slug = ?');
  const upsertBank = db.prepare(`
    INSERT INTO banks (slug, title, description, source_book_id, sort_order, kind, owner_user_id, version, created_at)
    VALUES (?, ?, ?, ?, ?, 'official', NULL, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      source_book_id = excluded.source_book_id,
      sort_order = excluded.sort_order,
      kind = 'official',
      owner_user_id = NULL,
      version = excluded.version
  `);
  const selectBankId = db.prepare('SELECT id FROM banks WHERE slug = ?');
  const selectExisting = db.prepare('SELECT normalized FROM words WHERE bank_id = ?');
  const countWords = db.prepare('SELECT COUNT(*) AS c FROM words WHERE bank_id = ?');
  const insertWord = db.prepare(`
    INSERT INTO words (
      bank_id, rank, headword, normalized, phonetic_us, phonetic_uk,
      meaning_zh, pos, definitions_json, examples_json, synonyms_json, phrases_json,
      memory_note, audio_us_param, audio_uk_param, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const upsertCatalog = db.prepare(`
    INSERT INTO wordbook_catalog (
      slug, title, description, source_book_id, sort_order, version, zip_url, sha256,
      file_size, word_count, status, bank_id, last_error, downloaded_at,
      manifest_fetched_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, NULL, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      source_book_id = excluded.source_book_id,
      sort_order = excluded.sort_order,
      version = excluded.version,
      zip_url = excluded.zip_url,
      sha256 = excluded.sha256,
      file_size = excluded.file_size,
      word_count = excluded.word_count,
      status = 'ready',
      bank_id = excluded.bank_id,
      last_error = NULL,
      downloaded_at = CASE
        WHEN wordbook_catalog.status = 'ready'
         AND wordbook_catalog.bank_id = excluded.bank_id
         AND wordbook_catalog.version = excluded.version
         AND wordbook_catalog.sha256 = excluded.sha256
         AND wordbook_catalog.file_size = excluded.file_size
         AND wordbook_catalog.downloaded_at IS NOT NULL
        THEN wordbook_catalog.downloaded_at
        ELSE excluded.downloaded_at
      END,
      manifest_fetched_at = excluded.manifest_fetched_at,
      updated_at = excluded.updated_at
  `);

  const perBank: ImportResult['perBank'] = [];
  let totalInserted = 0;
  let banksProcessed = 0;

  const run = db.transaction(() => {
    for (const book of orderedBooks) {
      const existingBank = selectAnyBank.get(book.slug) as
        | { id: number; kind: string }
        | undefined;
      if (existingBank && existingBank.kind === 'custom') {
        throw new Error(
          `Cannot import official wordbook "${book.slug}": a custom bank already uses this slug`,
        );
      }

      const zipPath = resolveLocalZipPath(book);
      const actualSha256 = computeFileSha256(zipPath);
      const actualFileSize = fs.statSync(zipPath).size;
      if (actualSha256 !== book.sha256 || actualFileSize !== book.fileSize) {
        throw new Error(
          `Wordbook zip integrity check failed for ${book.slug} (${zipPath}): expected sha256=${book.sha256}, fileSize=${book.fileSize}; got sha256=${actualSha256}, fileSize=${actualFileSize}. 请检查 manifest 与 data/source-books 下的 zip 是否一致。`,
        );
      }

      const { words, skipped: parseSkipped } = readWordbookZip(zipPath);

      upsertBank.run(
        book.slug,
        book.title,
        book.description,
        book.sourceBookId,
        book.sortOrder,
        book.version,
        now,
      );
      const bankRow = selectBankId.get(book.slug) as { id: number } | undefined;
      if (!bankRow) throw new Error(`Failed to create bank for slug ${book.slug}`);
      const bankId = bankRow.id;

      const seen = new Set<string>();
      for (const row of selectExisting.all(bankId) as Array<{ normalized: string }>) {
        seen.add(row.normalized);
      }

      let inserted = 0;
      let skipped = parseSkipped;
      for (const word of words) {
        if (seen.has(word.normalized)) {
          skipped += 1;
          continue;
        }
        seen.add(word.normalized);
        insertWord.run(
          bankId,
          word.rank,
          word.headword,
          word.normalized,
          word.phoneticUs,
          word.phoneticUk,
          word.meaningZh,
          word.pos,
          JSON.stringify(word.definitions),
          JSON.stringify(word.examples),
          JSON.stringify(word.synonyms),
          JSON.stringify(word.phrases),
          word.memoryNote,
          word.audioUsParam,
          word.audioUkParam,
          now,
        );
        inserted += 1;
      }

      const wordCount = (countWords.get(bankId) as { c: number }).c;
      if (wordCount !== book.wordCount) {
        console.warn(
          `[wordbooks] ${book.slug}: manifest wordCount=${book.wordCount} but bank has ${wordCount} words`,
        );
      }
      upsertCatalog.run(
        book.slug,
        book.title,
        book.description,
        book.sourceBookId,
        book.sortOrder,
        book.version,
        book.zipUrl,
        book.sha256,
        book.fileSize,
        wordCount,
        bankId,
        now,
        now,
        now,
      );

      perBank.push({ slug: book.slug, inserted, skipped });
      totalInserted += inserted;
      banksProcessed += 1;
    }
  });

  run();

  return { banks: banksProcessed, words: totalInserted, perBank };
}
