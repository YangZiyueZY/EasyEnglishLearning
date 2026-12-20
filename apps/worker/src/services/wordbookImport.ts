import type { WorkflowStep } from 'cloudflare:workers';
import { openPrimaryDb, rowChanges, type Db, type SqlStatement } from '../db.ts';
import type { Env } from '../env.ts';

/** R2 key layout for published official wordbooks (shared with ops tooling). */
export const MANIFEST_KEY = 'wordbooks/manifest.json';
export const STAGING_PREFIX = 'tmp/wordbook-import/';
export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_ZIP_BYTES = 256 * 1024 * 1024;
/** Words written per workflow import step. */
export const IMPORT_CHUNK_WORDS = 400;
/** Words per D1 batch call. Each upsert statement binds 16 parameters (D1 limit: 100). */
const D1_WRITE_BATCH_SIZE = 50;
const SAFE_KEY_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function isSafeKeySegment(value: string): boolean {
  return value.length > 0 && value.length <= 128 && SAFE_KEY_SEGMENT.test(value) && !value.includes('..');
}

export function wordbookZipKey(slug: string, version: string): string {
  if (!isSafeKeySegment(slug) || !isSafeKeySegment(version)) {
    throw new Error(`非法的词库标识或版本: ${slug}@${version}`);
  }
  return `wordbooks/${slug}/${version}.zip`;
}

export function stagingPrefixFor(slug: string, version: string): string {
  if (!isSafeKeySegment(slug) || !isSafeKeySegment(version)) {
    throw new Error(`非法的词库标识或版本: ${slug}@${version}`);
  }
  return `${STAGING_PREFIX}${slug}/${version}/`;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// Manifest v2 (ported from apps/api/src/importer/wordbooks.ts, no filesystem)
// ---------------------------------------------------------------------------

/** One official wordbook entry from manifest v2. */
export interface ManifestBook {
  slug: string;
  title: string;
  description: string;
  sourceBookId: string | null;
  sortOrder: number;
  version: string;
  /** Informational source path/URL; the Worker resolves R2 keys from slug + version. */
  zipUrl: string;
  sha256: string;
  fileSize: number;
  wordCount: number;
  /** If any manifest entry sets preload, the seed script imports only preload=true books. */
  preload?: boolean;
}

/** Parsed wordbooks/manifest.json (schema version 2). */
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

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Validate and normalize a manifest v2 payload (JSON string or parsed object). */
export function parseManifest(input: unknown): WordbookManifestV2 {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (error) {
      throw new ManifestValidationError(`manifest JSON 解析失败: ${errorMessage(error)}`);
    }
  }
  if (!isRecord(raw)) throw new ManifestValidationError('manifest 必须是 JSON 对象');
  if (raw.schemaVersion !== 2) {
    throw new ManifestValidationError(`不支持的 manifest schemaVersion: ${String(raw.schemaVersion)}（仅支持 2）`);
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
    if (seenSlugs.has(slug)) throw new ManifestValidationError(`manifest.books 存在重复 slug: ${slug}`);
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
        throw new ManifestValidationError(`${where}.sourceBookId 必须是非空字符串或 null (${slug})`);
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
      throw new ManifestValidationError(`${where}.sha256 必须是 64 位十六进制 SHA-256 (${slug})`);
    }
    const fileSize = nonNegativeInteger(item.fileSize);
    if (fileSize === null) throw new ManifestValidationError(`${where}.fileSize 必须是非负整数 (${slug})`);
    const wordCount = nonNegativeInteger(item.wordCount);
    if (wordCount === null) throw new ManifestValidationError(`${where}.wordCount 必须是非负整数 (${slug})`);
    let preload: boolean | undefined;
    if (item.preload !== undefined) {
      if (typeof item.preload !== 'boolean') {
        throw new ManifestValidationError(`${where}.preload 必须是布尔值 (${slug})`);
      }
      preload = item.preload;
    }

    books.push({
      slug, title, description, sourceBookId, sortOrder, version, zipUrl,
      sha256: sha256.toLowerCase(), fileSize, wordCount,
      ...(preload === undefined ? {} : { preload }),
    });
  });

  return { schemaVersion: 2, updatedAt, books };
}

