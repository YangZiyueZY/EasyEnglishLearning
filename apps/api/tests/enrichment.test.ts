import { afterEach, describe, expect, it } from 'vitest';
import { applySchema, openDb, type DB } from '../src/db/client.ts';
import {
  ENRICHMENT_CONCURRENCY,
  EnrichmentQueue,
  createDictionaryLookup,
  getEnrichmentLookupOverride,
  normalizeEnrichment,
  resolveEnrichmentLookup,
  setEnrichmentLookup,
} from '../src/services/enrichment.ts';

const NOW = new Date('2026-03-01T04:00:00.000Z');
const NOW_ISO = NOW.toISOString();

let dbs: DB[] = [];
let wordSeq = 0;

function setupDb(): DB {
  const db = openDb(':memory:');
  applySchema(db);
  dbs.push(db);
  wordSeq = 0;
  db.prepare(
    "INSERT INTO banks (slug, title, description, sort_order, kind, owner_user_id, created_at) VALUES ('custom-test', '测试', '', 0, 'custom', NULL, ?)",
  ).run(NOW_ISO);
  return db;
}

interface WordOptions {
  status?: 'pending' | 'done' | 'failed';
  meaning?: string;
}

function addWord(db: DB, headword: string, options: WordOptions = {}): number {
  wordSeq += 1;
  const info = db
    .prepare(
      `INSERT INTO words (bank_id, rank, headword, normalized, meaning_zh, definitions_json, examples_json, enrichment_status, created_at)
       VALUES (1, ?, ?, ?, ?, '[]', '[]', ?, ?)`,
    )
    .run(wordSeq, headword, headword.toLowerCase(), options.meaning ?? '', options.status ?? 'pending', NOW_ISO);
  return Number(info.lastInsertRowid);
}

function getWord(db: DB, id: number): Record<string, any> {
  return db.prepare('SELECT * FROM words WHERE id = ?').get(id) as Record<string, any>;
}

afterEach(() => {
  setEnrichmentLookup(null);
  const open = dbs;
  dbs = [];
  for (const db of open) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
});

describe('normalizeEnrichment', () => {
  it('joins definitions with a Chinese semicolon and picks phonetics, pos and examples', () => {
    const prepared = normalizeEnrichment({
      phoneticUs: '/ˈæpl/',
      phoneticUk: '/ˈæpl/',
      definitions: [{ zh: '苹果', pos: 'n.', en: 'apple' }, { zh: '苹果树' }, { zh: '   ' }],
      examples: [{ en: 'An apple a day.', zh: '一天一苹果。' }, { en: '  ' }],
    });
    expect(prepared).not.toBeNull();
    expect(prepared).toMatchObject({
      phoneticUs: '/ˈæpl/',
      phoneticUk: '/ˈæpl/',
      meaningZh: '苹果；苹果树',
      pos: 'n.',
    });
    expect(JSON.parse(prepared!.definitionsJson)).toEqual([
      { zh: '苹果', pos: 'n.', en: 'apple' },
      { zh: '苹果树' },
    ]);
    expect(JSON.parse(prepared!.examplesJson)).toEqual([{ en: 'An apple a day.', zh: '一天一苹果。' }]);
  });

  it('uses an explicit meaningZh and builds a basic definition when definitions are missing', () => {
    const prepared = normalizeEnrichment({ meaningZh: ' 自定义释义 ', phonetic: '/x/' });
    expect(prepared).toMatchObject({
      meaningZh: '自定义释义',
      pos: null,
      phoneticUs: '/x/',
      phoneticUk: null,
    });
    expect(JSON.parse(prepared!.definitionsJson)).toEqual([{ zh: '自定义释义' }]);
    expect(JSON.parse(prepared!.examplesJson)).toEqual([]);
  });

  it('prefers an explicit pos over the definition pos', () => {
    const prepared = normalizeEnrichment({
      pos: 'v.',
      definitions: [{ zh: '跑', pos: 'n.' }],
    });
    expect(prepared).toMatchObject({ meaningZh: '跑', pos: 'v.' });
  });

  it('returns null when there is no usable definition', () => {
    expect(normalizeEnrichment(null)).toBeNull();
    expect(normalizeEnrichment(undefined)).toBeNull();
    expect(normalizeEnrichment({})).toBeNull();
    expect(normalizeEnrichment({ definitions: [] })).toBeNull();
    expect(normalizeEnrichment({ definitions: [{ zh: '   ' }] })).toBeNull();
    expect(normalizeEnrichment({ meaningZh: '  ' })).toBeNull();
  });
});

