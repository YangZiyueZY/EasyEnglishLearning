import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Env, EnrichmentMessage } from '../src/env.ts';
import {
  ENRICHMENT_MESSAGE_WORDS,
  MAX_ENRICHMENT_ATTEMPTS,
  buildEnrichmentMessages,
  dispatchEnrichment,
  normalizeEnrichment,
  processEnrichmentMessages,
  setEnrichmentLookup,
  type EnrichmentResult,
} from '../src/services/enrichment.ts';
import { handleEnrichmentBatch } from '../src/jobs/enrichment.ts';
import { resetDatabase, testBindings } from './helpers.ts';

const env = testBindings as unknown as Env;
const NOW = new Date('2026-03-01T04:00:00.000Z');
const NOW_ISO = NOW.toISOString();
const CREATED = '2026-01-01T00:00:00.000Z';

let bankSeq = 0;

async function seedBank(): Promise<number> {
  bankSeq += 1;
  const info = await env.DB.prepare(
    "INSERT INTO banks (slug, title, description, sort_order, kind, owner_user_id, version, created_at) VALUES (?, '测试', '', 0, 'custom', NULL, NULL, ?)",
  ).bind(`enrich-bank-${bankSeq}`, CREATED).run();
  return Number(info.meta.last_row_id);
}

interface WordOptions {
  status?: 'pending' | 'done' | 'failed';
  meaning?: string;
  rank?: number;
}

async function addWord(bankId: number, headword: string, options: WordOptions = {}): Promise<number> {
  const info = await env.DB.prepare(
    `INSERT INTO words (bank_id, rank, headword, normalized, meaning_zh, definitions_json, examples_json, enrichment_status, created_at)
     VALUES (?, ?, ?, ?, ?, '[]', '[]', ?, ?)`,
  ).bind(
    bankId,
    options.rank ?? 1,
    headword,
    headword.toLowerCase(),
    options.meaning ?? '',
    options.status ?? 'pending',
    CREATED,
  ).run();
  return Number(info.meta.last_row_id);
}

async function wordRow(id: number): Promise<Record<string, any> | null> {
  return await env.DB.prepare('SELECT * FROM words WHERE id = ?').bind(id).first<Record<string, any>>();
}

function enrichmentFor(word: string): EnrichmentResult {
  return {
    word,
    phoneticUs: `/${word}/`,
    phoneticUk: `/${word}/`,
    phonetic: `/${word}/`,
    definitions: [{ zh: `${word} 的释义`, pos: 'n.' }],
    examples: [{ en: `This is ${word}.`, zh: `这是 ${word}。` }],
    source: 'iciba',
    fetchedAt: NOW_ISO,
  };
}

beforeEach(async () => {
  await resetDatabase();
  bankSeq = 0;
});