export interface LoadedManifest {
  manifest: WordbookManifestV2;
  body: string;
  etag: string | null;
  sha256: string;
}

/** Read and validate the manifest published at wordbooks/manifest.json in R2. */
export async function readManifestFromR2(storage: R2Bucket): Promise<LoadedManifest> {
  const object = await storage.get(MANIFEST_KEY);
  if (!object) throw new Error(`R2 中不存在词库清单 ${MANIFEST_KEY}`);
  if (object.size > MAX_MANIFEST_BYTES) throw new Error('manifest 过大');
  const body = await object.text();
  const bytes = new TextEncoder().encode(body);
  if (bytes.byteLength > MAX_MANIFEST_BYTES) throw new Error('manifest 过大');
  const manifest = parseManifest(body);
  return { manifest, body, etag: object.etag ?? null, sha256: await sha256Hex(bytes) };
}

// ---------------------------------------------------------------------------
// Wordbook zip parsing (Workers-compatible; no adm-zip / filesystem)
// ---------------------------------------------------------------------------

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function requireRange(view: DataView, offset: number, length: number, message: string): void {
  if (offset < 0 || length < 0 || offset + length > view.byteLength) throw new Error(message);
}

function findEndOfCentralDirectory(view: DataView): number {
  const min = Math.max(0, view.byteLength - 65_557);
  for (let offset = view.byteLength - 22; offset >= min; offset -= 1) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) {
      const commentLength = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLength <= view.byteLength) return offset;
    }
  }
  throw new Error('不是有效的 zip 文件（缺少中央目录结束标记）');
}

function findJsonEntry(entries: ZipEntry[]): ZipEntry | null {
  for (const entry of entries) {
    const base = entry.name.split('/').pop() ?? '';
    if (entry.name.endsWith('/')) continue;
    if (entry.name.startsWith('__MACOSX/')) continue;
    if (base.startsWith('.') || base.length === 0) continue;
    if (!/\.json$/i.test(entry.name)) continue;
    return entry;
  }
  return null;
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export interface ParsedWordbookZip {
  words: MappedWord[];
  skipped: number;
  entryName: string;
}

/** Extract the first JSON entry from zip bytes and map its JSONL records. */
export async function readWordbookZipBytes(input: Uint8Array | ArrayBuffer): Promise<ParsedWordbookZip> {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 22) throw new Error('不是有效的 zip 文件（文件过小）');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(view);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralDirectorySize = view.getUint32(eocdOffset + 12, true);
  const centralDirectoryOffset = view.getUint32(eocdOffset + 16, true);
  if (entryCount === 0xffff || centralDirectorySize === 0xffffffff || centralDirectoryOffset === 0xffffffff) {
    throw new Error('暂不支持 ZIP64 词库压缩包');
  }
  if (centralDirectoryOffset + centralDirectorySize > bytes.byteLength) {
    throw new Error('zip 中央目录超出文件范围');
  }

  const entries: ZipEntry[] = [];
  let cursor = centralDirectoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    requireRange(view, cursor, 46, 'zip 中央目录损坏');
    if (view.getUint32(cursor, true) !== CENTRAL_DIRECTORY_SIGNATURE) throw new Error('zip 中央目录损坏');
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    requireRange(view, cursor + 46, nameLength, 'zip 中央目录文件名损坏');
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new Error('暂不支持 ZIP64 词库压缩包');
    }
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    entries.push({
      name: new TextDecoder('utf-8').decode(nameBytes),
      method, compressedSize, uncompressedSize, localHeaderOffset,
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  const entry = findJsonEntry(entries);
  if (!entry) throw new Error('词库压缩包中没有 JSON 数据文件');
  const localOffset = entry.localHeaderOffset;
  requireRange(view, localOffset, 30, 'zip 本地文件头损坏');
  if (view.getUint32(localOffset, true) !== LOCAL_FILE_HEADER_SIGNATURE) throw new Error('zip 本地文件头损坏');
  const localNameLength = view.getUint16(localOffset + 26, true);
  const localExtraLength = view.getUint16(localOffset + 28, true);
  const dataStart = localOffset + 30 + localNameLength + localExtraLength;
  requireRange(view, dataStart, entry.compressedSize, 'zip 数据超出文件范围');
  const compressed = bytes.subarray(dataStart, dataStart + entry.compressedSize);
  let decoded: Uint8Array;
  if (entry.method === ZIP_METHOD_STORE) {
    decoded = compressed;
  } else if (entry.method === ZIP_METHOD_DEFLATE) {
    try {
      decoded = await inflateRaw(compressed);
    } catch (error) {
      throw new Error(`词库压缩包解压失败: ${errorMessage(error)}`);
    }
  } else {
    throw new Error(`不支持的 zip 压缩方式: ${entry.method}`);
  }
  if (decoded.byteLength !== entry.uncompressedSize) {
    throw new Error('zip 解压后大小与目录声明不一致');
  }
  const raw = new TextDecoder('utf-8').decode(decoded).replace(/^\uFEFF/, '');
  const { words, skipped } = parseJsonlWords(raw);
  return { words, skipped, entryName: entry.name };
}

function parseJsonlWords(raw: string): { words: MappedWord[]; skipped: number } {
  const words: MappedWord[] = [];
  let skipped = 0;
  const lines = raw.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    const mapped = mapWordEntry(parsed, index + 1);
    if (!mapped) {
      skipped += 1;
      continue;
    }
    words.push(mapped);
  }
  return { words, skipped };
}

