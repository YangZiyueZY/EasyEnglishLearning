import { beforeEach, describe, expect, it } from 'vitest';
import { env as testEnv } from 'cloudflare:test';
import { createHash } from 'node:crypto';
import type { WorkflowStep } from 'cloudflare:workers';
import realManifest from '../../../data/source-books/manifest.json';
import type { Env, WordbookWorkflowParams } from '../src/env.ts';
import { resetDatabase, request } from './helpers.ts';
import {
  IMPORT_CHUNK_WORDS,
  ManifestValidationError,
  loadVerifiedWordbookZip,
  parseManifest,
  readManifestFromR2,
  readWordbookZipBytes,
  runWordbookImport,
  wordbookZipKey,
  type ManifestBook,
} from '../src/services/wordbookImport.ts';
import { runScheduled } from '../src/jobs/scheduled.ts';

// ---------------------------------------------------------------------------
// Fixtures: in-memory zips, manifest books, D1/R2 seeds
// ---------------------------------------------------------------------------

interface WordFixture { headword: string; meaningZh: string; pos?: string; phoneticUs?: string }

const encoder = new TextEncoder();

function testSha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc ^= bytes[index]!;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRawBytes(data: Uint8Array): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
  const stream = source.pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Minimal zip writer for fixtures; exercises the same deflate/store paths as real wordbook zips. */
async function buildZip(entries: Array<{ name: string; content: string | Uint8Array; deflate?: boolean }>): Promise<Uint8Array> {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const original = typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content;
    const method = entry.deflate === false ? 0 : 8;
    const payload = method === 8 ? await deflateRawBytes(original) : original;
    const crc = crc32(original);

    const local = new Uint8Array(30 + name.length + payload.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x21, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, original.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);
    local.set(payload, 30 + name.length);
    locals.push(local);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x21, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, original.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);
    offset += local.length;
  }
  const centralOffset = offset;
  let centralSize = 0;
  for (const part of centrals) centralSize += part.length;
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralOffset, true);
  const out = new Uint8Array(offset + centralSize + 22);
  let cursor = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

function youdaoEntry(word: WordFixture, rank: number) {
  return {
    headWord: word.headword,
    wordRank: rank,
    content: {
      word: {
        wordHead: word.headword,
        wordRank: rank,
        content: {
          usphone: word.phoneticUs ?? '',
          ukphone: word.phoneticUs ?? '',
          trans: [{ tranCn: word.meaningZh, pos: word.pos ?? 'n.' }],
          sentence: { sentences: [] },
        },
      },
    },
  };
}

async function makeWordbookZip(words: WordFixture[], junkLines: string[] = []): Promise<Uint8Array> {
  const lines = words.map((word, index) => JSON.stringify(youdaoEntry(word, index + 1)));
  lines.push(...junkLines);
  return await buildZip([{ name: 'words.json', content: `${lines.join('\n')}\n` }]);
}

interface BookInput {
  slug: string;
  version: string;
  words: WordFixture[];
  junkLines?: string[];
  title?: string;
  description?: string;
  sourceBookId?: string | null;
  sortOrder?: number;
  wordCount?: number;
  zipUrl?: string;
}

async function buildBook(input: BookInput): Promise<{ book: ManifestBook; zip: Uint8Array }> {
  const zip = await makeWordbookZip(input.words, input.junkLines ?? []);
  const book: ManifestBook = {
    slug: input.slug,
    title: input.title ?? `词书 ${input.slug}`,
    description: input.description ?? `${input.slug} 描述`,
    sourceBookId: input.sourceBookId === undefined ? null : input.sourceBookId,
    sortOrder: input.sortOrder ?? 1,
    version: input.version,
    zipUrl: input.zipUrl ?? `data/source-books/${input.slug}.zip`,
    sha256: testSha256Hex(zip),
    fileSize: zip.byteLength,
    wordCount: input.wordCount ?? input.words.length,
  };
  return { book, zip };
}

async function publishManifest(books: ManifestBook[], updatedAt = '2026-12-17T00:00:00.000Z'): Promise<void> {
  await testEnv.STORAGE.put('wordbooks/manifest.json', JSON.stringify({ schemaVersion: 2, updatedAt, books }));
}

async function putBookZip(book: ManifestBook, zip: Uint8Array): Promise<void> {
  await testEnv.STORAGE.put(wordbookZipKey(book.slug, book.version), zip);
}

async function clearStorage(): Promise<void> {
  let cursor: string | undefined;
  for (;;) {
    const listed = await testEnv.STORAGE.list({ cursor });
    if (listed.objects.length > 0) await testEnv.STORAGE.delete(listed.objects.map((object) => object.key));
    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }
}

