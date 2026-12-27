import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { initDb, type DB } from '../../src/db/client.ts';
import {
  ManifestValidationError,
  computeFileSha256,
  extractAudioParam,
  importWordbooks,
  mapWordEntry,
  parseManifest,
  readManifest,
  readWordbookZip,
  type ImportResult,
  type ManifestBook,
  type WordbookManifestV2,
} from '../../src/importer/wordbooks.ts';
import { seedDatabase } from '../../src/db/seed.ts';
import { config } from '../../src/config.ts';

interface WordRow {
  rank: number;
  headword: string;
  normalized: string;
  phonetic_us: string | null;
  phonetic_uk: string | null;
  meaning_zh: string;
  pos: string | null;
  definitions_json: string;
  examples_json: string;
  synonyms_json: string;
  phrases_json: string;
  memory_note: string | null;
  audio_us_param: string | null;
  audio_uk_param: string | null;
}

interface CatalogRow {
  slug: string;
  title: string;
  description: string;
  source_book_id: string | null;
  sort_order: number;
  version: string;
  zip_url: string;
  sha256: string;
  file_size: number;
  word_count: number;
  status: string;
  bank_id: number | null;
  last_error: string | null;
  downloaded_at: string | null;
  manifest_fetched_at: string | null;
  updated_at: string;
}

interface BankMetaRow {
  id: number;
  slug: string;
  title: string;
  description: string;
  source_book_id: string | null;
  sort_order: number;
  kind: string;
  owner_user_id: number | null;
  version: string | null;
}

let db: DB;
let first: ImportResult;
let second: ImportResult;
let bankIdsAfterFirst: Record<string, number>;

const EXPECTED_BOOKS = [
  {
    slug: 'gaokao-image',
    title: '高考必备词汇（图片记忆）',
    description: '高考必备词汇（图片记忆），来自有道背单词词书数据。',
    sourceBookId: 'GaoZhongluan_2',
    sortOrder: 1,
    zipUrl: 'data/source-books/1521164673602_GaoZhongluan_2.zip',
    sha256: '4d5b3056eb414dfc47c1bde42adcbeca166338cd0eb141ceaf54071da188e24e',
    fileSize: 2120036,
    wordCount: 3665,
  },
  {
    slug: 'highschool-ordered',
    title: '高中英语词汇（正序版）',
    description: '高中英语词汇（正序版），来自有道背单词词书数据。',
    sourceBookId: 'GaoZhong_2',
    sortOrder: 2,
    zipUrl: 'data/source-books/1521164675301_GaoZhong_2.zip',
    sha256: 'c0dd892757d32ec0ec78d2e094a7bf34ad3f043f7154ab8247cc865c64bd0d96',
    fileSize: 1999328,
    wordCount: 3665,
  },
  {
    slug: 'xdf-highschool',
    title: '新东方高中词汇',
    description: '新东方高中词汇，来自有道背单词词书数据。',
    sourceBookId: 'GaoZhong_3',
    sortOrder: 3,
    zipUrl: 'data/source-books/1521164679263_GaoZhong_3.zip',
    sha256: '8f870058ff3e43b112aee76733f6defccb7e9cd7dc48fd426cacef6a26d483d6',
    fileSize: 1346745,
    wordCount: 2340,
  },
];

function getWordFrom(targetDb: DB, bankSlug: string, normalized: string): WordRow {
  const row = targetDb
    .prepare(
      `SELECT w.rank, w.headword, w.normalized, w.phonetic_us, w.phonetic_uk, w.meaning_zh, w.pos,
              w.definitions_json, w.examples_json, w.synonyms_json, w.phrases_json, w.memory_note,
              w.audio_us_param, w.audio_uk_param
       FROM words w JOIN banks b ON b.id = w.bank_id
       WHERE b.slug = ? AND w.normalized = ?`,
    )
    .get(bankSlug, normalized) as WordRow | undefined;
  if (!row) throw new Error(`word not found: ${bankSlug}/${normalized}`);
  return row;
}

function getWord(bankSlug: string, normalized: string): WordRow {
  return getWordFrom(db, bankSlug, normalized);
}