// ---------------------------------------------------------------------------
// Youdao wordbook entry mapping (ported from apps/api/src/importer/wordbooks.ts)
// ---------------------------------------------------------------------------

/** One row ready to be upserted into `words`. */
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

/** Extract the Youdao `audio` query parameter from `usspeech` / `ukspeech`. */
export function extractAudioParam(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  const amp = raw.indexOf('&');
  return text(amp >= 0 ? raw.slice(0, amp) : raw);
}

/** lower + trim normalization used for the unique (bank_id, normalized) key. */
export function normalizeWord(value: string): string {
  return value.trim().toLowerCase();
}

/** Map one decoded JSONL entry (the Youdao wordbook shape) into a words row. */
export function mapWordEntry(entry: unknown, fallbackRank: number): MappedWord | null {
  if (!isRecord(entry)) return null;
  const wordNode = isRecord(entry.content) && isRecord(entry.content.word) ? entry.content.word : null;
  const c = wordNode && isRecord(wordNode.content) ? wordNode.content : null;
  if (!c) return null;

  const rawHeadword = entry.headWord ?? (wordNode ? wordNode.wordHead : undefined) ?? c.headWord;
  const headword = text(rawHeadword);
  if (!headword) return null;
  const normalized = normalizeWord(headword);
  if (!normalized) return null;

  const rawRank = Number(entry.wordRank ?? (wordNode ? wordNode.wordRank : undefined));
  const rank = Number.isFinite(rawRank) && rawRank > 0 ? Math.trunc(rawRank) : fallbackRank;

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

  const remNode = isRecord(c.remMethod) ? c.remMethod : null;
  const memoryNote = text(remNode ? remNode.val : undefined);

  const speechParam = extractAudioParam(c.speech) ?? extractAudioParam(c.phone);
  const audioUsParam = extractAudioParam(c.usspeech) ?? speechParam;
  const audioUkParam = extractAudioParam(c.ukspeech) ?? speechParam;

  return {
    rank, headword, normalized,
    phoneticUs: text(c.usphone), phoneticUk: text(c.ukphone),
    meaningZh, pos, definitions, examples, synonyms, phrases, memoryNote,
    audioUsParam, audioUkParam,
  };
}