async function seedUser(username: string, role: 'user' | 'admin' = 'user'): Promise<{ userId: number; cookie: string }> {
  const now = new Date();
  const iso = now.toISOString();
  const inserted = await testEnv.DB.prepare(
    `INSERT INTO users (username, password_hash, timezone, role, disabled_at, last_login_at, created_at)
     VALUES (?, 'test-hash', 'Asia/Shanghai', ?, NULL, NULL, ?)`,
  ).bind(username, role, iso).run();
  const userId = Number(inserted.meta.last_row_id);
  const token = `test-token-${username}-${userId}`;
  await testEnv.DB.prepare('INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(createHash('sha256').update(token).digest('hex'), userId, iso, new Date(now.getTime() + 30 * 86_400_000).toISOString())
    .run();
  return { userId, cookie: `ee_session=${token}` };
}

interface SeedBankInput {
  slug: string;
  title?: string;
  version?: string | null;
  kind?: 'official' | 'custom';
  ownerUserId?: number | null;
  sortOrder?: number;
  words?: WordFixture[];
}

async function seedBank(input: SeedBankInput): Promise<{ bankId: number; wordIds: number[] }> {
  const now = new Date().toISOString();
  const inserted = await testEnv.DB.prepare(
    `INSERT INTO banks (slug, title, description, source_book_id, sort_order, kind, owner_user_id, version, created_at)
     VALUES (?, ?, '', NULL, ?, ?, ?, ?, ?)`,
  ).bind(
    input.slug, input.title ?? `词库 ${input.slug}`, input.sortOrder ?? 0, input.kind ?? 'official',
    input.ownerUserId ?? null, input.version === undefined ? 'v1' : input.version, now,
  ).run();
  const bankId = Number(inserted.meta.last_row_id);
  const wordIds: number[] = [];
  const words = input.words ?? [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    const result = await testEnv.DB.prepare(
      `INSERT INTO words (bank_id, rank, headword, normalized, phonetic_us, phonetic_uk, meaning_zh, pos, definitions_json, examples_json, synonyms_json, phrases_json, enrichment_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', '[]', 'done', ?)`,
    ).bind(
      bankId, index + 1, word.headword, word.headword.toLowerCase(), word.phoneticUs ?? null, word.phoneticUs ?? null,
      word.meaningZh, word.pos ?? null, JSON.stringify([{ zh: word.meaningZh }]), now,
    ).run();
    wordIds.push(Number(result.meta.last_row_id));
  }
  return { bankId, wordIds };
}

const OLD = '2026-03-01T00:00:00.000Z';

interface SeedCatalogInput {
  slug: string;
  version?: string;
  status?: string;
  bankId?: number | null;
  title?: string;
  sortOrder?: number;
  wordCount?: number;
  updatedAt?: string;
  downloadedAt?: string | null;
  lastError?: string | null;
  sha256?: string;
  fileSize?: number;
  zipUrl?: string;
  manifestFetchedAt?: string | null;
}

async function seedCatalog(input: SeedCatalogInput): Promise<void> {
  const version = input.version ?? 'v1';
  await testEnv.DB.prepare(
    `INSERT INTO wordbook_catalog (slug, title, description, source_book_id, sort_order, version, zip_url, sha256, file_size, word_count, status, bank_id, last_error, downloaded_at, manifest_fetched_at, updated_at)
     VALUES (?, ?, '', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    input.slug, input.title ?? `词书 ${input.slug}`, input.sortOrder ?? 1, version,
    input.zipUrl ?? `data/source-books/${input.slug}.zip`, input.sha256 ?? 'a'.repeat(64), input.fileSize ?? 1,
    input.wordCount ?? 0, input.status ?? 'ready', input.bankId ?? null, input.lastError ?? null,
    input.downloadedAt === undefined ? OLD : input.downloadedAt,
    input.manifestFetchedAt === undefined ? OLD : input.manifestFetchedAt,
    input.updatedAt ?? OLD,
  ).run();
}

async function setMeta(key: string, value: string): Promise<void> {
  await testEnv.DB.prepare('INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value).run();
}

interface CatalogDbRow {
  slug: string; title: string; version: string; status: string; bank_id: number | null;
  last_error: string | null; downloaded_at: string | null; updated_at: string; manifest_fetched_at: string | null;
}

async function catalogRow(slug: string): Promise<CatalogDbRow | null> {
  return await testEnv.DB.prepare('SELECT * FROM wordbook_catalog WHERE slug = ?').bind(slug).first<CatalogDbRow>();
}

async function bankRow(bankId: number): Promise<{ id: number; version: string | null; kind: string; title: string } | null> {
  return await testEnv.DB.prepare('SELECT * FROM banks WHERE id = ?').bind(bankId).first<{ id: number; version: string | null; kind: string; title: string }>();
}

async function settingsRow(userId: number): Promise<{ current_bank_id: number | null; theme: string; audio_source: string; accent: string } | null> {
  return await testEnv.DB.prepare('SELECT * FROM user_settings WHERE user_id = ?').bind(userId).first<{ current_bank_id: number | null; theme: string; audio_source: string; accent: string }>();
}

async function wordRows(bankId: number): Promise<Array<{ id: number; normalized: string; headword: string; meaning_zh: string }>> {
  const result = await testEnv.DB.prepare('SELECT id, normalized, headword, meaning_zh FROM words WHERE bank_id = ? ORDER BY normalized').bind(bankId).all<{ id: number; normalized: string; headword: string; meaning_zh: string }>();
  return result.results;
}

async function snapshotWordbookTables(): Promise<string> {
  const catalog = await testEnv.DB.prepare('SELECT * FROM wordbook_catalog ORDER BY slug').all<Record<string, unknown>>();
  const meta = await testEnv.DB.prepare('SELECT * FROM app_meta ORDER BY key').all<Record<string, unknown>>();
  const banks = await testEnv.DB.prepare('SELECT * FROM banks ORDER BY id').all<Record<string, unknown>>();
  return JSON.stringify({ catalog: catalog.results, meta: meta.results, banks: banks.results });
}

// ---------------------------------------------------------------------------
// Workflow step double: runs callbacks inline and records state after each step
// ---------------------------------------------------------------------------

interface StepDoubleOptions {
  failOn?: string;
  onAfter?: (name: string) => Promise<void> | void;
}

function makeStep(options: StepDoubleOptions = {}): { step: WorkflowStep; names: string[] } {
  const names: string[] = [];
  const step = {
    do: async (name: string, callback: (ctx: unknown) => Promise<unknown>) => {
      names.push(name);
      if (options.failOn === name) throw new Error(`forced failure at ${name}`);
      const result = await callback({ step: { name, count: 1 }, attempt: 1, config: {} });
      if (options.onAfter) await options.onAfter(name);
      return result;
    },
    sleep: async () => {},
    sleepUntil: async () => {},
    waitForEvent: async () => { throw new Error('waitForEvent unsupported in tests'); },
  } as unknown as WorkflowStep;
  return { step, names };
}

function fakeScheduledEnv(created: Array<{ slug: string; reason?: string }>, failing: Set<string> = new Set()): Env {
  const binding = {
    create: async (options: { params: WordbookWorkflowParams }) => {
      if (failing.has(options.params.slug)) throw new Error('workflow binding unavailable');
      created.push({ slug: options.params.slug, reason: options.params.reason });
      return { id: `wf-${options.params.slug}` };
    },
  };
  return {
    DB: testEnv.DB,
    STORAGE: testEnv.STORAGE,
    WORDBOOK_IMPORT: binding,
  } as unknown as Env;
}

const CONTROLLER = {} as ScheduledController;
const EXECUTION_CTX = {} as ExecutionContext;

beforeEach(async () => {
  await resetDatabase();
  await clearStorage();
});

// ---------------------------------------------------------------------------
// Manifest parsing / validation and R2 key layout
// ---------------------------------------------------------------------------

describe('manifest v2 parsing and validation', () => {
  it('accepts the published 81-book manifest and normalizes defaults', () => {
    const parsed = parseManifest(realManifest);
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.books).toHaveLength(81);
    expect(new Set(parsed.books.map((book) => book.slug)).size).toBe(81);
    expect(parsed.books[0]).toMatchObject({ slug: 'gaokao-image', version: '2026-12-17', preload: true });
    expect(parsed.books.filter((book) => book.preload === true).map((book) => book.slug)).toEqual(['gaokao-image', 'highschool-ordered', 'xdf-highschool']);
    expect(parsed.books.filter((book) => book.sortOrder >= 1).length).toBe(81);
    for (const book of parsed.books) {
      expect(book.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(book.slug).not.toContain('/');
      expect(book.version).not.toContain('/');
    }
    expect(parsed).toEqual(parseManifest(JSON.stringify(realManifest)));

    const minimal = parseManifest({
      schemaVersion: 2,
      updatedAt: '2026-12-17T00:00:00.000Z',
      books: [{ slug: 'solo', title: 'Solo', version: 'v1', zipUrl: 'zips/solo.zip', sha256: 'A'.repeat(64), fileSize: 1, wordCount: 0 }],
    });
    expect(minimal.books[0]).toEqual({
      slug: 'solo', title: 'Solo', description: '', sourceBookId: null, sortOrder: 1, version: 'v1',
      zipUrl: 'zips/solo.zip', sha256: 'a'.repeat(64), fileSize: 1, wordCount: 0,
    });
  });

  it('rejects malformed manifests with descriptive errors', () => {
    const valid = {
      slug: 'book-a', title: 'Book A', description: '', sourceBookId: null, sortOrder: 1,
      version: 'v1', zipUrl: 'zips/a.zip', sha256: 'a'.repeat(64), fileSize: 1, wordCount: 1,
    };
    const wrap = (books: unknown[], extra: Record<string, unknown> = {}) => ({
      schemaVersion: 2, updatedAt: '2026-12-17T00:00:00.000Z', books, ...extra,
    });
    const cases: Array<[unknown, RegExp]> = [
      ['not json', /JSON 解析失败/],
      [[valid], /manifest 必须是 JSON 对象/],
      [wrap([valid], { schemaVersion: 1 }), /schemaVersion/],
      [wrap([valid], { updatedAt: 'not-a-date' }), /updatedAt/],
      [wrap([]), /books 必须是非空数组/],
      [wrap([valid, { ...valid }]), /重复 slug/],
      [wrap([{ ...valid, title: '  ' }]), /title 必须是非空字符串/],
      [wrap([{ ...valid, sha256: 'abc' }]), /sha256/],
      [wrap([{ ...valid, fileSize: -1 }]), /fileSize/],
      [wrap([{ ...valid, wordCount: 1.5 }]), /wordCount/],
      [wrap([{ ...valid, preload: 'yes' }]), /preload/],
      [wrap([{ ...valid, description: 3 }]), /description/],
      [wrap([{ ...valid, sourceBookId: '  ' }]), /sourceBookId/],
    ];
    for (const [input, pattern] of cases) {
      expect(() => parseManifest(input), pattern.source).toThrow(ManifestValidationError);
      expect(() => parseManifest(input), pattern.source).toThrow(pattern);
    }
  });

  it('reads the manifest from wordbooks/manifest.json and rejects missing/invalid objects', async () => {
    await expect(readManifestFromR2(testEnv.STORAGE)).rejects.toThrow(/不存在词库清单/);
    await publishManifest([]);
    await expect(readManifestFromR2(testEnv.STORAGE)).rejects.toThrow(ManifestValidationError);
    const { book } = await buildBook({ slug: 'book-a', version: 'v1', words: [{ headword: 'alpha', meaningZh: '阿尔法' }] });
    const updatedAt = '2026-12-18T00:00:00.000Z';
    await publishManifest([book], updatedAt);
    const loaded = await readManifestFromR2(testEnv.STORAGE);
    expect(loaded.manifest.books).toEqual([expect.objectContaining({ slug: 'book-a', version: 'v1' })]);
    expect(loaded.manifest.updatedAt).toBe(updatedAt);
    expect(loaded.sha256).toBe(testSha256Hex(encoder.encode(JSON.stringify({ schemaVersion: 2, updatedAt, books: [book] }))));
  });
});

// ---------------------------------------------------------------------------
// Zip / JSONL validation
// ---------------------------------------------------------------------------

describe('wordbook zip and JSONL validation', () => {
  it('parses deflated and stored zips, skips junk lines and maps Youdao entries', async () => {
    const words: WordFixture[] = [
      { headword: 'apple', meaningZh: '苹果', pos: 'n.', phoneticUs: 'ˈæpl' },
      { headword: 'Banana', meaningZh: '香蕉' },
    ];
    const content = [
      JSON.stringify(youdaoEntry(words[0]!, 1)),
      'not json',
      JSON.stringify(youdaoEntry(words[1]!, 7)),
      JSON.stringify({ headWord: '' }),
    ].join('\n');
    const zip = await buildZip([
      { name: '__MACOSX/._words.json', content: 'ignored' },
      { name: '.hidden.json', content: 'ignored' },
      { name: 'data/words.json', content },
    ]);
    const parsed = await readWordbookZipBytes(zip);
    expect(parsed.entryName).toBe('data/words.json');
    expect(parsed.words.map((word) => word.headword)).toEqual(['apple', 'Banana']);
    expect(parsed.words.map((word) => word.normalized)).toEqual(['apple', 'banana']);
    expect(parsed.skipped).toBe(2);
    expect(parsed.words[0]).toMatchObject({
      rank: 1, headword: 'apple', normalized: 'apple', phoneticUs: 'ˈæpl', phoneticUk: 'ˈæpl',
      meaningZh: '苹果', pos: 'n.', definitions: [{ zh: '苹果', pos: 'n.' }],
    });
    expect(parsed.words[1]).toMatchObject({ rank: 7, meaningZh: '香蕉', phoneticUs: null });

    const stored = await buildZip([{ name: 'words.json', content, deflate: false }]);
    const storedParsed = await readWordbookZipBytes(stored);
    expect(storedParsed.words).toHaveLength(2);
    expect(storedParsed.words[0]!.headword).toBe('apple');
    expect(storedParsed.skipped).toBe(2);
    expect(await readWordbookZipBytes(zip.buffer as ArrayBuffer)).toMatchObject({ entryName: 'data/words.json' });
  });

  it('rejects non-zips, zips without JSON, unsupported compression and corrupt payloads', async () => {
    await expect(readWordbookZipBytes(encoder.encode('this is definitely not a zip file at all'))).rejects.toThrow(/zip/);
    const noJson = await buildZip([{ name: 'readme.txt', content: 'hello' }]);
    await expect(readWordbookZipBytes(noJson)).rejects.toThrow(/没有 JSON/);
    const stored = await buildZip([{ name: 'words.json', content: '{}', deflate: false }]);
    const cdOffset = new DataView(stored.buffer).getUint32(stored.length - 22 + 16, true);
    const unsupported = stored.slice();
    new DataView(unsupported.buffer).setUint16(cdOffset + 10, 12, true);
    await expect(readWordbookZipBytes(unsupported)).rejects.toThrow(/不支持的 zip 压缩方式: 12/);
    const corrupt = await buildZip([{ name: 'words.json', content: JSON.stringify(youdaoEntry({ headword: 'alpha', meaningZh: '阿尔法' }, 1)) }]);
    const cview = new DataView(corrupt.buffer);
    const corruptCdOffset = cdOffsetOf(corrupt);
    const localOffset = cview.getUint32(corruptCdOffset + 42, true);
    const compressedSize = cview.getUint32(corruptCdOffset + 20, true);
    const localNameLength = cview.getUint16(localOffset + 26, true);
    const localExtraLength = cview.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    for (let index = 0; index < compressedSize; index += 1) corrupt[dataStart + index] = 0xff;
    await expect(readWordbookZipBytes(corrupt)).rejects.toThrow(/解压失败/);
  });

  it('validates R2 zip presence, fileSize, SHA-256 and at least one valid word', async () => {
    const { book, zip } = await buildBook({ slug: 'book-a', version: 'v1', words: [{ headword: 'alpha', meaningZh: '阿尔法' }] });
    await expect(loadVerifiedWordbookZip(testEnv.STORAGE, book)).rejects.toThrow(/不存在/);
    await putBookZip(book, zip);
    await expect(loadVerifiedWordbookZip(testEnv.STORAGE, book)).resolves.toMatchObject({ bytes: zip.byteLength });
    await expect(loadVerifiedWordbookZip(testEnv.STORAGE, { ...book, fileSize: book.fileSize + 1 })).rejects.toThrow(/大小不符/);
    const corrupt = zip.slice();
    corrupt[corrupt.length - 1] ^= 0xff;
    await testEnv.STORAGE.put(wordbookZipKey(book.slug, book.version), corrupt);
    await expect(loadVerifiedWordbookZip(testEnv.STORAGE, book)).rejects.toThrow(/SHA-256/);
    const empty = await buildBook({ slug: 'empty-book', version: 'v1', words: [], junkLines: ['not json'] });
    await putBookZip(empty.book, empty.zip);
    await expect(loadVerifiedWordbookZip(testEnv.STORAGE, empty.book)).rejects.toThrow(/没有有效单词/);
  });
});

function cdOffsetOf(zip: Uint8Array): number {
  return new DataView(zip.buffer).getUint32(zip.length - 22 + 16, true);
}

// ---------------------------------------------------------------------------
// Workflow import: batching, versions, id preservation, retries
// ---------------------------------------------------------------------------

describe('wordbook import workflow', () => {
  it('imports a new version in batches, preserves ids/progress, keeps removed words and advances version only at finalize', async () => {
    const alice = await seedUser('alice');
    const old = await seedBank({
      slug: 'book-a', version: 'v1', title: '词书 A',
      words: [
        { headword: 'apple', meaningZh: '苹果 v1' },
        { headword: 'banana', meaningZh: '香蕉 v1' },
        { headword: 'cherry', meaningZh: '樱桃 v1' },
      ],
    });
    const appleId = old.wordIds[0]!;
    const bananaId = old.wordIds[1]!;
    const cherryId = old.wordIds[2]!;
    await testEnv.DB.prepare("INSERT INTO user_words (user_id, word_id, bank_id, status, created_at, updated_at) VALUES (?, ?, ?, 'known', ?, ?)").bind(alice.userId, appleId, old.bankId, OLD, OLD).run();
    await testEnv.DB.prepare("INSERT INTO user_words (user_id, word_id, bank_id, status, learned_on, first_heard_at, created_at, updated_at) VALUES (?, ?, ?, 'learning', '2026-02-28', ?, ?, ?)").bind(alice.userId, cherryId, old.bankId, OLD, OLD, OLD).run();
    await seedCatalog({ slug: 'book-a', version: 'v2', status: 'downloading', bankId: old.bankId, wordCount: 3 });

    const { book, zip } = await buildBook({
      slug: 'book-a', version: 'v2', title: '词书 A v2', sortOrder: 9,
      words: [
        { headword: 'apple', meaningZh: '苹果 v2' },
        { headword: 'date', meaningZh: '枣 v2' },
        { headword: 'elder', meaningZh: '接骨木 v2' },
      ],
      wordCount: 3,
    });
    await publishManifest([book]);
    await putBookZip(book, zip);

    const probes: Array<{ name: string; bankVersion: string | null; catalogStatus: string }> = [];
    const { step, names } = makeStep({
      onAfter: async (name) => {
        probes.push({
          name,
          bankVersion: (await bankRow(old.bankId))?.version ?? null,
          catalogStatus: (await catalogRow('book-a'))?.status ?? 'missing',
        });
      },
    });
    const summary = await runWordbookImport(fakeScheduledEnv([]), 'book-a', step);
    expect(summary).toEqual({ slug: 'book-a', bankId: old.bankId, wordCount: 5 });
    expect(names).toEqual(['load-manifest', 'prepare-import', 'import-chunk-0', 'finalize']);

    // bank.version stays v1 until finalize, even though new-version words are being written.
    expect(probes.filter((probe) => probe.name !== 'finalize').every((probe) => probe.bankVersion === 'v1')).toBe(true);
    expect(probes.find((probe) => probe.name === 'prepare-import')?.catalogStatus).toBe('downloading');
    expect(probes.find((probe) => probe.name === 'import-chunk-0')?.catalogStatus).toBe('downloading');
    expect(probes.find((probe) => probe.name === 'finalize')).toMatchObject({ bankVersion: 'v2', catalogStatus: 'ready' });

    const rows = await wordRows(old.bankId);
    expect(rows.map((row) => row.normalized)).toEqual(['apple', 'banana', 'cherry', 'date', 'elder']);
    const byNormalized = new Map(rows.map((row) => [row.normalized, row]));
    expect(byNormalized.get('apple')!.id).toBe(appleId);
    expect(byNormalized.get('apple')!.meaning_zh).toBe('苹果 v2');
    expect(byNormalized.get('banana')!.id).toBe(bananaId);
    expect(byNormalized.get('banana')!.meaning_zh).toBe('香蕉 v1');
    expect(byNormalized.get('cherry')!.id).toBe(cherryId);
    expect(byNormalized.get('cherry')!.meaning_zh).toBe('樱桃 v1');
    expect(byNormalized.get('date')!.id).toBeGreaterThan(cherryId);
    expect(byNormalized.get('elder')!.id).toBeGreaterThan(cherryId);

    const progress = await testEnv.DB.prepare('SELECT word_id, status FROM user_words WHERE user_id = ? AND bank_id = ? ORDER BY word_id').bind(alice.userId, old.bankId).all<{ word_id: number; status: string }>();
    expect(progress.results).toEqual([{ word_id: appleId, status: 'known' }, { word_id: cherryId, status: 'learning' }]);

    const bank = await bankRow(old.bankId);
    expect(bank).toMatchObject({ version: 'v2', kind: 'official', title: '词书 A v2' });
    const catalog = await catalogRow('book-a');
    expect(catalog).toMatchObject({ status: 'ready', version: 'v2', bank_id: old.bankId, last_error: null, manifest_fetched_at: expect.any(String) });
    expect(catalog?.downloaded_at).toBeTruthy();
    const staging = await testEnv.STORAGE.list({ prefix: 'tmp/wordbook-import/book-a/v2/' });
    expect(staging.objects).toEqual([]);

    // Re-running the same import is idempotent: same ids, same content, same progress.
    const second = makeStep();
    const again = await runWordbookImport(fakeScheduledEnv([]), 'book-a', second.step);
    expect(again).toEqual({ slug: 'book-a', bankId: old.bankId, wordCount: 5 });
    expect(second.names).toEqual(['load-manifest', 'prepare-import', 'import-chunk-0', 'finalize']);
    const rowsAgain = await wordRows(old.bankId);
    expect(rowsAgain).toEqual(rows);
    const progressAgain = await testEnv.DB.prepare('SELECT word_id, status FROM user_words WHERE user_id = ? AND bank_id = ? ORDER BY word_id').bind(alice.userId, old.bankId).all<{ word_id: number; status: string }>();
    expect(progressAgain.results).toEqual(progress.results);
    expect((await catalogRow('book-a'))?.status).toBe('ready');
  });

  it('deduplicates normalized headwords on first import (first occurrence wins) and creates a missing catalog row', async () => {
    const { book, zip } = await buildBook({
      slug: 'fresh-book', version: '2026-12-18', title: '新词书',
      words: [
        { headword: 'Apple', meaningZh: '苹果 第一' },
        { headword: 'apple', meaningZh: '苹果 第二' },
        { headword: 'banana', meaningZh: '香蕉' },
      ],
      wordCount: 3,
    });
    await publishManifest([book]);
    await putBookZip(book, zip);
    const { step, names } = makeStep();
    const summary = await runWordbookImport(fakeScheduledEnv([]), 'fresh-book', step);
    expect(names).toEqual(['load-manifest', 'prepare-import', 'import-chunk-0', 'finalize']);
    expect(summary.wordCount).toBe(2);
    const bank = await bankRow(summary.bankId);
    expect(bank).toMatchObject({ version: '2026-12-18', kind: 'official', title: '新词书' });
    const rows = await wordRows(summary.bankId);
    expect(rows.map((row) => row.normalized)).toEqual(['apple', 'banana']);
    expect(rows[0]!.headword).toBe('Apple');
    expect(rows[0]!.meaning_zh).toBe('苹果 第一');
    const catalog = await catalogRow('fresh-book');
    expect(catalog).toMatchObject({ status: 'ready', version: '2026-12-18', bank_id: summary.bankId, last_error: null });
    expect((await catalogRow('fresh-book'))?.downloaded_at).toBeTruthy();
  });

  it('fails a 401-word import at the second chunk, keeps the old version usable, and succeeds on retry', async () => {
    const alice = await seedUser('alice');
    const old = await seedBank({ slug: 'book-b', version: 'v1', words: [{ headword: 'oldword', meaningZh: '旧词' }] });
    const oldWordId = old.wordIds[0]!;
    await testEnv.DB.prepare("INSERT INTO user_words (user_id, word_id, bank_id, status, created_at, updated_at) VALUES (?, ?, ?, 'learned', ?, ?)").bind(alice.userId, oldWordId, old.bankId, OLD, OLD).run();
    await seedCatalog({ slug: 'book-b', version: 'v2', status: 'downloading', bankId: old.bankId, wordCount: 401 });

    const words: WordFixture[] = Array.from({ length: 401 }, (_, index) => ({
      headword: `wording${String(index).padStart(3, '0')}`,
      meaningZh: `释义 ${index}`,
    }));
    const { book, zip } = await buildBook({ slug: 'book-b', version: 'v2', words, wordCount: 401 });
    await publishManifest([book]);
    await putBookZip(book, zip);
    expect(Math.ceil(401 / IMPORT_CHUNK_WORDS)).toBe(2);

    const env = fakeScheduledEnv([]);
    const failing = makeStep({ failOn: 'import-chunk-1' });
    await expect(runWordbookImport(env, 'book-b', failing.step)).rejects.toThrow(/forced failure at import-chunk-1/);
    expect(failing.names).toEqual(['load-manifest', 'prepare-import', 'import-chunk-0', 'import-chunk-1']);

    // Old version is untouched and still selectable while the catalog records the failure.
    expect((await bankRow(old.bankId))?.version).toBe('v1');
    const failedCatalog = await catalogRow('book-b');
    expect(failedCatalog).toMatchObject({ status: 'failed', version: 'v2', bank_id: old.bankId });
    expect(failedCatalog?.last_error).toContain('forced failure at import-chunk-1');
    expect((await wordRows(old.bankId)).map((row) => row.normalized)).toContain('oldword');
    expect((await wordRows(old.bankId)).length).toBe(401);
    expect((await wordRows(old.bankId)).some((row) => row.normalized === 'wording400')).toBe(false);

    const listed = await request('/api/wordbooks', { cookie: alice.cookie });
    expect(listed.status).toBe(200);
    const listedBody = (await listed.json()) as any;
    expect(listedBody.catalog.find((entry: any) => entry.slug === 'book-b')).toMatchObject({
      status: 'failed', version: 'v2', updateAvailable: true, bankId: old.bankId, bankWordCount: 401,
    });
    const selected = await request('/api/wordbooks/catalog/book-b/select', { method: 'POST', cookie: alice.cookie, body: {} });
    expect(selected.status).toBe(200);
    const selectedBody = (await selected.json()) as any;
    expect(selectedBody.bank).toMatchObject({ id: old.bankId, version: 'v1' });
    expect(selectedBody.catalog).toMatchObject({ status: 'failed', version: 'v2', updateAvailable: true });
    expect((await catalogRow('book-b'))?.status).toBe('failed');

    // Retry completes the import: earlier chunk is re-upserted, second chunk is added, progress survives.
    const retry = makeStep();
    const summary = await runWordbookImport(env, 'book-b', retry.step);
    expect(retry.names).toEqual(['load-manifest', 'prepare-import', 'import-chunk-0', 'import-chunk-1', 'finalize']);
    expect(summary.bankId).toBe(old.bankId);
    expect(summary.wordCount).toBe(402);
    const rows = await wordRows(old.bankId);
    expect(rows).toHaveLength(402);
    expect(rows.filter((row) => row.normalized.startsWith('wording'))).toHaveLength(401);
    expect(rows.find((row) => row.normalized === 'oldword')?.id).toBe(oldWordId);
    expect((await bankRow(old.bankId))?.version).toBe('v2');
    expect(await catalogRow('book-b')).toMatchObject({ status: 'ready', version: 'v2', bank_id: old.bankId, last_error: null });
    const progress = await testEnv.DB.prepare('SELECT word_id, status FROM user_words WHERE user_id = ? AND bank_id = ?').bind(alice.userId, old.bankId).all<{ word_id: number; status: string }>();
    expect(progress.results).toEqual([{ word_id: oldWordId, status: 'learned' }]);
  });

  it('rejects bad archives without creating banks and records the failure on a claimed catalog row', async () => {
    await seedCatalog({ slug: 'bad-book', version: 'v1', status: 'downloading', bankId: null, downloadedAt: null });
    const { book, zip } = await buildBook({ slug: 'bad-book', version: 'v1', words: [{ headword: 'alpha', meaningZh: '阿尔法' }] });
    await publishManifest([book]);
    const corrupt = zip.slice();
    corrupt[corrupt.length - 1] ^= 0xff;
    // Same size, different bytes: fileSize passes, SHA-256 fails before any D1 write.
    await putBookZip(book, corrupt);
    const { step } = makeStep();
    await expect(runWordbookImport(fakeScheduledEnv([]), 'bad-book', step)).rejects.toThrow(/SHA-256/);
    const catalog = await catalogRow('bad-book');
    expect(catalog).toMatchObject({ status: 'failed', bank_id: null });
    expect(catalog?.last_error).toContain('SHA-256');
    expect(await testEnv.DB.prepare("SELECT id FROM banks WHERE slug = 'bad-book'").first()).toBeNull();
    expect(await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM words").first<{ n: number }>()).toEqual({ n: 0 });
    expect((await testEnv.STORAGE.list({ prefix: 'tmp/wordbook-import/bad-book/' })).objects).toEqual([]);

    // Unknown slug fails cleanly without touching any catalog row.
    const { step: missingStep } = makeStep();
    await expect(runWordbookImport(fakeScheduledEnv([]), 'no-such-book', missingStep)).rejects.toThrow(/manifest 中不存在词库/);
    expect(await catalogRow('no-such-book')).toBeNull();
  });

  it('refuses to import when the D1 catalog version is not the manifest version', async () => {
    const bank = await seedBank({ slug: 'book-a', version: 'v1', words: [{ headword: 'alpha', meaningZh: '阿尔法' }] });
    await seedCatalog({ slug: 'book-a', version: 'v1', status: 'ready', bankId: bank.bankId });
    const { book, zip } = await buildBook({ slug: 'book-a', version: 'v2', words: [{ headword: 'alpha', meaningZh: '阿尔法 v2' }] });
    await publishManifest([book]);
    await putBookZip(book, zip);
    const { step } = makeStep();
    await expect(runWordbookImport(fakeScheduledEnv([]), 'book-a', step)).rejects.toThrow(/版本与 manifest 不一致/);
    expect(await catalogRow('book-a')).toMatchObject({ version: 'v1', status: 'ready' });
    expect((await bankRow(bank.bankId))?.version).toBe('v1');
  });
  it('exposes the Workflow class from the entry module', async () => {
    const { WordbookImportWorkflow } = await import('../src/jobs/wordbook-workflow.ts');
    expect(typeof WordbookImportWorkflow).toBe('function');
  });
});

// ---------------------------------------------------------------------------
// GET /api/wordbooks, ?refresh=1 and POST /refresh
// ---------------------------------------------------------------------------

describe('GET /api/wordbooks catalog read, refresh comparison and calibration', () => {
  it('returns the 81-book D1 catalog with updateAvailable semantics, only own custom banks, and does not clean up stale rows', async () => {
    const alice = await seedUser('alice');
    const bob = await seedUser('bob');
    const currentBank = await seedBank({ slug: 'book-01', version: 'v1', words: [{ headword: 'alpha', meaningZh: '阿尔法' }] });
    const outdatedBank = await seedBank({ slug: 'book-02', version: 'v1', words: [{ headword: 'beta', meaningZh: '贝塔' }, { headword: 'gamma', meaningZh: '伽马' }] });
    for (let index = 1; index <= 81; index += 1) {
      const slug = `book-${String(index).padStart(2, '0')}`;
      await seedCatalog({
        slug,
        sortOrder: index === 2 ? 1 : index === 1 ? 2 : index,
        version: slug === 'book-02' ? 'v2' : 'v1',
        status: 'ready',
        bankId: slug === 'book-01' ? currentBank.bankId : slug === 'book-02' ? outdatedBank.bankId : null,
        wordCount: 2,
        downloadedAt: slug === 'book-03' ? null : OLD,
      });
    }
    // A stale 'downloading' marker must survive a plain GET (only Cron resets stale rows).
    await testEnv.DB.prepare("UPDATE wordbook_catalog SET status = 'downloading', bank_id = NULL, downloaded_at = NULL, last_error = NULL, updated_at = ? WHERE slug = 'book-81'").bind('2020-01-01T00:00:00.000Z').run();
    const aliceCustom1 = await seedBank({ slug: 'custom-a1', kind: 'custom', ownerUserId: alice.userId, version: null, title: 'A1', words: [{ headword: 'x', meaningZh: 'X' }] });
    await seedBank({ slug: 'custom-a2', kind: 'custom', ownerUserId: alice.userId, version: null, title: 'A2' });
    await seedBank({ slug: 'custom-b1', kind: 'custom', ownerUserId: bob.userId, version: null, title: 'B1' });
    const fetchedAt = new Date().toISOString();
    await setMeta('wordbook.manifest.fetchedAt', fetchedAt);
    await setMeta('wordbook.manifest.sha256', 'b'.repeat(64));

    // R2 has no manifest at all: the plain read still succeeds from D1.
    const response = await request('/api/wordbooks', { cookie: alice.cookie });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const body = (await response.json()) as any;
    expect(body.manifest).toEqual({ source: 'cache', fetchedAt, stale: false, error: null });
    expect(body.catalog).toHaveLength(81);
    expect(body.catalog.slice(0, 3).map((entry: any) => entry.slug)).toEqual(['book-02', 'book-01', 'book-03']);
    expect(body.catalog.find((entry: any) => entry.slug === 'book-01')).toMatchObject({
      version: 'v1', status: 'ready', bankId: currentBank.bankId, updateAvailable: false, bankWordCount: 1,
    });
    expect(body.catalog.find((entry: any) => entry.slug === 'book-02')).toMatchObject({
      version: 'v2', status: 'ready', bankId: outdatedBank.bankId, updateAvailable: true, bankWordCount: 2,
    });
    expect(body.catalog.find((entry: any) => entry.slug === 'book-03')).toMatchObject({
      bankId: null, updateAvailable: false, bankWordCount: null, downloadedAt: null,
    });
    expect(body.catalog.find((entry: any) => entry.slug === 'book-02')).not.toHaveProperty('bankVersion');
    expect(body.catalog.find((entry: any) => entry.slug === 'book-81').status).toBe('downloading');
    expect((await catalogRow('book-81'))?.status).toBe('downloading');
    expect(body.customBanks.map((entry: any) => entry.slug)).toEqual(['custom-a2', 'custom-a1']);
    expect(body.customBanks[1]).toMatchObject({
      id: aliceCustom1.bankId, slug: 'custom-a1', kind: 'custom', ownerUserId: alice.userId, version: null, wordCount: 1,
    });
    expect(body.customBanks.some((entry: any) => entry.slug === 'custom-b1')).toBe(false);

    const bobResponse = await request('/api/wordbooks', { cookie: bob.cookie });
    const bobBody = (await bobResponse.json()) as any;
    expect(bobBody.customBanks.map((entry: any) => entry.slug)).toEqual(['custom-b1']);
    expect(bobBody.catalog).toHaveLength(81);

    // Another user's session is required; cache metadata older than 24h is reported stale.
    expect((await request('/api/wordbooks')).status).toBe(401);
    await setMeta('wordbook.manifest.fetchedAt', '2020-01-01T00:00:00.000Z');
    const staleBody = (await (await request('/api/wordbooks', { cookie: alice.cookie })).json()) as any;
    expect(staleBody.manifest).toMatchObject({ source: 'cache', stale: true });
    await testEnv.DB.prepare("DELETE FROM app_meta WHERE key LIKE 'wordbook.manifest.%'").run();
    const noneBody = (await (await request('/api/wordbooks', { cookie: alice.cookie })).json()) as any;
    expect(noneBody.manifest).toEqual({ source: 'none', fetchedAt: null, stale: true, error: null });
  });

  it('GET ?refresh=1 re-reads the R2 manifest only for comparison and never writes D1', async () => {
    const alice = await seedUser('alice');
    const bank = await seedBank({ slug: 'book-a', version: 'v1', words: [{ headword: 'alpha', meaningZh: '阿尔法' }] });
    await seedCatalog({ slug: 'book-a', version: 'v1', status: 'ready', bankId: bank.bankId, wordCount: 1 });
    await setMeta('wordbook.manifest.fetchedAt', '2026-03-02T00:00:00.000Z');
    await setMeta('wordbook.manifest.sha256', 'c'.repeat(64));
    await setMeta('wordbook.manifest.body', '{"legacy":true}');
    const { book: v2 } = await buildBook({ slug: 'book-a', version: 'v2', title: '词书 A v2', sortOrder: 5, words: [{ headword: 'alpha', meaningZh: '阿尔法 v2' }] });
    await publishManifest([v2], '2026-12-18T00:00:00.000Z');
    const before = await snapshotWordbookTables();

    const response = await request('/api/wordbooks?refresh=1', { cookie: alice.cookie });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const body = (await response.json()) as any;
    expect(body.manifest).toMatchObject({ source: 'remote', stale: false, error: null });
    expect(typeof body.manifest.fetchedAt).toBe('string');
    // Catalog still reflects D1, not the R2 manifest that was read for comparison.
    expect(body.catalog.find((entry: any) => entry.slug === 'book-a')).toMatchObject({
      version: 'v1', title: '词书 book-a', status: 'ready', bankId: bank.bankId, updateAvailable: false, bankWordCount: 1,
    });
    expect(await snapshotWordbookTables()).toBe(before);

    const truthy = await request('/api/wordbooks?refresh=true', { cookie: alice.cookie });
    expect(truthy.status).toBe(200);
    expect(((await truthy.json()) as any).manifest.source).toBe('remote');
    const normal = await request('/api/wordbooks', { cookie: alice.cookie });
    expect(((await normal.json()) as any).manifest).toMatchObject({ source: 'cache', fetchedAt: '2026-03-02T00:00:00.000Z' });
  });

  it('GET ?refresh=1 falls back to cached metadata with stale/error, and 503s only when nothing is available', async () => {
    const alice = await seedUser('alice');
    await seedCatalog({ slug: 'book-a', version: 'v1', status: 'ready', bankId: null });
    const fetchedAt = '2026-03-02T00:00:00.000Z';
    await setMeta('wordbook.manifest.fetchedAt', fetchedAt);
    const before = await snapshotWordbookTables();

    // R2 has no manifest.
    const fallback = await request('/api/wordbooks?refresh=1', { cookie: alice.cookie });
    expect(fallback.status).toBe(200);
    const fallbackBody = (await fallback.json()) as any;
    expect(fallbackBody.manifest).toMatchObject({ source: 'cache', fetchedAt, stale: true });
    expect(fallbackBody.manifest.error).toBeTruthy();
    expect(fallbackBody.catalog).toHaveLength(1);
    expect(await snapshotWordbookTables()).toBe(before);

    // Invalid manifest payload is treated the same way.
    await testEnv.STORAGE.put('wordbooks/manifest.json', JSON.stringify({ schemaVersion: 1, books: [] }));
    const invalid = await request('/api/wordbooks?refresh=1', { cookie: alice.cookie });
    expect(invalid.status).toBe(200);
    expect(((await invalid.json()) as any).manifest).toMatchObject({ source: 'cache', stale: true });
    expect(await snapshotWordbookTables()).toBe(before);

    // No cached metadata and no manifest: the old API contract returns 503 MANIFEST_UNAVAILABLE.
    await testEnv.DB.prepare("DELETE FROM app_meta WHERE key LIKE 'wordbook.manifest.%'").run();
    const unavailable = await request('/api/wordbooks?refresh=1', { cookie: alice.cookie });
    expect(unavailable.status).toBe(503);
    expect(((await unavailable.json()) as any).error.code).toBe('MANIFEST_UNAVAILABLE');
    const anon = await request('/api/wordbooks?refresh=1');
    expect(anon.status).toBe(401);
  });

  it('POST /api/wordbooks/refresh calibrates catalog metadata/versions on the primary DB without zips, imports or Workflows', async () => {
    const alice = await seedUser('alice');
    const bankA = await seedBank({ slug: 'book-a', version: 'v1', title: '词书 A', words: [{ headword: 'alpha', meaningZh: '阿尔法' }] });
    await seedCatalog({ slug: 'book-a', version: 'v1', status: 'ready', bankId: bankA.bankId, wordCount: 1 });
    const bankC = await seedBank({ slug: 'book-c', version: 'v1', words: [{ headword: 'gamma', meaningZh: '伽马' }, { headword: 'delta', meaningZh: '德尔塔' }] });
    const bankOffline = await seedBank({ slug: 'offline-book', version: 'v1', words: [{ headword: 'omega', meaningZh: '欧米伽' }] });
    await seedCatalog({ slug: 'offline-book', version: 'v1', status: 'ready', bankId: bankOffline.bankId });
    await seedCatalog({ slug: 'ghost-book', version: 'v1', status: 'idle', bankId: null, downloadedAt: null });

    const { book: bookA2 } = await buildBook({ slug: 'book-a', version: 'v2', title: '词书 A v2', description: '新描述', sortOrder: 1, words: [{ headword: 'alpha', meaningZh: '阿尔法 v2' }] });
    const { book: bookB } = await buildBook({ slug: 'book-b', version: 'v1', title: '词书 B', sortOrder: 2, words: [{ headword: 'beta', meaningZh: '贝塔' }] });
    const { book: bookC } = await buildBook({ slug: 'book-c', version: 'v1', title: '词书 C', sortOrder: 3, words: [{ headword: 'gamma', meaningZh: '伽马' }, { headword: 'delta', meaningZh: '德尔塔' }] });
    // Only the manifest is published: no zip objects exist in R2.
    await publishManifest([bookA2, bookB, bookC], '2026-12-18T00:00:00.000Z');

    const response = await request('/api/wordbooks/refresh', { method: 'POST', cookie: alice.cookie, body: {} });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const body = (await response.json()) as any;
    expect(body.manifest).toMatchObject({ source: 'remote', stale: false, error: null });
    expect(body.catalog.find((entry: any) => entry.slug === 'book-a')).toMatchObject({
      title: '词书 A v2', description: '新描述', version: 'v2', status: 'ready', bankId: bankA.bankId,
      updateAvailable: true, bankWordCount: 1, wordCount: 1,
    });
    expect(body.catalog.find((entry: any) => entry.slug === 'book-b')).toMatchObject({
      version: 'v1', status: 'idle', bankId: null, updateAvailable: false, bankWordCount: null,
    });
    expect(body.catalog.find((entry: any) => entry.slug === 'book-c')).toMatchObject({
      title: '词书 C', status: 'ready', bankId: bankC.bankId, updateAvailable: false, bankWordCount: 2,
    });
    expect(body.catalog.some((entry: any) => entry.slug === 'ghost-book')).toBe(false);
    expect(body.catalog.some((entry: any) => entry.slug === 'offline-book')).toBe(true);
    expect(body.catalog.some((entry: any) => entry.status === 'downloading')).toBe(false);

    // Light calibration only: banks.version and word content stay untouched until a Workflow succeeds.
    expect((await bankRow(bankA.bankId))?.version).toBe('v1');
    expect(await wordRows(bankA.bankId)).toEqual([expect.objectContaining({ normalized: 'alpha', meaning_zh: '阿尔法' })]);
    expect(await catalogRow('ghost-book')).toBeNull();

    // Only light manifest metadata is written; the full body is not stored in D1.
    const metaRows = await testEnv.DB.prepare("SELECT key, value FROM app_meta WHERE key LIKE 'wordbook.manifest.%'").all<{ key: string; value: string }>();
    const meta = new Map(metaRows.results.map((row) => [row.key, row.value]));
    expect(meta.get('wordbook.manifest.sha256')).toMatch(/^[a-f0-9]{64}$/);
    expect(meta.get('wordbook.manifest.updatedAt')).toBe('2026-12-18T00:00:00.000Z');
    expect(meta.get('wordbook.manifest.fetchedAt')).toBeTruthy();
    expect(meta.has('wordbook.manifest.body')).toBe(false);
    // No zips were downloaded or staged by a refresh.
    expect((await testEnv.STORAGE.list({ prefix: 'tmp/wordbook-import/' })).objects).toEqual([]);
  });

  it('POST refresh enforces auth/CSRF, keeps D1 intact on R2 failure and 503s without cached metadata', async () => {
    const alice = await seedUser('alice');
    await seedCatalog({ slug: 'book-a', version: 'v1', status: 'ready', bankId: null });
    // Missing/incorrect CSRF header is rejected before auth.
    const noCsrf = await request('/api/wordbooks/refresh', {
      method: 'POST', cookie: alice.cookie, rawBody: '{}',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'not-easily-english' },
    });
    expect(noCsrf.status).toBe(403);
    expect(((await noCsrf.json()) as any).error.code).toBe('CSRF_HEADER_MISSING');
    const anon = await request('/api/wordbooks/refresh', { method: 'POST', rawBody: '{}', headers: { 'content-type': 'application/json' } });
    expect(anon.status).toBe(401);
    const anonSelect = await request('/api/wordbooks/catalog/book-a/select', { method: 'POST', rawBody: '{}', headers: { 'content-type': 'application/json' } });
    expect(anonSelect.status).toBe(401);

    // R2 manifest absent + no cached metadata → 503 and nothing changes.
    const before = await snapshotWordbookTables();
    const unavailable = await request('/api/wordbooks/refresh', { method: 'POST', cookie: alice.cookie, body: {} });
    expect(unavailable.status).toBe(503);
    expect(((await unavailable.json()) as any).error.code).toBe('MANIFEST_UNAVAILABLE');
    expect(await snapshotWordbookTables()).toBe(before);

    // Cached metadata exists → 200 with stale metadata, no catalog writes.
    await setMeta('wordbook.manifest.fetchedAt', '2026-03-02T00:00:00.000Z');
    const beforeStale = await snapshotWordbookTables();
    const stale = await request('/api/wordbooks/refresh', { method: 'POST', cookie: alice.cookie, body: {} });
    expect(stale.status).toBe(200);
    const staleBody = (await stale.json()) as any;
    expect(staleBody.manifest).toMatchObject({ source: 'cache', fetchedAt: '2026-03-02T00:00:00.000Z', stale: true });
    expect(staleBody.manifest.error).toBeTruthy();
    expect(await snapshotWordbookTables()).toBe(beforeStale);

    // Invalid R2 manifest behaves like an R2 failure.
    await testEnv.STORAGE.put('wordbooks/manifest.json', JSON.stringify({ schemaVersion: 2, updatedAt: 'bad', books: [] }));
    const invalid = await request('/api/wordbooks/refresh', { method: 'POST', cookie: alice.cookie, body: {} });
    expect(invalid.status).toBe(200);
    expect(((await invalid.json()) as any).manifest).toMatchObject({ source: 'cache', stale: true });
    expect(await snapshotWordbookTables()).toBe(beforeStale);
  });
});

// ---------------------------------------------------------------------------
// POST /api/wordbooks/catalog/:slug/select
// ---------------------------------------------------------------------------

describe('POST /api/wordbooks/catalog/:slug/select', () => {
  it('activates a ready latest bank directly, repairs a stale marker and preserves unrelated settings', async () => {
    const alice = await seedUser('alice');
    const bank = await seedBank({ slug: 'book-a', version: 'v1', words: [{ headword: 'alpha', meaningZh: '阿尔法' }, { headword: 'bravo', meaningZh: '好极了' }] });
    await seedCatalog({ slug: 'book-a', version: 'v1', status: 'failed', bankId: bank.bankId, lastError: '旧错误', downloadedAt: null, wordCount: 2 });
    await testEnv.DB.prepare("INSERT INTO user_settings (user_id, current_bank_id, audio_source, explain_source, accent, theme, updated_at) VALUES (?, NULL, 'youdao', 'iciba', 'uk', 'dark', ?)").bind(alice.userId, OLD).run();

    const response = await request('/api/wordbooks/catalog/book-a/select', { method: 'POST', cookie: alice.cookie, body: {} });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const body = (await response.json()) as any;
    expect(body.bank).toMatchObject({ id: bank.bankId, slug: 'book-a', version: 'v1', wordCount: 2, kind: 'official', ownerUserId: null });
    expect(body.catalog).toMatchObject({
      slug: 'book-a', status: 'ready', version: 'v1', bankId: bank.bankId, updateAvailable: false, bankWordCount: 2, lastError: null,
    });
    expect(body.catalog.downloadedAt).toBeTruthy();
    const catalog = await catalogRow('book-a');
    expect(catalog).toMatchObject({ status: 'ready', last_error: null, bank_id: bank.bankId });
    expect(catalog?.downloaded_at).toBeTruthy();
    const settings = await settingsRow(alice.userId);
    expect(settings).toMatchObject({ current_bank_id: bank.bankId, audio_source: 'youdao', explain_source: 'iciba', accent: 'uk', theme: 'dark' });
    // No zip exists in R2 and select still succeeded: it never downloads or imports.
    expect((await testEnv.STORAGE.list()).objects).toEqual([]);
  });

  it('returns the usable old bank while a newer catalog version is ready/idle/downloading/failed, without changing catalog or starting work', async () => {
    const alice = await seedUser('alice');
    const bank = await seedBank({ slug: 'book-a', version: 'v1', words: [{ headword: 'alpha', meaningZh: '阿尔法' }] });
    await seedCatalog({ slug: 'book-a', version: 'v2', status: 'ready', bankId: bank.bankId, wordCount: 1, downloadedAt: OLD });

    for (const status of ['ready', 'idle', 'downloading', 'failed'] as const) {
      await testEnv.DB.prepare('UPDATE wordbook_catalog SET status = ?, last_error = ? WHERE slug = ?')
        .bind(status, status === 'failed' ? '导入失败' : null, 'book-a').run();
      const response = await request('/api/wordbooks/catalog/book-a/select', { method: 'POST', cookie: alice.cookie, body: {} });
      expect(response.status, status).toBe(200);
      const body = (await response.json()) as any;
      expect(body.bank, status).toMatchObject({ id: bank.bankId, version: 'v1', wordCount: 1 });
      expect(body.catalog, status).toMatchObject({
        status, version: 'v2', bankId: bank.bankId, updateAvailable: true, bankWordCount: 1,
        lastError: status === 'failed' ? '导入失败' : null,
      });
      const row = await catalogRow('book-a');
      expect(row?.status, status).toBe(status);
      expect(row?.version).toBe('v2');
      expect((await bankRow(bank.bankId))?.version).toBe('v1');
      expect((await settingsRow(alice.userId))?.current_bank_id).toBe(bank.bankId);
    }
  });

  it('reports in-progress/failed when no usable bank exists, and rejects unknown slugs', async () => {
    const alice = await seedUser('alice');
    await seedCatalog({ slug: 'idle-book', version: 'v1', status: 'idle', bankId: null, downloadedAt: null });
    await seedCatalog({ slug: 'downloading-book', version: 'v1', status: 'downloading', bankId: null, downloadedAt: null });
    await seedCatalog({ slug: 'failed-book', version: 'v1', status: 'failed', bankId: null, lastError: 'SHA-256 校验失败', downloadedAt: null });
    const partial = await seedBank({ slug: 'partial-book', version: null, words: [{ headword: 'partial', meaningZh: '部分' }] });
    await seedCatalog({ slug: 'partial-book', version: 'v1', status: 'downloading', bankId: partial.bankId, downloadedAt: null });
    const custom = await seedBank({ slug: 'conflict-book', kind: 'custom', ownerUserId: alice.userId, version: null, title: '自建' });
    await seedCatalog({ slug: 'conflict-book', version: 'v1', status: 'ready', bankId: custom.bankId });

    const cases: Array<[string, number, string]> = [
      ['idle-book', 409, 'WORD_BOOK_IN_PROGRESS'],
      ['downloading-book', 409, 'WORD_BOOK_IN_PROGRESS'],
      ['partial-book', 409, 'WORD_BOOK_IN_PROGRESS'],
      ['failed-book', 502, 'WORD_BOOK_DOWNLOAD_FAILED'],
      ['conflict-book', 502, 'WORD_BOOK_INVALID'],
    ];
    for (const [slug, status, code] of cases) {
      const response = await request(`/api/wordbooks/catalog/${slug}/select`, { method: 'POST', cookie: alice.cookie, body: {} });
      expect(response.status, slug).toBe(status);
      const body = (await response.json()) as any;
      expect(body.error.code, slug).toBe(code);
      if (slug === 'failed-book') expect(body.error.details?.reason).toContain('SHA-256');
    }
    expect(await settingsRow(alice.userId)).toBeNull();
    expect(await catalogRow('idle-book')).toMatchObject({ status: 'idle', bank_id: null });
    expect(await catalogRow('failed-book')).toMatchObject({ status: 'failed', bank_id: null });
    expect((await bankRow(partial.bankId))?.version).toBeNull();

    const unknown = await request('/api/wordbooks/catalog/no-such-book/select', { method: 'POST', cookie: alice.cookie, body: {} });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as any).error.code).toBe('WORD_BOOK_NOT_FOUND');
    const noCsrf = await request('/api/wordbooks/catalog/idle-book/select', {
      method: 'POST', cookie: alice.cookie, rawBody: '{}',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'nope' },
    });
    expect(noCsrf.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Cron: cleanup, calibration, claim + workflow creation
// ---------------------------------------------------------------------------

describe('runScheduled Cron', () => {
  it('cleans expired rows, calibrates from the R2 manifest and starts workflows only for pending imports/updates', async () => {
    const alice = await seedUser('alice');
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    await testEnv.DB.prepare('INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind('expired-session', alice.userId, iso(now - 100_000), iso(now - 1_000)).run();
    await testEnv.DB.prepare('INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind('valid-session', alice.userId, iso(now - 1_000), iso(now + 100_000)).run();
    const insertCache = (key: string, expiresAt: string) => testEnv.DB.prepare(
      "INSERT INTO dictionary_cache (cache_key, word, source, accent, payload_json, fetched_at, expires_at) VALUES (?, 'word', 'local', NULL, '{}', ?, ?)",
    ).bind(key, iso(now - 1_000), expiresAt).run();
    await insertCache('expired-cache', iso(now - 1_000));
    await insertCache('valid-cache', iso(now + 100_000));

    const freshBank = await seedBank({ slug: 'fresh-book', version: 'v1', words: [{ headword: 'fresh', meaningZh: '新鲜' }] });
    const updateBank = await seedBank({ slug: 'update-book', version: 'v1', words: [{ headword: 'update', meaningZh: '更新' }] });
    const staleBank = await seedBank({ slug: 'stale-book', version: 'v1', words: [{ headword: 'stale', meaningZh: '陈旧' }] });
    const staleUpdateBank = await seedBank({ slug: 'stale-update-book', version: 'v1', words: [{ headword: 'staleupd', meaningZh: '陈旧更新' }] });
    const recentBank = await seedBank({ slug: 'recent-book', version: 'v1', words: [{ headword: 'recent', meaningZh: '最近' }] });
    await seedBank({ slug: 'healed-book', version: 'v1', words: [{ headword: 'healed', meaningZh: '修复' }] });
    const oldStamp = iso(now - 2 * 60 * 60 * 1000);
    const recentStamp = iso(now - 1_000);

    await seedCatalog({ slug: 'fresh-book', version: 'v1', status: 'ready', bankId: freshBank.bankId, sortOrder: 4, wordCount: 1 });
    await seedCatalog({ slug: 'update-book', version: 'v2', status: 'ready', bankId: updateBank.bankId, sortOrder: 2, wordCount: 1 });
    await seedCatalog({ slug: 'idle-book', version: 'v1', status: 'idle', bankId: null, sortOrder: 1, downloadedAt: null });
    await seedCatalog({ slug: 'stale-book', version: 'v1', status: 'downloading', bankId: staleBank.bankId, sortOrder: 5, wordCount: 1, updatedAt: oldStamp, downloadedAt: null });
    await seedCatalog({ slug: 'stale-update-book', version: 'v2', status: 'downloading', bankId: staleUpdateBank.bankId, sortOrder: 3, wordCount: 1, updatedAt: oldStamp, downloadedAt: null });
    await seedCatalog({ slug: 'recent-book', version: 'v1', status: 'downloading', bankId: recentBank.bankId, sortOrder: 6, wordCount: 1, updatedAt: recentStamp, downloadedAt: null });
    const healedBankId = Number((await testEnv.DB.prepare("SELECT id FROM banks WHERE slug = 'healed-book'").first<{ id: number }>())?.id);
    await seedCatalog({ slug: 'healed-book', version: 'v1', status: 'failed', bankId: healedBankId, sortOrder: 7, lastError: '旧失败', downloadedAt: null });

    const books: ManifestBook[] = [];
    for (const [slug, version, sortOrder] of [
      ['fresh-book', 'v1', 4], ['update-book', 'v2', 2], ['idle-book', 'v1', 1], ['stale-book', 'v1', 5],
      ['stale-update-book', 'v2', 3], ['recent-book', 'v1', 6], ['healed-book', 'v1', 7],
    ] as const) {
      books.push((await buildBook({ slug, version, sortOrder, words: [{ headword: `${slug}word`, meaningZh: slug }] })).book);
    }
    await publishManifest(books, '2026-12-18T00:00:00.000Z');

    const created: Array<{ slug: string; reason?: string }> = [];
    await runScheduled(CONTROLLER, fakeScheduledEnv(created), EXECUTION_CTX);

    // Workflow candidates in catalog order: idle import, version update, stale-update retry.
    expect(created).toEqual([
      { slug: 'idle-book', reason: 'import' },
      { slug: 'update-book', reason: 'update' },
      { slug: 'stale-update-book', reason: 'update' },
    ]);

    // Expired maintenance rows are deleted; valid ones are kept.
    expect(await testEnv.DB.prepare("SELECT token_hash FROM auth_sessions WHERE token_hash = 'expired-session'").first()).toBeNull();
    expect(await testEnv.DB.prepare("SELECT token_hash FROM auth_sessions WHERE token_hash = 'valid-session'").first()).not.toBeNull();
    expect(await testEnv.DB.prepare("SELECT cache_key FROM dictionary_cache WHERE cache_key = 'expired-cache'").first()).toBeNull();
    expect(await testEnv.DB.prepare("SELECT cache_key FROM dictionary_cache WHERE cache_key = 'valid-cache'").first()).not.toBeNull();

    // Claimed rows are downloading; nothing else was claimed.
    expect(await catalogRow('idle-book')).toMatchObject({ status: 'downloading', bank_id: null, last_error: null });
    expect(await catalogRow('update-book')).toMatchObject({ status: 'downloading', version: 'v2' });
    expect((await bankRow(updateBank.bankId))?.version).toBe('v1');
    expect(await catalogRow('stale-update-book')).toMatchObject({ status: 'downloading', version: 'v2' });
    expect((await bankRow(staleUpdateBank.bankId))?.version).toBe('v1');
    // Fresh rows stay untouched.
    expect(await catalogRow('fresh-book')).toMatchObject({ status: 'ready', version: 'v1' });
    expect(await catalogRow('recent-book')).toMatchObject({ status: 'downloading' });
    expect((await catalogRow('recent-book'))?.updated_at).toBe(recentStamp);
    // Stale/current row was reset then healed by calibration; failed/current row is healed too.
    expect(await catalogRow('stale-book')).toMatchObject({ status: 'ready' });
    expect(await catalogRow('healed-book')).toMatchObject({ status: 'ready', last_error: null });

    // Light manifest metadata was written; the manifest body is not stored in D1.
    const metaRows = await testEnv.DB.prepare("SELECT key, value FROM app_meta WHERE key LIKE 'wordbook.manifest.%'").all<{ key: string; value: string }>();
    const meta = new Map(metaRows.results.map((row) => [row.key, row.value]));
    expect(meta.get('wordbook.manifest.fetchedAt')).toBeTruthy();
    expect(meta.get('wordbook.manifest.updatedAt')).toBe('2026-12-18T00:00:00.000Z');
    expect(meta.has('wordbook.manifest.body')).toBe(false);
    // Cron never reads zips: only the manifest object exists in R2.
    expect((await testEnv.STORAGE.list()).objects.map((object) => object.key)).toEqual(['wordbooks/manifest.json']);
  });

  it('caps workflow creation per run, leaves remaining candidates for the next run, and continues after create failures', async () => {
    const books: ManifestBook[] = [];
    for (let index = 1; index <= 12; index += 1) {
      const slug = `book-${String(index).padStart(2, '0')}`;
      books.push((await buildBook({ slug, version: 'v1', sortOrder: index, words: [{ headword: `word${index}`, meaningZh: `释义${index}` }] })).book);
      await seedCatalog({ slug, version: 'v1', status: 'idle', bankId: null, sortOrder: index, downloadedAt: null });
    }
    await publishManifest(books);

    const firstRun: Array<{ slug: string; reason?: string }> = [];
    await runScheduled(CONTROLLER, fakeScheduledEnv(firstRun, new Set(['book-03'])), EXECUTION_CTX);
    expect(firstRun.map((entry) => entry.slug)).toEqual([
      'book-01', 'book-02', 'book-04', 'book-05', 'book-06', 'book-07', 'book-08', 'book-09', 'book-10',
    ]);
    expect((await catalogRow('book-03'))).toMatchObject({ status: 'failed', bank_id: null });
    expect((await catalogRow('book-03'))?.last_error).toContain('启动词库导入任务失败');
    expect((await catalogRow('book-11'))?.status).toBe('idle');
    expect((await catalogRow('book-12'))?.status).toBe('idle');
    const claimedFirst = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM wordbook_catalog WHERE status = 'downloading'").first<{ n: number }>();
    expect(Number(claimedFirst?.n)).toBe(9);

    // Second run: the failed create and the leftover idle row are picked up; already downloading rows are not.
    const secondRun: Array<{ slug: string; reason?: string }> = [];
    await runScheduled(CONTROLLER, fakeScheduledEnv(secondRun), EXECUTION_CTX);
    expect(secondRun.map((entry) => entry.slug)).toEqual(['book-03', 'book-11', 'book-12']);
    expect((await catalogRow('book-03'))?.status).toBe('downloading');
    expect((await catalogRow('book-11'))?.status).toBe('downloading');
    expect((await catalogRow('book-12'))?.status).toBe('downloading');
  });

  it('is a safe no-op for claiming when WORDBOOK_IMPORT is not bound, but still cleans and calibrates', async () => {
    const alice = await seedUser('alice');
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    await testEnv.DB.prepare('INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind('expired-session', alice.userId, iso(now - 100_000), iso(now - 1_000)).run();
    await seedCatalog({ slug: 'idle-book', version: 'v1', status: 'idle', bankId: null, downloadedAt: null });
    const { book } = await buildBook({ slug: 'idle-book', version: 'v1', words: [{ headword: 'idle', meaningZh: '闲置' }] });
    await publishManifest([book]);
    const env = { DB: testEnv.DB, STORAGE: testEnv.STORAGE } as unknown as Env;
    await runScheduled(CONTROLLER, env, EXECUTION_CTX);
    expect(await catalogRow('idle-book')).toMatchObject({ status: 'idle', bank_id: null, version: 'v1' });
    expect((await catalogRow('idle-book'))?.manifest_fetched_at).toBeTruthy();
    expect(await testEnv.DB.prepare("SELECT token_hash FROM auth_sessions WHERE token_hash = 'expired-session'").first()).toBeNull();
    expect(await testEnv.DB.prepare("SELECT value FROM app_meta WHERE key = 'wordbook.manifest.fetchedAt'").first()).not.toBeNull();
  });

  it('skips calibration and workflow startup when the R2 manifest is unavailable, but still cleans up', async () => {
    const alice = await seedUser('alice');
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    await testEnv.DB.prepare('INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind('expired-session', alice.userId, iso(now - 100_000), iso(now - 1_000)).run();
    await seedCatalog({ slug: 'stale-book', version: 'v1', status: 'downloading', bankId: null, sortOrder: 1, updatedAt: iso(now - 2 * 60 * 60 * 1000), downloadedAt: null });
    await seedCatalog({ slug: 'idle-book', version: 'v1', status: 'idle', bankId: null, sortOrder: 2, downloadedAt: null });
    const created: Array<{ slug: string; reason?: string }> = [];
    await runScheduled(CONTROLLER, fakeScheduledEnv(created), EXECUTION_CTX);
    expect(created).toEqual([]);
    expect(await catalogRow('idle-book')).toMatchObject({ status: 'idle', bank_id: null });
    expect((await catalogRow('idle-book'))?.manifest_fetched_at).toBe(OLD);
    expect(await catalogRow('stale-book')).toMatchObject({ status: 'failed' });
    expect((await catalogRow('stale-book'))?.last_error).toBe('下载中断，请重试');
    expect(await testEnv.DB.prepare("SELECT value FROM app_meta WHERE key = 'wordbook.manifest.fetchedAt'").first()).toBeNull();
    expect(await testEnv.DB.prepare("SELECT token_hash FROM auth_sessions WHERE token_hash = 'expired-session'").first()).toBeNull();
  });
});
