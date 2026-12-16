import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { initDb, type DB } from '../../src/db/client.ts';
import {
  extractAudioParam,
  importWordbooks,
  mapWordEntry,
  readWordbookZip,
  type ImportResult,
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

let db: DB;
let first: ImportResult;
let second: ImportResult;

function getWord(bankSlug: string, normalized: string): WordRow {
  const row = db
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

function bankCounts(): Array<{ slug: string; title: string; count: number }> {
  return db
    .prepare(
      `SELECT b.slug AS slug, b.title AS title, COUNT(w.id) AS count
       FROM banks b LEFT JOIN words w ON w.bank_id = b.id
       GROUP BY b.id ORDER BY b.sort_order ASC, b.id ASC`,
    )
    .all() as Array<{ slug: string; title: string; count: number }>;
}

beforeAll(() => {
  db = initDb(':memory:');
  first = importWordbooks(db);
  second = importWordbooks(db);
}, 90_000);

afterAll(() => {
  db.close();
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

  it('creates banks from manifest with slug, source book id, description and sort order', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(config.sourceBooksDir, 'manifest.json'), 'utf8'),
    ) as Array<{
      slug: string;
      title: string;
      sourceBookId: string;
      description: string;
      sortOrder: number;
    }>;
    const banks = db
      .prepare(
        'SELECT slug, title, description, source_book_id, sort_order FROM banks ORDER BY sort_order ASC',
      )
      .all() as Array<{
      slug: string;
      title: string;
      description: string;
      source_book_id: string | null;
      sort_order: number;
    }>;
    expect(banks).toHaveLength(manifest.length);
    manifest.forEach((book, index) => {
      expect(banks[index]).toMatchObject({
        slug: book.slug,
        title: book.title,
        description: book.description,
        source_book_id: book.sourceBookId,
        sort_order: book.sortOrder,
      });
    });
  });

  it('is idempotent: a second import inserts nothing and leaves rows untouched', () => {
    expect(second.banks).toBe(3);
    expect(second.words).toBe(0);
    expect(second.perBank).toEqual([
      { slug: 'gaokao-image', inserted: 0, skipped: 3668 },
      { slug: 'highschool-ordered', inserted: 0, skipped: 3668 },
      { slug: 'xdf-highschool', inserted: 0, skipped: 2340 },
    ]);
    expect(bankCounts().map((b) => b.count)).toEqual([3665, 3665, 2340]);
    expect((db.prepare('SELECT COUNT(*) AS c FROM words').get() as { c: number }).c).toBe(9670);
  });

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
    expect(bankCounts()[0].count).toBe(3665);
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
    expect(defs[0].pos).toBe('conj');
    expect(defs[0].zh).toBe('尽管；虽然；但是；然而');
    expect(defs[0].en).toContain('used to introduce a statement');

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
      syn.some(
        (s) => s.kind === 'related' && s.words.some((w) => w.startsWith('abandoned ')),
      ),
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
});

describe('mapping helpers', () => {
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

  it('throws a clear error for a missing zip', () => {
    expect(() => readWordbookZip('/tmp/definitely-missing-wordbook.zip')).toThrow(/not found/i);
  });
});

describe('seedDatabase', () => {
  it('initialises a fresh database file, imports books and prints per-bank counts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-seed-test-'));
    const dbPath = path.join(dir, 'seed.db');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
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
    } finally {
      logSpy.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