/** Keep the first occurrence of each normalized headword (matches the old importer). */
export function dedupeWords(words: MappedWord[]): { unique: MappedWord[]; duplicates: number } {
  const seen = new Set<string>();
  const unique: MappedWord[] = [];
  let duplicates = 0;
  for (const word of words) {
    if (seen.has(word.normalized)) {
      duplicates += 1;
      continue;
    }
    seen.add(word.normalized);
    unique.push(word);
  }
  return { unique, duplicates };
}

export function chunkWords<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}

export interface VerifiedWordbookZip {
  bytes: number;
  words: MappedWord[];
  skipped: number;
  entryName: string;
}

/** Read the zip from R2 and verify fileSize, SHA-256 and at least one valid word. */
export async function loadVerifiedWordbookZip(storage: R2Bucket, book: ManifestBook): Promise<VerifiedWordbookZip> {
  const key = wordbookZipKey(book.slug, book.version);
  const object = await storage.get(key);
  if (!object) throw new Error(`词库文件不存在: ${key}`);
  if (object.size !== book.fileSize) {
    throw new Error(`词库文件大小不符（期望 ${book.fileSize}，实际 ${object.size}）`);
  }
  if (object.size > MAX_ZIP_BYTES) throw new Error('词库文件过大');
  const buffer = await object.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength !== book.fileSize) {
    throw new Error(`词库文件大小不符（期望 ${book.fileSize}，实际 ${bytes.byteLength}）`);
  }
  const actualSha256 = await sha256Hex(bytes);
  if (actualSha256.toLowerCase() !== book.sha256.toLowerCase()) {
    throw new Error('词库文件 SHA-256 校验失败');
  }
  const parsed = await readWordbookZipBytes(bytes);
  if (parsed.words.length === 0) throw new Error('词库压缩包中没有有效单词');
  return { bytes: bytes.byteLength, words: parsed.words, skipped: parsed.skipped, entryName: parsed.entryName };
}

// ---------------------------------------------------------------------------
// D1 import helpers (idempotent, batched; no long-lived transactions)
// ---------------------------------------------------------------------------

const WORD_UPSERT_SQL = `INSERT INTO words (
  bank_id, rank, headword, normalized, phonetic_us, phonetic_uk, meaning_zh, pos,
  definitions_json, examples_json, synonyms_json, phrases_json, memory_note,
  audio_us_param, audio_uk_param, enrichment_status, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', ?)
ON CONFLICT(bank_id, normalized) DO UPDATE SET
  rank = excluded.rank,
  headword = excluded.headword,
  phonetic_us = excluded.phonetic_us,
  phonetic_uk = excluded.phonetic_uk,
  meaning_zh = excluded.meaning_zh,
  pos = excluded.pos,
  definitions_json = excluded.definitions_json,
  examples_json = excluded.examples_json,
  synonyms_json = excluded.synonyms_json,
  phrases_json = excluded.phrases_json,
  memory_note = excluded.memory_note,
  audio_us_param = excluded.audio_us_param,
  audio_uk_param = excluded.audio_uk_param`;

/** Keep word ids, user progress, enrichment fields and created_at on conflict. */
export function buildWordUpsertStatement(bankId: number, word: MappedWord, nowIso: string): SqlStatement {
  return {
    sql: WORD_UPSERT_SQL,
    params: [
      bankId, word.rank, word.headword, word.normalized, word.phoneticUs, word.phoneticUk,
      word.meaningZh, word.pos,
      JSON.stringify(word.definitions ?? []),
      JSON.stringify(word.examples ?? []),
      JSON.stringify(word.synonyms ?? []),
      JSON.stringify(word.phrases ?? []),
      word.memoryNote, word.audioUsParam, word.audioUkParam, nowIso,
    ],
  };
}

/** Upsert mapped words in small D1 batches; safe to re-run after a partial failure. */
export async function upsertWords(
  db: Db,
  bankId: number,
  words: MappedWord[],
  nowIso: string,
  heartbeatSlug?: string,
): Promise<number> {
  let written = 0;
  for (let index = 0; index < words.length; index += D1_WRITE_BATCH_SIZE) {
    const slice = words.slice(index, index + D1_WRITE_BATCH_SIZE);
    const statements = slice.map((word) => buildWordUpsertStatement(bankId, word, nowIso));
    if (heartbeatSlug && index + D1_WRITE_BATCH_SIZE >= words.length) {
      statements.push({
        sql: "UPDATE wordbook_catalog SET updated_at = ? WHERE slug = ? AND status = 'downloading'",
        params: [nowIso, heartbeatSlug],
      });
    }
    await db.batch(statements);
    written += slice.length;
  }
  return written;
}