describe('EnrichmentQueue', () => {
  it('enriches a pending word with phonetics, meaning, definitions and examples', async () => {
    const db = setupDb();
    const id = addWord(db, 'apple');
    const calls: string[] = [];
    const queue = new EnrichmentQueue({
      db,
      now: () => NOW,
      lookup: async (word) => {
        calls.push(word);
        return {
          phoneticUs: '/ˈæpl/',
          phoneticUk: '/ˈæpl/',
          definitions: [{ zh: '苹果', pos: 'n.' }],
          examples: [{ en: 'An apple.', zh: '一个苹果。' }],
        };
      },
    });
    expect(queue.enqueue([id])).toBe(1);
    await queue.waitForIdle();
    expect(calls).toEqual(['apple']);
    const word = getWord(db, id);
    expect(word).toMatchObject({
      phonetic_us: '/ˈæpl/',
      phonetic_uk: '/ˈæpl/',
      meaning_zh: '苹果',
      pos: 'n.',
      enrichment_status: 'done',
      enriched_at: NOW_ISO,
    });
    expect(JSON.parse(word.definitions_json)).toEqual([{ zh: '苹果', pos: 'n.' }]);
    expect(JSON.parse(word.examples_json)).toEqual([{ en: 'An apple.', zh: '一个苹果。' }]);
  });

  it('marks words failed when lookup returns nothing or throws, without stopping the queue', async () => {
    const db = setupDb();
    const missing = addWord(db, 'missing');
    const broken = addWord(db, 'broken');
    const good = addWord(db, 'good');
    const queue = new EnrichmentQueue({
      db,
      now: () => NOW,
      lookup: async (word) => {
        if (word === 'missing') return null;
        if (word === 'broken') throw new Error('network down');
        return { definitions: [{ zh: '好' }] };
      },
    });
    queue.enqueue([missing, broken, good]);
    await queue.waitForIdle();
    expect(getWord(db, missing)).toMatchObject({ enrichment_status: 'failed', meaning_zh: '', enriched_at: null });
    expect(getWord(db, broken)).toMatchObject({ enrichment_status: 'failed', meaning_zh: '', enriched_at: null });
    expect(getWord(db, good)).toMatchObject({
      enrichment_status: 'done',
      meaning_zh: '好',
      enriched_at: NOW_ISO,
    });
  });

  it('skips words that are already done or already carry a meaning', async () => {
    const db = setupDb();
    const done = addWord(db, 'doneword', { status: 'done', meaning: '已填' });
    const manual = addWord(db, 'manualword', { status: 'pending', meaning: '手填释义' });
    const calls: string[] = [];
    const queue = new EnrichmentQueue({
      db,
      now: () => NOW,
      lookup: async (word) => {
        calls.push(word);
        return { definitions: [{ zh: '不该覆盖' }] };
      },
    });
    queue.enqueue([done, manual]);
    await queue.waitForIdle();
    expect(calls).toEqual([]);
    expect(getWord(db, done).meaning_zh).toBe('已填');
    expect(getWord(db, manual).meaning_zh).toBe('手填释义');
    expect(getWord(db, manual).enrichment_status).toBe('done');
  });

  it('can retry a failed word after enqueueing it again', async () => {
    const db = setupDb();
    const id = addWord(db, 'retryword');
    let fail = true;
    const queue = new EnrichmentQueue({
      db,
      now: () => NOW,
      lookup: async () => (fail ? null : { definitions: [{ zh: '重试成功' }] }),
    });
    queue.enqueue([id]);
    await queue.waitForIdle();
    expect(getWord(db, id).enrichment_status).toBe('failed');
    fail = false;
    queue.enqueue([id]);
    await queue.waitForIdle();
    expect(getWord(db, id)).toMatchObject({
      enrichment_status: 'done',
      meaning_zh: '重试成功',
      enriched_at: NOW_ISO,
    });
  });

  it('runs at most three lookups at a time', async () => {
    const db = setupDb();
    const ids = Array.from({ length: 10 }, (_, i) => addWord(db, `word${'abcdefghij'[i]}`));
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const queue = new EnrichmentQueue({
      db,
      now: () => NOW,
      lookup: async (word) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        calls += 1;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 10);
        });
        active -= 1;
        return { definitions: [{ zh: `${word} 的释义` }] };
      },
    });
    queue.enqueue(ids);
    await queue.waitForIdle();
    expect(ENRICHMENT_CONCURRENCY).toBe(3);
    expect(calls).toBe(10);
    expect(maxActive).toBeLessThanOrEqual(ENRICHMENT_CONCURRENCY);
    expect(maxActive).toBeGreaterThanOrEqual(2);
    for (const id of ids) expect(getWord(db, id).enrichment_status).toBe('done');
  });

  it('stops cleanly: queued words are dropped and in-flight lookups do not write', async () => {
    const db = setupDb();
    const ids = Array.from({ length: 10 }, (_, i) => addWord(db, `stop${'abcdefghij'[i]}`));
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signalFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      signalFirst = resolve;
    });
    const queue = new EnrichmentQueue({
      db,
      now: () => NOW,
      lookup: async () => {
        started += 1;
        if (started === 1) signalFirst();
        await gate;
        return { definitions: [{ zh: '迟到' }] };
      },
    });
    queue.enqueue(ids);
    await firstStarted;
    queue.stop();
    expect(queue.isStopped).toBe(true);
    expect(queue.enqueue([999])).toBe(0);
    release();
    await queue.waitForIdle();
    expect(started).toBeLessThanOrEqual(ENRICHMENT_CONCURRENCY);
    const rows = db.prepare('SELECT enrichment_status FROM words WHERE bank_id = 1').all() as Array<{
      enrichment_status: string;
    }>;
    expect(rows).toHaveLength(10);
    expect(rows.every((row) => row.enrichment_status !== 'done')).toBe(true);
    expect(rows.filter((row) => row.enrichment_status === 'pending').length).toBeGreaterThanOrEqual(7);
  });

  it('enqueuePending picks up pending words only', async () => {
    const db = setupDb();
    const pendingA = addWord(db, 'pendinga');
    addWord(db, 'doneb', { status: 'done', meaning: '已填' });
    const pendingC = addWord(db, 'pendingc');
    addWord(db, 'failedd', { status: 'failed' });
    const calls: string[] = [];
    const queue = new EnrichmentQueue({
      db,
      now: () => NOW,
      lookup: async (word) => {
        calls.push(word);
        return { definitions: [{ zh: 'x' }] };
      },
    });
    expect(queue.enqueuePending()).toBe(2);
    await queue.waitForIdle();
    expect(calls.slice().sort()).toEqual(['pendinga', 'pendingc']);
    expect(getWord(db, pendingA).enrichment_status).toBe('done');
    expect(getWord(db, pendingC).enrichment_status).toBe('done');
  });

  it('deduplicates ids that are queued or already running', async () => {
    const db = setupDb();
    const id = addWord(db, 'onceword');
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signalFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      signalFirst = resolve;
    });
    const queue = new EnrichmentQueue({
      db,
      now: () => NOW,
      lookup: async () => {
        calls += 1;
        signalFirst();
        await gate;
        return { definitions: [{ zh: '一次' }] };
      },
    });
    expect(queue.enqueue([id, id])).toBe(1);
    await firstStarted;
    expect(queue.enqueue([id])).toBe(0);
    release();
    await queue.waitForIdle();
    expect(calls).toBe(1);
  });

  it('never overwrites a meaning that arrives while the lookup is in flight', async () => {
    const db = setupDb();
    const id = addWord(db, 'mango');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signalFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      signalFirst = resolve;
    });
    const queue = new EnrichmentQueue({
      db,
      now: () => NOW,
      lookup: async () => {
        signalFirst();
        await gate;
        return { definitions: [{ zh: 'lookup 释义' }] };
      },
    });
    queue.enqueue([id]);
    await firstStarted;
    db.prepare("UPDATE words SET meaning_zh = '手填', enrichment_status = 'done' WHERE id = ?").run(id);
    release();
    await queue.waitForIdle();
    expect(getWord(db, id).meaning_zh).toBe('手填');
    expect(getWord(db, id).enrichment_status).toBe('done');
  });
});