function bankCounts(targetDb: DB = db): Array<{ slug: string; title: string; count: number }> {
  return targetDb
    .prepare(
      `SELECT b.slug AS slug, b.title AS title, COUNT(w.id) AS count
       FROM banks b LEFT JOIN words w ON w.bank_id = b.id
       GROUP BY b.id ORDER BY b.sort_order ASC, b.id ASC`,
    )
    .all() as Array<{ slug: string; title: string; count: number }>;
}

function bankMeta(targetDb: DB = db): BankMetaRow[] {
  return targetDb
    .prepare(
      `SELECT id, slug, title, description, source_book_id, sort_order, kind, owner_user_id, version
       FROM banks ORDER BY sort_order ASC, id ASC`,
    )
    .all() as BankMetaRow[];
}

function catalogRows(targetDb: DB = db): CatalogRow[] {
  return targetDb
    .prepare(
      `SELECT slug, title, description, source_book_id, sort_order, version, zip_url, sha256,
              file_size, word_count, status, bank_id, last_error, downloaded_at,
              manifest_fetched_at, updated_at
       FROM wordbook_catalog ORDER BY sort_order ASC, slug ASC`,
    )
    .all() as CatalogRow[];
}

function validBook(overrides: Partial<ManifestBook> = {}): Record<string, unknown> {
  return {
    slug: 'demo-book',
    title: '示例词库',
    description: '示例描述',
    sourceBookId: 'Demo_1',
    sortOrder: 1,
    version: '2026-12-17',
    zipUrl: 'data/source-books/demo.zip',
    sha256: 'a'.repeat(64),
    fileSize: 123,
    wordCount: 45,
    ...overrides,
  };
}

function validManifest(books: unknown[] = [validBook()]): Record<string, unknown> {
  return { schemaVersion: 2, updatedAt: '2026-12-17T00:00:00.000Z', books };
}

beforeAll(() => {
  db = initDb(':memory:');
  first = importWordbooks(db);
  bankIdsAfterFirst = Object.fromEntries(bankMeta().map((b) => [b.slug, b.id]));
  second = importWordbooks(db);
}, 120_000);

afterAll(() => {
  db.close();
});