/**
 * Ensure the official bank for `book.slug` exists and refresh its metadata.
 * `banks.version` is deliberately NOT touched here: it advances only after every
 * word batch has been committed, so updateAvailable stays visible while importing.
 */
export async function prepareOfficialBank(db: Db, book: ManifestBook, nowIso: string): Promise<number> {
  const existing = await db.first<{ id: number; kind: string }>('SELECT id, kind FROM banks WHERE slug = ?', [book.slug]);
  if (existing) {
    if (existing.kind !== 'official') throw new Error('词库标识与现有自建词库冲突');
  } else {
    await db.run(
      `INSERT INTO banks (slug, title, description, source_book_id, sort_order, kind, owner_user_id, version, created_at)
       VALUES (?, ?, ?, ?, ?, 'official', NULL, NULL, ?)
       ON CONFLICT(slug) DO NOTHING`,
      [book.slug, book.title, book.description ?? '', book.sourceBookId ?? null, book.sortOrder ?? 0, nowIso],
    );
  }
  const row = await db.first<{ id: number; kind: string }>('SELECT id, kind FROM banks WHERE slug = ?', [book.slug]);
  if (!row || row.kind !== 'official') throw new Error('词库标识与现有自建词库冲突');
  await db.run(
    `UPDATE banks SET title = ?, description = ?, source_book_id = ?, sort_order = ?, kind = 'official', owner_user_id = NULL
     WHERE id = ? AND kind = 'official'`,
    [book.title, book.description ?? '', book.sourceBookId ?? null, book.sortOrder ?? 0, row.id],
  );
  return row.id;
}

/** Mark a catalog row as downloading (inserting it when triggered outside Cron). */
export async function ensureCatalogDownloading(db: Db, book: ManifestBook, nowIso: string): Promise<void> {
  const existing = await db.first<{ version: string }>('SELECT version FROM wordbook_catalog WHERE slug = ?', [book.slug]);
  if (existing) {
    if (existing.version !== book.version) {
      throw new Error(`wordbook_catalog 版本与 manifest 不一致（catalog=${existing.version}, manifest=${book.version}）`);
    }
    await db.run(
      "UPDATE wordbook_catalog SET status = 'downloading', last_error = NULL, updated_at = ? WHERE slug = ?",
      [nowIso, book.slug],
    );
    return;
  }
  await db.run(
    `INSERT INTO wordbook_catalog (
       slug, title, description, source_book_id, sort_order, version, zip_url, sha256,
       file_size, word_count, status, bank_id, last_error, downloaded_at, manifest_fetched_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'downloading', NULL, NULL, NULL, ?, ?)`,
    [
      book.slug, book.title, book.description ?? '', book.sourceBookId ?? null, book.sortOrder ?? 0,
      book.version, book.zipUrl, book.sha256, book.fileSize, book.wordCount, nowIso, nowIso,
    ],
  );
}

/**
 * Advance `banks.version` and mark the catalog row ready atomically. Both updates
 * carry conditions: if the catalog version changed mid-import, neither applies.
 */