describe('default lookup (test environment)', () => {
  it('createDictionaryLookup reuses existing local word data without touching the network', async () => {
    const db = setupDb();
    db.prepare(
      `INSERT INTO words (bank_id, rank, headword, normalized, meaning_zh, phonetic_us, phonetic_uk, pos, definitions_json, examples_json, enrichment_status, created_at)
       VALUES (1, 1, 'apple', 'apple', '苹果', '/ˈæpl/', '/ˈæpl/', 'n.', '[{"zh":"苹果","pos":"n."}]', '[]', 'done', ?)`,
    ).run(NOW_ISO);
    const lookup = createDictionaryLookup(db, () => NOW);
    const result = await lookup('apple');
    expect(result).toMatchObject({ phoneticUs: '/ˈæpl/', phoneticUk: '/ˈæpl/' });
    expect(result?.definitions?.[0]).toMatchObject({ zh: '苹果', pos: 'n.' });
    await expect(lookup('missing')).resolves.toBeNull();
  });
});

describe('lookup injection seam', () => {
  it('resolveEnrichmentLookup prefers the injected lookup', async () => {
    const db = setupDb();
    const lookup = resolveEnrichmentLookup(db, () => NOW);
    setEnrichmentLookup(async (word) => ({ definitions: [{ zh: `mock:${word}` }] }));
    expect(getEnrichmentLookupOverride()).not.toBeNull();
    await expect(lookup('apple')).resolves.toEqual({ definitions: [{ zh: 'mock:apple' }] });
    setEnrichmentLookup(null);
    expect(getEnrichmentLookupOverride()).toBeNull();
  });
});