describe('manifest v2', () => {
  it('readManifest returns the v2 object with matching hashes, sizes and counts', () => {
    const manifest = readManifest();
    expect(manifest.schemaVersion).toBe(2);
    expect(Number.isNaN(Date.parse(manifest.updatedAt))).toBe(false);
    // The official catalog lists every book from the source repo, while only
    // the preloaded set is seeded locally. All listed zips must be present and
    // match their declared size/hash so the server can download them on demand.
    expect(manifest.books).toHaveLength(85);
    const preloaded = manifest.books.filter((book) => book.preload === true);
    expect(preloaded).toHaveLength(3);
    expect(manifest.books.slice(0, 3).map((book) => book.slug)).toEqual(EXPECTED_BOOKS.map((b) => b.slug));
    EXPECTED_BOOKS.forEach((expected, index) => {
      expect(manifest.books[index]).toEqual({ ...expected, version: '2026-12-17', preload: true });
    });
    manifest.books.slice(3, 81).forEach((book) => {
      expect(book.preload).toBe(false);
      expect(book.version).toBe('2026-12-17');
      expect(book.wordCount).toBeGreaterThan(0);
    });
    const added = manifest.books.slice(81);
    expect(added.map((book) => book.slug)).toEqual([
      'lxznjy-13-chuzhong-kaogang',
      'lxznjy-15-gaozhong-jichu',
      'lxznjy-16-gaozhong-kaogang',
      'lxznjy-17-gaozhong-chaoqian',
    ]);
    added.forEach((book) => {
      expect(book.preload).toBe(false);
      expect(book.version).toBe('2026-12-27');
      expect(book.wordCount).toBeGreaterThan(0);
    });
    manifest.books.forEach((book) => {
      expect(book.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(book.zipUrl).toBe(`data/source-books/${path.basename(book.zipUrl)}`);
      const zipPath = path.join(config.sourceBooksDir, path.basename(book.zipUrl));
      expect(fs.existsSync(zipPath)).toBe(true);
      expect(book.fileSize).toBe(fs.statSync(zipPath).size);
      expect(book.sha256).toBe(computeFileSha256(zipPath));
    });
  });

  it('manifest.json on disk has schemaVersion 2, updatedAt ISO and all required fields', () => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(config.sourceBooksDir, 'manifest.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(raw.schemaVersion).toBe(2);
    expect(typeof raw.updatedAt).toBe('string');
    expect(Number.isNaN(Date.parse(String(raw.updatedAt)))).toBe(false);
    expect(Array.isArray(raw.books)).toBe(true);
    for (const book of raw.books as Array<Record<string, unknown>>) {
      for (const field of [
        'slug',
        'title',
        'description',
        'sourceBookId',
        'sortOrder',
        'version',
        'zipUrl',
        'sha256',
        'fileSize',
        'wordCount',
      ]) {
        expect(book).toHaveProperty(field);
      }
      expect(['2026-12-17', '2026-12-27']).toContain(book.version);
      expect(String(book.zipUrl).startsWith('data/source-books/')).toBe(true);
    }
  });

  it('parseManifest accepts a JSON string or parsed object and keeps manifest order', () => {
    const input = validManifest([
      validBook({ slug: 'second', sortOrder: 9 }),
      validBook({ slug: 'first', sortOrder: 2 }),
    ]);
    const fromObject = parseManifest(input);
    const fromString = parseManifest(JSON.stringify(input));
    expect(fromObject).toEqual(fromString);
    expect(fromObject.books.map((b) => b.slug)).toEqual(['second', 'first']);
    expect(fromObject.books[0]).toEqual({
      slug: 'second',
      title: '示例词库',
      description: '示例描述',
      sourceBookId: 'Demo_1',
      sortOrder: 9,
      version: '2026-12-17',
      zipUrl: 'data/source-books/demo.zip',
      sha256: 'a'.repeat(64),
      fileSize: 123,
      wordCount: 45,
    });

    // optional-ish fields normalize: sha256 lowercase, description/sourceBookId/sortOrder defaults
    const normalized = parseManifest({
      schemaVersion: 2,
      updatedAt: '2026-12-17T00:00:00.000Z',
      books: [
        {
          slug: 'minimal',
          title: '最小词库',
          version: 'v1',
          zipUrl: 'https://example.test/a.zip',
          sha256: 'ABCDEF'.padEnd(64, '0'),
          fileSize: 0,
          wordCount: 0,
        },
      ],
    });
    expect(normalized.books[0]).toMatchObject({
      slug: 'minimal',
      description: '',
      sourceBookId: null,
      sortOrder: 1,
      version: 'v1',
      sha256: 'abcdef'.padEnd(64, '0'),
    });
  });

  it('parseManifest rejects malformed manifests with ManifestValidationError', () => {
    const bad: Array<[string, unknown]> = [
      ['bad json', '{not json'],
      ['array root', []],
      ['v1 manifest', [{ slug: 'legacy' }]],
      ['schemaVersion 1', { schemaVersion: 1, updatedAt: '2026-12-17T00:00:00.000Z', books: [validBook()] }],
      ['missing updatedAt', { schemaVersion: 2, books: [validBook()] }],
      ['invalid updatedAt', { ...validManifest(), updatedAt: 'not-a-date' }],
      ['empty books', validManifest([])],
      ['books not array', { schemaVersion: 2, updatedAt: '2026-12-17T00:00:00.000Z', books: {} }],
      ['non-object book', validManifest(['book'])],
      ['missing slug', validManifest([validBook({ slug: '' })])],
      ['missing title', validManifest([validBook({ title: '   ' })])],
      ['missing version', validManifest([validBook({ version: '' })])],
      ['missing zipUrl', validManifest([validBook({ zipUrl: '' })])],
      ['bad sha256', validManifest([validBook({ sha256: 'xyz' })])],
      ['short sha256', validManifest([validBook({ sha256: 'a'.repeat(63) })])],
      ['negative fileSize', validManifest([validBook({ fileSize: -1 })])],
      ['fractional fileSize', validManifest([validBook({ fileSize: 1.5 })])],
      ['negative wordCount', validManifest([validBook({ wordCount: -1 })])],
      ['bad description type', validManifest([validBook({ description: 123 as unknown as string })])],
      ['bad sourceBookId type', validManifest([validBook({ sourceBookId: '' })])],
      ['bad sortOrder type', validManifest([validBook({ sortOrder: '1' as unknown as number })])],
      ['duplicate slug', validManifest([validBook(), validBook()])],
    ];
    for (const [label, input] of bad) {
      expect(() => parseManifest(input), label).toThrow(ManifestValidationError);
      expect(() => parseManifest(input), label).toThrow(/manifest|schemaVersion|books|slug|title|version|zipUrl|sha256|fileSize|wordCount|description|sourceBookId|sortOrder/);
    }
    expect(() => readManifest('/tmp/definitely-no-such-manifest.json')).toThrow(/manifest not found/i);
  });
});

describe('readWordbookZip', () => {
  it('reads the zip JSONL records with MappedWord shape and keeps duplicates for the importer', () => {
    const zipPath = path.join(
      config.sourceBooksDir,
      path.basename(readManifest().books[0]!.zipUrl),
    );
    const result = readWordbookZip(zipPath);
    expect(result.skipped).toBe(0);
    expect(result.words).toHaveLength(3668);
    const mayCount = result.words.filter((w) => w.normalized === 'may').length;
    expect(mayCount).toBe(2);
    const although = result.words.find((w) => w.normalized === 'although');
    expect(although).toMatchObject({
      rank: 2,
      headword: 'although',
      normalized: 'although',
      phoneticUs: "ɔl'ðo",
      meaningZh: '尽管；虽然；但是；然而',
      audioUsParam: 'although',
      audioUkParam: 'although',
    });
    expect(although?.definitions[0]).toMatchObject({ pos: 'conj', zh: '尽管；虽然；但是；然而' });
  });

  it('throws a helpful error for a missing zip without the old "not bundled" wording', () => {
    let message = '';
    try {
      readWordbookZip('/tmp/definitely-missing-wordbook.zip');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/Wordbook zip not found/i);
    expect(message).toMatch(/manifest/);
    expect(message).toMatch(/data\/source-books/);
    expect(message).not.toContain('不随附');
  });
});

describe('importWordbooks', () => {
  it('imports the three manifest wordbooks with expected counts', () => {
    expect(first.banks).toBe(3);
    expect(first.words).toBe(9670);
    expect(first.perBank).toEqual([
      { slug: 'gaokao-image', inserted: 3665, skipped: 3 },
      { slug: 'highschool-ordered', inserted: 3665, skipped: 3 },
      { slug: 'xdf-highschool', inserted: 2340, skipped: 0 },
    ]);
    expect(bankCounts()).toEqual([
      { slug: 'gaokao-image', title: '高考必备词汇（图片记忆）', count: 3665 },
      { slug: 'highschool-ordered', title: '高中英语词汇（正序版）', count: 3665 },
      { slug: 'xdf-highschool', title: '新东方高中词汇', count: 2340 },
    ]);
  });

  it('creates official banks from manifest v2 with kind, version, owner and sort order', () => {
    const banks = bankMeta();
    expect(banks).toHaveLength(3);
    banks.forEach((bank, index) => {
      const expected = EXPECTED_BOOKS[index]!;
      expect(bank).toMatchObject({
        slug: expected.slug,
        title: expected.title,
        description: expected.description,
        source_book_id: expected.sourceBookId,
        sort_order: expected.sortOrder,
        kind: 'official',
        owner_user_id: null,
        version: '2026-12-17',
      });
    });
  });

  it('registers the three official wordbooks in wordbook_catalog as ready', () => {
    const catalog = catalogRows();
    expect(catalog).toHaveLength(3);
    const banks = bankMeta();
    catalog.forEach((row, index) => {
      const expected = EXPECTED_BOOKS[index]!;
      const bank = banks.find((b) => b.slug === expected.slug)!;
      expect(row).toMatchObject({
        slug: expected.slug,
        title: expected.title,
        description: expected.description,
        source_book_id: expected.sourceBookId,
        sort_order: expected.sortOrder,
        version: '2026-12-17',
        zip_url: expected.zipUrl,
        sha256: expected.sha256,
        file_size: expected.fileSize,
        word_count: expected.wordCount,
        status: 'ready',
        bank_id: bank.id,
        last_error: null,
      });
      expect(row.downloaded_at).toBeTruthy();
      expect(Number.isNaN(Date.parse(row.downloaded_at!))).toBe(false);
      expect(row.manifest_fetched_at).toBeTruthy();
      expect(Number.isNaN(Date.parse(row.manifest_fetched_at!))).toBe(false);
      expect(row.updated_at).toBeTruthy();
    });
  });

  it('is idempotent: a second import inserts nothing, keeps bank ids/catalog ready and preserves downloaded_at', () => {
    expect(second.banks).toBe(3);
    expect(second.words).toBe(0);
    expect(second.perBank).toEqual([
      { slug: 'gaokao-image', inserted: 0, skipped: 3668 },
      { slug: 'highschool-ordered', inserted: 0, skipped: 3668 },
      { slug: 'xdf-highschool', inserted: 0, skipped: 2340 },
    ]);
    expect(bankCounts().map((b) => b.count)).toEqual([3665, 3665, 2340]);
    expect((db.prepare('SELECT COUNT(*) AS c FROM words').get() as { c: number }).c).toBe(9670);
    expect(Object.fromEntries(bankMeta().map((b) => [b.slug, b.id]))).toEqual(bankIdsAfterFirst);
    expect(catalogRows()).toHaveLength(3);
    expect(catalogRows().every((row) => row.status === 'ready' && row.last_error === null)).toBe(true);

    // A third import must preserve the existing ready/downloaded timestamps when nothing changed.
    const before = catalogRows();
    const oldDownloadedAt = '2020-01-01T00:00:00.000Z';
    db.prepare('UPDATE wordbook_catalog SET downloaded_at = ?').run(oldDownloadedAt);
    const third = importWordbooks(db);
    expect(third.words).toBe(0);
    const after = catalogRows();
    expect(after.map((r) => r.bank_id)).toEqual(before.map((r) => r.bank_id));
    for (const row of after) {
      expect(row.status).toBe('ready');
      expect(row.downloaded_at).toBe(oldDownloadedAt);
      expect(row.manifest_fetched_at).not.toBe(oldDownloadedAt);
      expect(row.last_error).toBeNull();
    }
  }, 60_000);
});

describe('importWordbooks existing official bank migration', () => {
  it('updates an existing official bank in place and keeps its id, word rows and user progress', () => {
    const legacy = initDb(':memory:');
    try {
      const now = '2026-01-01T00:00:00.000Z';
      const user = legacy
        .prepare(
          "INSERT INTO users (username, password_hash, timezone, created_at) VALUES ('alice', 'hash', 'Asia/Shanghai', ?)",
        )
        .run(now);
      const userId = Number(user.lastInsertRowid);
      const bank = legacy
        .prepare(
          "INSERT INTO banks (slug, title, description, source_book_id, sort_order, created_at) VALUES ('gaokao-image', '旧词库名', '旧描述', 'OldId', 9, ?)",
        )
        .run(now);
      const bankId = Number(bank.lastInsertRowid);
      const word = legacy
        .prepare(
          "INSERT INTO words (bank_id, rank, headword, normalized, meaning_zh, definitions_json, examples_json, created_at) VALUES (?, 1, 'Beddings', 'beddings', '旧释义', '[]', '[]', ?)",
        )
        .run(bankId, now);
      const wordId = Number(word.lastInsertRowid);
      legacy
        .prepare(
          "INSERT INTO user_words (user_id, word_id, bank_id, status, learned_on, created_at, updated_at) VALUES (?, ?, ?, 'learned', '2026-12-01', ?, ?)",
        )
        .run(userId, wordId, bankId, now, now);
      // sanity: old bank has no version and catalog is empty
      expect(bankMeta(legacy)[0]).toMatchObject({ id: bankId, kind: 'official', version: null });
      expect(catalogRows(legacy)).toHaveLength(0);

      const result = importWordbooks(legacy);
      expect(result.banks).toBe(3);
      expect(result.perBank[0]).toEqual({ slug: 'gaokao-image', inserted: 3664, skipped: 4 });
      expect(result.words).toBe(3664 + 3665 + 2340);

      const migrated = bankMeta(legacy).find((b) => b.slug === 'gaokao-image')!;
      expect(migrated.id).toBe(bankId);
      expect(migrated).toMatchObject({
        title: '高考必备词汇（图片记忆）',
        description: '高考必备词汇（图片记忆），来自有道背单词词书数据。',
        source_book_id: 'GaoZhongluan_2',
        sort_order: 1,
        kind: 'official',
        owner_user_id: null,
        version: '2026-12-17',
      });

      // Existing word row and user progress are untouched; missing words were appended.
      const existingWord = legacy
        .prepare('SELECT id, headword, meaning_zh FROM words WHERE bank_id = ? AND normalized = ?')
        .get(bankId, 'beddings') as { id: number; headword: string; meaning_zh: string };
      expect(existingWord).toEqual({ id: wordId, headword: 'Beddings', meaning_zh: '旧释义' });
      const progress = legacy
        .prepare('SELECT user_id, word_id, bank_id, status, learned_on FROM user_words')
        .all() as Array<Record<string, unknown>>;
      expect(progress).toEqual([
        { user_id: userId, word_id: wordId, bank_id: bankId, status: 'learned', learned_on: '2026-12-01' },
      ]);
      expect((legacy.prepare('SELECT COUNT(*) AS c FROM words WHERE bank_id = ?').get(bankId) as { c: number }).c).toBe(3665);

      const catalog = catalogRows(legacy);
      expect(catalog).toHaveLength(3);
      expect(catalog.find((row) => row.slug === 'gaokao-image')).toMatchObject({
        status: 'ready',
        bank_id: bankId,
        version: '2026-12-17',
        word_count: 3665,
        sha256: EXPECTED_BOOKS[0]!.sha256,
        file_size: EXPECTED_BOOKS[0]!.fileSize,
        last_error: null,
      });
    } finally {
      legacy.close();
    }
  }, 90_000);

  it('refuses to take over a custom bank that already uses an official slug', () => {
    const custom = initDb(':memory:');
    try {
      const now = '2026-01-01T00:00:00.000Z';
      const bank = custom
        .prepare(
          "INSERT INTO banks (slug, title, description, sort_order, kind, created_at) VALUES ('gaokao-image', '自定义', '', 1, 'custom', ?)",
        )
        .run(now);
      const bankId = Number(bank.lastInsertRowid);
      expect(() => importWordbooks(custom)).toThrow(/custom bank already uses this slug/);
      expect(bankMeta(custom)).toHaveLength(1);
      expect(bankMeta(custom)[0]).toMatchObject({ id: bankId, kind: 'custom', title: '自定义' });
      expect(catalogRows(custom)).toHaveLength(0);
      expect((custom.prepare('SELECT COUNT(*) AS c FROM words').get() as { c: number }).c).toBe(0);
    } finally {
      custom.close();
    }
  });
});

describe('word mapping', () => {
  it('keeps the first occurrence of duplicate normalized headwords', () => {
    const dups = db
      .prepare(
        `SELECT bank_id, normalized, COUNT(*) AS c FROM words
         GROUP BY bank_id, normalized HAVING c > 1`,
      )
      .all();
    expect(dups).toEqual([]);
    expect(getWord('gaokao-image', 'may').rank).toBe(393);
    expect(getWord('gaokao-image', 'march').headword).toBe('march');
    expect(getWord('gaokao-image', 'miss').headword).toBe('miss');
    // 3668 lines - 3 duplicates = 3665 unique words
    expect(bankCounts()[0]!.count).toBe(3665);
  });

  it('maps translations, phonetics, examples and audio params for although', () => {
    const row = getWord('gaokao-image', 'although');
    expect(row).toMatchObject({
      rank: 2,
      headword: 'although',
      normalized: 'although',
      phonetic_us: "ɔl'ðo",
      phonetic_uk: "ɔːl'ðəʊ; ɒl-",
      meaning_zh: '尽管；虽然；但是；然而',
      pos: 'conj',
      audio_us_param: 'although',
      audio_uk_param: 'although',
    });
    const defs = JSON.parse(row.definitions_json) as Array<{
      pos?: string;
      zh: string;
      en?: string;
    }>;
    expect(defs).toHaveLength(1);
    expect(defs[0]!.pos).toBe('conj');
    expect(defs[0]!.zh).toBe('尽管；虽然；但是；然而');
    expect(defs[0]!.en).toContain('used to introduce a statement');

    const examples = JSON.parse(row.examples_json) as Array<{ en: string; zh: string }>;
    expect(examples).toHaveLength(3);
    expect(examples[0]).toEqual({
      en: 'Although in poor health, she continued to carry out her duties.',
      zh: '尽管身体不好，她仍继续执行任务。',
    });
    const synonyms = JSON.parse(row.synonyms_json) as Array<{
      kind: string;
      pos?: string;
      zh?: string;
      words: string[];
    }>;
    expect(synonyms[0]).toMatchObject({
      kind: 'synonym',
      pos: 'conj',
      zh: '虽然，尽管',
      words: ['while', 'though', 'as', 'albeit'],
    });
  });

  it('strips &type from speech params and keeps phrases/synonyms/related words/memory note', () => {
    const beddings = getWord('gaokao-image', 'beddings');
    expect(beddings.audio_us_param).toBe('bedding');
    expect(beddings.audio_uk_param).toBe('bedding');
    expect(JSON.parse(beddings.phrases_json)).toEqual([
      { en: 'bedding plane', zh: '层面；层理面' },
      { en: 'graded bedding', zh: '粒级层；序粒层；粒级层理' },
    ]);
    expect(beddings.pos).toBe('n/adj/vt/vi');

    const abandon = getWord('highschool-ordered', 'abandon');
    expect(abandon.memory_note).toContain('band(乐队)');
    const syn = JSON.parse(abandon.synonyms_json) as Array<{
      kind: string;
      pos?: string;
      words: string[];
    }>;
    expect(syn.some((s) => s.kind === 'synonym' && s.words.includes('desert'))).toBe(true);
    expect(
      syn.some((s) => s.kind === 'related' && s.words.some((w) => w.startsWith('abandoned '))),
    ).toBe(true);
    const phrases = JSON.parse(abandon.phrases_json) as Array<{ en: string; zh: string }>;
    expect(phrases).toContainEqual({ en: 'with abandon', zh: '恣意地，放纵地' });
  });

  it('produces valid JSON columns, <=8 examples, and clean audio params for every word', () => {
    const rows = db
      .prepare(
        `SELECT headword, normalized, meaning_zh, definitions_json, examples_json,
                synonyms_json, phrases_json, audio_us_param, audio_uk_param
         FROM words`,
      )
      .raw()
      .all() as Array<[string, string, string, string, string, string, string, string | null, string | null]>;
    expect(rows).toHaveLength(9670);
    let maxExamples = 0;
    const violations: string[] = [];
    for (const [headword, normalized, meaning, defsJson, examplesJson, synJson, phrasesJson, usParam, ukParam] of rows) {
      if (normalized !== headword.trim().toLowerCase()) violations.push(`normalized: ${headword}`);
      if (!meaning) violations.push(`empty meaning: ${headword}`);
      try {
        const defs = JSON.parse(defsJson) as Array<{ zh: string }>;
        if (!Array.isArray(defs) || defs.length === 0 || !defs.every((d) => typeof d.zh === 'string' && d.zh.length > 0)) {
          violations.push(`definitions: ${headword}`);
        }
        const examples = JSON.parse(examplesJson) as Array<{ en: string; zh: string }>;
        if (!Array.isArray(examples)) violations.push(`examples: ${headword}`);
        else maxExamples = Math.max(maxExamples, examples.length);
        if (!Array.isArray(JSON.parse(synJson))) violations.push(`synonyms: ${headword}`);
        if (!Array.isArray(JSON.parse(phrasesJson))) violations.push(`phrases: ${headword}`);
      } catch {
        violations.push(`invalid json: ${headword}`);
      }
      for (const param of [usParam, ukParam]) {
        if (param !== null && (param.length === 0 || param.includes('&'))) {
          violations.push(`audio param: ${headword}`);
        }
      }
    }
    expect(violations.slice(0, 20)).toEqual([]);
    expect(maxExamples).toBeLessThanOrEqual(8);
    expect(maxExamples).toBe(8);
  }, 60_000);

  it('extracts the audio parameter without &type', () => {
    expect(extractAudioParam('bedding&type=2')).toBe('bedding');
    expect(extractAudioParam('although&type=1')).toBe('although');
    expect(extractAudioParam('  ')).toBeNull();
    expect(extractAudioParam(null)).toBeNull();
  });

  it('maps a minimal entry and rejects unusable entries', () => {
    const mapped = mapWordEntry(
      {
        wordRank: 7,
        headWord: ' Test ',
        content: {
          word: {
            wordHead: 'Test',
            content: {
              usphone: ' test ',
              ukphone: ' test ',
              trans: [{ tranCn: '测试', pos: 'n' }],
              sentence: { sentences: [{ sContent: 'A test.', sCn: '一个测试。' }] },
              usspeech: 'test&type=2',
              ukspeech: 'test&type=1',
            },
          },
        },
      },
      99,
    );
    expect(mapped).toMatchObject({
      rank: 7,
      headword: 'Test',
      normalized: 'test',
      phoneticUs: 'test',
      phoneticUk: 'test',
      meaningZh: '测试',
      pos: 'n',
      examples: [{ en: 'A test.', zh: '一个测试。' }],
      audioUsParam: 'test',
      audioUkParam: 'test',
      memoryNote: null,
    });
    expect(mapWordEntry({}, 1)).toBeNull();
    expect(mapWordEntry({ headWord: 'x', content: {} }, 1)).toBeNull();
    expect(mapWordEntry({ headWord: '   ', content: { word: { content: { trans: [] } } } }, 1)).toBeNull();
  });
});

describe('seedDatabase', () => {
  it('initialises a fresh database file, imports books, registers catalog and prints per-bank counts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-seed-test-'));
    const dbPath = path.join(dir, 'seed.db');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let seeded: DB | null = null;
    try {
      const summary = seedDatabase(dbPath);
      expect(summary.dbPath).toBe(dbPath);
      expect(summary.result.banks).toBe(3);
      expect(summary.result.words).toBe(9670);
      expect(summary.totalWords).toBe(9670);
      expect(summary.banks.map((b) => b.wordCount)).toEqual([3665, 3665, 2340]);
      const logged = logSpy.mock.calls.map((args) => args.join(' ')).join('\n');
      expect(logged).toContain('高考必备词汇（图片记忆）');
      expect(logged).toContain('3665');
      expect(logged).toContain('新东方高中词汇');
      expect(logged).toContain('2340');
      expect(fs.existsSync(dbPath)).toBe(true);

      seeded = initDb(dbPath);
      expect(bankCounts(seeded)).toHaveLength(3);
      const catalog = catalogRows(seeded);
      expect(catalog).toHaveLength(3);
      expect(catalog.map((row) => [row.slug, row.status, row.word_count])).toEqual([
        ['gaokao-image', 'ready', 3665],
        ['highschool-ordered', 'ready', 3665],
        ['xdf-highschool', 'ready', 2340],
      ]);
      for (const row of catalog) {
        expect(row.bank_id).toBeTruthy();
        expect(row.version).toBe('2026-12-17');
      }
    } finally {
      seeded?.close();
      logSpy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