afterEach(() => {
  setEnrichmentLookup(null);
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
    const prepared = normalizeEnrichment({ pos: 'v.', definitions: [{ zh: '跑', pos: 'n.' }] });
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

describe('buildEnrichmentMessages', () => {
  it('deduplicates ids and splits them into bounded messages', () => {
    const ids = Array.from({ length: 250 }, (_, i) => i + 1);
    ids.push(1, 2, 0, -5, 1.5, Number.NaN);
    const messages = buildEnrichmentMessages(7, ids);
    expect(ENRICHMENT_MESSAGE_WORDS).toBe(100);
    expect(messages.map((m) => m.wordIds.length)).toEqual([100, 100, 50]);
    expect(messages.every((m) => m.bankId === 7)).toBe(true);
    expect(messages.flatMap((m) => m.wordIds)).toEqual(Array.from({ length: 250 }, (_, i) => i + 1));
  });

  it('returns no messages for empty ids or an invalid bank id', () => {
    expect(buildEnrichmentMessages(7, [])).toEqual([]);
    expect(buildEnrichmentMessages(0, [1, 2])).toEqual([]);
    expect(buildEnrichmentMessages(-3, [1, 2])).toEqual([]);
    expect(buildEnrichmentMessages(3, [1, 2], 1)).toEqual([
      { bankId: 3, wordIds: [1] },
      { bankId: 3, wordIds: [2] },
    ]);
  });
});

describe('processEnrichmentMessages', () => {
  it('enriches pending words and writes words + dictionary_cache', async () => {
    const bankId = await seedBank();
    const apple = await addWord(bankId, 'apple', { rank: 1 });
    const calls: string[] = [];
    setEnrichmentLookup(async (_db, word) => {
      calls.push(word);
      return enrichmentFor(word);
    });
    const outcomes = await processEnrichmentMessages(
      env,
      [{ bankId, wordIds: [apple], attempts: 1 }],
      { now: () => NOW },
    );
    expect(calls).toEqual(['apple']);
    expect(outcomes).toEqual([
      { bankId, completed: [apple], failed: [], missing: [], stale: [], retry: false },
    ]);
    const row = await wordRow(apple);
    expect(row).toMatchObject({
      phonetic_us: '/apple/',
      phonetic_uk: '/apple/',
      meaning_zh: 'apple 的释义',
      pos: 'n.',
      enrichment_status: 'done',
      enriched_at: NOW_ISO,
    });
    expect(JSON.parse(row!.definitions_json)).toEqual([{ zh: 'apple 的释义', pos: 'n.' }]);
    expect(JSON.parse(row!.examples_json)).toEqual([{ en: 'This is apple.', zh: '这是 apple。' }]);

    const cacheRows = await env.DB.prepare('SELECT * FROM dictionary_cache ORDER BY cache_key').all<Record<string, any>>();
    const keys = cacheRows.results.map((r) => r.cache_key).sort();
    expect(keys).toEqual(['v1:lookup:iciba:us:apple', 'v1:req:auto:us:apple']);
    const payload = JSON.parse(cacheRows.results[0]!.payload_json);
    expect(payload).toMatchObject({ word: 'apple', phoneticUs: '/apple/', source: 'iciba' });
    expect(payload.definitions).toEqual([{ zh: 'apple 的释义', pos: 'n.' }]);
    expect(cacheRows.results[0]!.expires_at).toBe(new Date(Date.parse(NOW_ISO) + 24 * 60 * 60 * 1000).toISOString());
  });

  it('skips words that are already done or already carry a user meaning', async () => {
    const bankId = await seedBank();
    const done = await addWord(bankId, 'doneword', { status: 'done', meaning: '已填' });
    const manual = await addWord(bankId, 'manualword', { status: 'pending', meaning: '手填释义' });
    const calls: string[] = [];
    setEnrichmentLookup(async (_db, word) => {
      calls.push(word);
      return { definitions: [{ zh: '不该覆盖' }] };
    });
    const [outcome] = await processEnrichmentMessages(env, [{ bankId, wordIds: [done, manual], attempts: 1 }], { now: () => NOW });
    expect(calls).toEqual([]);
    expect(outcome!.completed.sort((a, b) => a - b)).toEqual([done, manual].sort((a, b) => a - b));
    expect(outcome!.failed).toEqual([]);
    expect((await wordRow(done))!.meaning_zh).toBe('已填');
    expect(await wordRow(manual)).toMatchObject({ meaning_zh: '手填释义', enrichment_status: 'done' });
  });

  it('is idempotent and never overwrites a user meaning supplied while the lookup is in flight', async () => {
    const bankId = await seedBank();
    const mango = await addWord(bankId, 'mango');
    let calls = 0;
    setEnrichmentLookup(async (db, word) => {
      calls += 1;
      // The user edits the word while the online lookup is running.
      await db.run("UPDATE words SET meaning_zh = '手填', enrichment_status = 'done' WHERE id = ?", [mango]);
      return enrichmentFor(word);
    });
    const [first] = await processEnrichmentMessages(env, [{ bankId, wordIds: [mango], attempts: 1 }], { now: () => NOW });
    expect(first).toMatchObject({ completed: [mango], failed: [], retry: false });
    expect(calls).toBe(1);
    expect(await wordRow(mango)).toMatchObject({ meaning_zh: '手填', enrichment_status: 'done' });

    const second = await processEnrichmentMessages(env, [{ bankId, wordIds: [mango], attempts: 1 }], { now: () => NOW });
    expect(second[0]).toMatchObject({ completed: [mango], failed: [], retry: false });
    expect(calls).toBe(1);
    expect(await wordRow(mango)).toMatchObject({ meaning_zh: '手填', enrichment_status: 'done' });
  });

  it('leaves a word untouched when its headword changes during the lookup', async () => {
    const bankId = await seedBank();
    const pear = await addWord(bankId, 'pear');
    setEnrichmentLookup(async (db, word) => {
      await db.run("UPDATE words SET headword = 'pears', normalized = 'pears', enrichment_status = 'pending' WHERE id = ?", [pear]);
      return enrichmentFor(word);
    });
    const [outcome] = await processEnrichmentMessages(env, [{ bankId, wordIds: [pear], attempts: 1 }], { now: () => NOW });
    expect(outcome).toMatchObject({ completed: [], failed: [], stale: [pear], retry: false });
    expect(await wordRow(pear)).toMatchObject({ headword: 'pears', meaning_zh: '', enrichment_status: 'pending' });
    const cache = await env.DB.prepare('SELECT COUNT(*) AS n FROM dictionary_cache').first<{ n: number }>();
    expect(cache!.n).toBe(0);
  });

  it('reports deleted/missing words without failing the message', async () => {
    const bankId = await seedBank();
    setEnrichmentLookup(async () => ({ definitions: [{ zh: '不该调用' }] }));
    const [outcome] = await processEnrichmentMessages(env, [{ bankId, wordIds: [999999], attempts: 1 }], { now: () => NOW });
    expect(outcome).toMatchObject({ completed: [], failed: [], missing: [999999], stale: [], retry: false });
  });

  it('keeps failed words pending for retry and marks them failed on the final attempt', async () => {
    const bankId = await seedBank();
    const missing = await addWord(bankId, 'missing', { rank: 1 });
    const broken = await addWord(bankId, 'broken', { rank: 2 });
    const good = await addWord(bankId, 'good', { rank: 3 });
    setEnrichmentLookup(async (_db, word) => {
      if (word === 'missing') return null;
      if (word === 'broken') throw new Error('network down');
      return enrichmentFor(word);
    });
    const [first] = await processEnrichmentMessages(
      env,
      [{ bankId, wordIds: [missing, broken, good] }],
      { now: () => NOW },
    );
    expect(first).toMatchObject({ completed: [good], failed: [missing, broken], retry: true });
    expect((await wordRow(missing))!.enrichment_status).toBe('pending');
    expect((await wordRow(broken))!.enrichment_status).toBe('pending');
    expect(await wordRow(good)).toMatchObject({ enrichment_status: 'done', meaning_zh: 'good 的释义' });

    const [final] = await processEnrichmentMessages(
      env,
      [{ bankId, wordIds: [missing, broken, good], attempts: MAX_ENRICHMENT_ATTEMPTS }],
      { now: () => NOW },
    );
    expect(final).toMatchObject({ completed: [good], failed: [missing, broken], retry: false });
    expect(await wordRow(missing)).toMatchObject({ enrichment_status: 'failed', meaning_zh: '', enriched_at: null });
    expect(await wordRow(broken)).toMatchObject({ enrichment_status: 'failed', meaning_zh: '', enriched_at: null });
  });

  it('can succeed on a later attempt after a transient failure', async () => {
    const bankId = await seedBank();
    const retryable = await addWord(bankId, 'retryword');
    let healthy = false;
    setEnrichmentLookup(async (_db, word) => (healthy ? enrichmentFor(word) : null));
    const [first] = await processEnrichmentMessages(env, [{ bankId, wordIds: [retryable], attempts: 1 }], { now: () => NOW });
    expect(first).toMatchObject({ failed: [retryable], retry: true });
    expect((await wordRow(retryable))!.enrichment_status).toBe('pending');

    healthy = true;
    const [second] = await processEnrichmentMessages(env, [{ bankId, wordIds: [retryable], attempts: 2 }], { now: () => NOW });
    expect(second).toMatchObject({ completed: [retryable], failed: [], retry: false });
    expect(await wordRow(retryable)).toMatchObject({ enrichment_status: 'done', meaning_zh: 'retryword 的释义' });
  });

  it('ignores malformed messages without throwing', async () => {
    setEnrichmentLookup(async () => ({ definitions: [{ zh: '不该调用' }] }));
    const outcomes = await processEnrichmentMessages(
      env,
      [
        { bankId: 0, wordIds: [1] },
        { bankId: 5, wordIds: 'nope' as unknown as number[] },
        { bankId: 5, wordIds: [0, -1, 1.5] },
      ],
      { now: () => NOW },
    );
    for (const outcome of outcomes) {
      expect(outcome.retry).toBe(false);
      expect(outcome.completed).toEqual([]);
      expect(outcome.failed).toEqual([]);
    }
  });
});

interface FakeDelivery {
  body: EnrichmentMessage;
  attempts: number;
  acks: number;
  retries: Array<{ delaySeconds?: number } | undefined>;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

function makeDelivery(body: EnrichmentMessage, attempts: number): FakeDelivery {
  const delivery: FakeDelivery = {
    body,
    attempts,
    acks: 0,
    retries: [],
    ack() {
      delivery.acks += 1;
    },
    retry(options?: { delaySeconds?: number }) {
      delivery.retries.push(options);
    },
  };
  return delivery;
}

describe('handleEnrichmentBatch', () => {
  it('acks successes, retries transient failures and marks final failures as failed', async () => {
    const bankId = await seedBank();
    const good = await addWord(bankId, 'good');
    const transient = await addWord(bankId, 'transient');
    const finalFail = await addWord(bankId, 'finalfail');
    setEnrichmentLookup(async (_db, word) => (word === 'good' ? enrichmentFor(word) : null));

    const goodDelivery = makeDelivery({ bankId, wordIds: [good] }, 1);
    const retryDelivery = makeDelivery({ bankId, wordIds: [transient] }, 1);
    const finalDelivery = makeDelivery({ bankId, wordIds: [finalFail] }, MAX_ENRICHMENT_ATTEMPTS);
    const malformed = makeDelivery({ bankId: -1, wordIds: [] }, 1);
    const batch = { messages: [goodDelivery, retryDelivery, finalDelivery, malformed] } as unknown as MessageBatch<EnrichmentMessage>;
    await handleEnrichmentBatch(batch, env, {} as ExecutionContext);

    expect(goodDelivery.acks).toBe(1);
    expect(goodDelivery.retries).toEqual([]);
    expect(retryDelivery.acks).toBe(0);
    expect(retryDelivery.retries).toHaveLength(1);
    expect(retryDelivery.retries[0]!.delaySeconds).toBeGreaterThan(0);
    expect(finalDelivery.acks).toBe(1);
    expect(finalDelivery.retries).toEqual([]);
    expect(malformed.acks).toBe(1);

    expect(await wordRow(good)).toMatchObject({ enrichment_status: 'done', meaning_zh: 'good 的释义' });
    expect(await wordRow(transient)).toMatchObject({ enrichment_status: 'pending', meaning_zh: '' });
    expect(await wordRow(finalFail)).toMatchObject({ enrichment_status: 'failed', meaning_zh: '' });
  });

  it('does not overwrite a user meaning when a retried message is redelivered', async () => {
    const bankId = await seedBank();
    const word = await addWord(bankId, 'manual');
    await env.DB.prepare("UPDATE words SET meaning_zh = '用户释义', enrichment_status = 'done' WHERE id = ?").bind(word).run();
    let calls = 0;
    setEnrichmentLookup(async (_db, headword) => {
      calls += 1;
      return enrichmentFor(headword);
    });
    const delivery = makeDelivery({ bankId, wordIds: [word] }, 2);
    await handleEnrichmentBatch({ messages: [delivery] } as unknown as MessageBatch<EnrichmentMessage>, env, {} as ExecutionContext);
    expect(delivery.acks).toBe(1);
    expect(calls).toBe(0);
    expect(await wordRow(word)).toMatchObject({ meaning_zh: '用户释义', enrichment_status: 'done' });
  });
});

describe('dispatchEnrichment', () => {
  it('sends bounded {bankId, wordIds} messages to ENRICHMENT_QUEUE when bound', async () => {
    const sent: EnrichmentMessage[] = [];
    const fakeEnv = {
      ENRICHMENT_QUEUE: {
        send: async (message: EnrichmentMessage) => {
          sent.push(message);
        },
      },
    } as unknown as Env;
    const result = await dispatchEnrichment(fakeEnv, 9, Array.from({ length: 205 }, (_, i) => i + 1));
    expect(result).toEqual({ messages: 3, queued: true, inline: false });
    expect(sent.map((message) => message.bankId)).toEqual([9, 9, 9]);
    expect(sent.map((message) => message.wordIds.length)).toEqual([100, 100, 5]);
    expect(sent.flatMap((message) => message.wordIds)).toEqual(Array.from({ length: 205 }, (_, i) => i + 1));
  });

  it('logs and swallows queue send failures instead of failing the request', async () => {
    const fakeEnv = {
      ENRICHMENT_QUEUE: {
        send: async () => {
          throw new Error('queue unavailable');
        },
      },
    } as unknown as Env;
    const result = await dispatchEnrichment(fakeEnv, 9, [1, 2, 3]);
    expect(result).toEqual({ messages: 1, queued: false, inline: false });
  });

  it('falls back to background processing without a queue binding', async () => {
    const bankId = await seedBank();
    const word = await addWord(bankId, 'fallback');
    setEnrichmentLookup(async (_db, headword) => enrichmentFor(headword));
    const scheduled: Promise<unknown>[] = [];
    const result = await dispatchEnrichment(env, bankId, [word], {
      now: () => NOW,
      waitUntil: (promise) => {
        scheduled.push(promise);
      },
    });
    expect(result).toEqual({ messages: 1, queued: true, inline: true });
    expect(scheduled).toHaveLength(1);
    await scheduled[0];
    expect(await wordRow(word)).toMatchObject({ enrichment_status: 'done', meaning_zh: 'fallback 的释义' });
  });
});