export async function finalizeWordbookImport(
  db: Db,
  book: ManifestBook,
  bankId: number,
  nowIso: string,
): Promise<{ wordCount: number }> {
  const countRow = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM words WHERE bank_id = ?', [bankId]);
  const wordCount = Number(countRow?.n ?? 0);
  if (wordCount <= 0) throw new Error('导入后词库为空');
  const results = await db.batch([
    {
      sql: `UPDATE banks SET title = ?, description = ?, source_book_id = ?, sort_order = ?, version = ?
            WHERE id = ? AND kind = 'official'
              AND EXISTS (SELECT 1 FROM wordbook_catalog WHERE slug = ? AND version = ? AND status = 'downloading' AND bank_id = ?)`,
      params: [book.title, book.description ?? '', book.sourceBookId ?? null, book.sortOrder ?? 0, book.version, bankId, book.slug, book.version, bankId],
    },
    {
      sql: `UPDATE wordbook_catalog
            SET title = ?, description = ?, source_book_id = ?, sort_order = ?, version = ?, zip_url = ?,
                sha256 = ?, file_size = ?, word_count = ?, status = 'ready', bank_id = ?, last_error = NULL,
                downloaded_at = ?, manifest_fetched_at = COALESCE(manifest_fetched_at, ?), updated_at = ?
            WHERE slug = ? AND version = ?
              AND EXISTS (SELECT 1 FROM banks WHERE id = ? AND kind = 'official' AND version = ?)`,
      params: [
        book.title, book.description ?? '', book.sourceBookId ?? null, book.sortOrder ?? 0, book.version, book.zipUrl,
        book.sha256, book.fileSize, book.wordCount, bankId, nowIso, nowIso, nowIso, book.slug, book.version, bankId, book.version,
      ],
    },
  ]);
  const bankChanges = rowChanges(results[0]!);
  const catalogChanges = rowChanges(results[1]!);
  if (catalogChanges !== 1 || bankChanges !== 1) {
    // Leave the row reclaimable by Cron if the published manifest moved on mid-import.
    await db.run(
      `UPDATE wordbook_catalog SET status = 'failed', last_error = ?, updated_at = ?
       WHERE slug = ? AND status = 'downloading' AND version <> ?`,
      ['词库清单版本已更新，等待重新导入', nowIso, book.slug, book.version],
    );
    throw new Error('词库版本在导入期间发生变化，未能完成切换');
  }
  return { wordCount };
}

/** Mark a claimed/catalogged import as failed (only while still downloading). */
export async function markCatalogFailedIfDownloading(db: Db, slug: string, message: string, nowIso: string): Promise<void> {
  await db.run(
    "UPDATE wordbook_catalog SET status = 'failed', last_error = ?, updated_at = ? WHERE slug = ? AND status = 'downloading'",
    [truncate(message, 500), nowIso, slug],
  );
}

/** Best-effort removal of staged import chunks. */
async function deleteStagingPrefix(storage: R2Bucket, prefix: string): Promise<void> {
  try {
    let cursor: string | undefined;
    for (;;) {
      const listed = await storage.list({ prefix, cursor });
      if (listed.objects.length > 0) await storage.delete(listed.objects.map((object) => object.key));
      if (!listed.truncated || !listed.cursor) break;
      cursor = listed.cursor;
    }
  } catch (error) {
    console.warn('[wordbook-import] staging cleanup failed', errorMessage(error));
  }
}

// ---------------------------------------------------------------------------
// Workflow orchestration
// ---------------------------------------------------------------------------

export interface WordbookImportSummary {
  slug: string;
  bankId: number;
  wordCount: number;
}

interface PrepareResult {
  bankId: number;
  chunkCount: number;
  wordCount: number;
  skipped: number;
  stagingPrefix: string;
}

/**
 * Step-driven official wordbook import used by WordbookImportWorkflow (and tests).
 *
 * 1. load-manifest   read + validate wordbooks/manifest.json from R2 (small result)
 * 2. prepare-import  validate archive (size/SHA/zip/JSONL), ensure catalog+bank,
 *                    dedupe words and stage chunks under tmp/wordbook-import/
 * 3. import-chunk-N  upsert one staged chunk into D1 (idempotent, re-runnable)
 * 4. finalize        conditionally advance banks.version and mark catalog ready
 *
 * Any failure marks the catalog row failed while keeping banks.version at the old
 * value, so the previous version stays selectable and Cron can retry.
 */
export async function runWordbookImport(env: Env, rawSlug: string, step: WorkflowStep): Promise<WordbookImportSummary> {
  const slug = typeof rawSlug === 'string' ? rawSlug.trim() : '';
  let bookForCleanup: ManifestBook | null = null;
  try {
    if (!slug || !isSafeKeySegment(slug)) throw new Error('无效的词库标识');

    const loaded = await step.do('load-manifest', async () => {
      const manifest = await readManifestFromR2(env.STORAGE);
      const found = manifest.manifest.books.find((item) => item.slug === slug);
      if (!found) throw new Error(`manifest 中不存在词库: ${slug}`);
      return { book: found };
    });
    const book: ManifestBook = loaded.book;
    bookForCleanup = book;
    if (!isSafeKeySegment(book.version)) throw new Error(`非法的词库版本: ${book.version}`);

    const prepared = await step.do('prepare-import', async (): Promise<PrepareResult> => {
      const db = openPrimaryDb(env.DB);
      const nowIso = new Date().toISOString();
      const existing = await db.first<{ version: string }>('SELECT version FROM wordbook_catalog WHERE slug = ?', [book.slug]);
      if (existing && existing.version !== book.version) {
        throw new Error(`wordbook_catalog 版本与 manifest 不一致（catalog=${existing.version}, manifest=${book.version}）`);
      }
      // Validate the archive before any D1 write so bad zips never create bank rows.
      const archive = await loadVerifiedWordbookZip(env.STORAGE, book);
      const { unique, duplicates } = dedupeWords(archive.words);
      if (unique.length === 0) throw new Error('词库压缩包中没有有效单词');
      const chunks = chunkWords(unique, IMPORT_CHUNK_WORDS);

      await ensureCatalogDownloading(db, book, nowIso);
      const bankId = await prepareOfficialBank(db, book, nowIso);
      await db.run(
        "UPDATE wordbook_catalog SET bank_id = ?, last_error = NULL, updated_at = ? WHERE slug = ? AND status = 'downloading'",
        [bankId, nowIso, book.slug],
      );

      const prefix = stagingPrefixFor(book.slug, book.version);
      for (let index = 0; index < chunks.length; index += 1) {
        const key = `${prefix}chunk-${String(index).padStart(4, '0')}.json`;
        await env.STORAGE.put(key, JSON.stringify(chunks[index]!));
      }
      return {
        bankId, chunkCount: chunks.length, wordCount: unique.length,
        skipped: archive.skipped + duplicates, stagingPrefix: prefix,
      };
    });

    for (let index = 0; index < prepared.chunkCount; index += 1) {
      await step.do(`import-chunk-${index}`, async () => {
        const db = openPrimaryDb(env.DB);
        const nowIso = new Date().toISOString();
        const key = `${prepared.stagingPrefix}chunk-${String(index).padStart(4, '0')}.json`;
        const object = await env.STORAGE.get(key);
        if (!object) throw new Error(`导入分块丢失: ${key}`);
        const words = JSON.parse(await object.text()) as MappedWord[];
        if (!Array.isArray(words) || words.length === 0) throw new Error(`导入分块为空: ${key}`);
        const count = await upsertWords(db, prepared.bankId, words, nowIso, book.slug);
        return { index, count };
      });
    }

    const finalized = await step.do('finalize', async () => {
      const db = openPrimaryDb(env.DB);
      return await finalizeWordbookImport(db, book, prepared.bankId, new Date().toISOString());
    });

    await deleteStagingPrefix(env.STORAGE, prepared.stagingPrefix);
    return { slug, bankId: prepared.bankId, wordCount: finalized.wordCount };
  } catch (error) {
    const message = errorMessage(error);
    try {
      const db = openPrimaryDb(env.DB);
      await markCatalogFailedIfDownloading(db, slug, message, new Date().toISOString());
    } catch {
      /* keep the original failure */
    }
    if (bookForCleanup && isSafeKeySegment(bookForCleanup.version)) {
      await deleteStagingPrefix(env.STORAGE, stagingPrefixFor(bookForCleanup.slug, bookForCleanup.version));
    }
    throw error;
  }
}

// Re-exported for consumers that only import the worker import service.
export type { Db, SqlStatement, WorkflowStep };
