import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DictionaryResult } from '../src/providers/dictionary.ts';
import { appError, AppError } from '../src/lib/errors.ts';
import { lemmaCandidates, quickLookup } from '../src/services/dictionary.ts';
import {
  authed, call, makeHarness, registerUser, seedBank, seedUserWord, type Harness,
} from './helpers.ts';
import {
  jsonResponse, readFixtureJson, readFixtureText, requestUrl, textResponse,
} from './data/helpers/fixtures.ts';

let harness: Harness | null = null;

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (harness) {
    await harness.close();
    harness = null;
  }
});

const ICiba_ROUTE = 'www.iciba.com/word';
const BAIDU_ROUTE = 'fanyi.baidu.com/sug';
const YOUDAO_ROUTE = 'dict.youdao.com/jsonapi';

/** Stub the online dictionary providers; iciba "hits" when the queried word is listed. */
function stubDictionaryFetch(hitWords: string[] = ['apple']): string[] {
  const calls: string[] = [];
  const hits = new Set(hitWords.map((word) => word.toLowerCase()));
  const handler = async (input: unknown): Promise<Response> => {
    const url = requestUrl(input);
    calls.push(url);
    if (url.includes(ICiba_ROUTE)) {
      const word = new URL(url).searchParams.get('w') ?? '';
      return textResponse(readFixtureText(hits.has(word.toLowerCase()) ? 'iciba-apple.html' : 'iciba-missing.html'));
    }
    if (url.includes(BAIDU_ROUTE)) return jsonResponse({ errno: 0, data: [] });
    if (url.includes(YOUDAO_ROUTE)) return jsonResponse(readFixtureJson('youdao-missing.json'));
    throw new Error(`unexpected fetch: ${url}`);
  };
  vi.stubGlobal('fetch', handler as unknown as typeof fetch);
  return calls;
}

function fakeResult(word: string, overrides: Partial<DictionaryResult> = {}): DictionaryResult {
  return {
    word,
    phonetic: `/${word}/`,
    phoneticUs: null,
    phoneticUk: null,
    definitions: [{ zh: '测试释义' }],
    examples: [],
    source: 'local',
    requestedSource: 'auto',
    fallback: true,
    fetchedAt: '2026-03-01T04:00:00.000Z',
    ...overrides,
  };
}

function mockLookup(map: Record<string, DictionaryResult | null>): {
  calls: string[];
  lookup: (word: string) => Promise<DictionaryResult>;
} {
  const calls: string[] = [];
  const lookup = async (word: string): Promise<DictionaryResult> => {
    calls.push(word);
    const hit = map[word.toLowerCase()];
    if (!hit) throw appError(404, 'WORD_NOT_FOUND');
    return hit;
  };
  return { calls, lookup };
}

function addMark(h: Harness, userId: number, bankId: number, wordId: number): void {
  h.db.prepare(
    'INSERT INTO user_word_marks (user_id, word_id, bank_id, created_at) VALUES (?, ?, ?, ?)',
  ).run(userId, wordId, bankId, h.now.toISOString());
}

describe('lemmaCandidates', () => {
  it('derives a small conservative set of common English inflections', () => {
    expect(lemmaCandidates('apples')).toEqual(['apple', 'appl']);
    expect(lemmaCandidates('boxes')).toEqual(['box', 'boxe']);
    expect(lemmaCandidates('watches')).toEqual(['watch', 'watche']);
    expect(lemmaCandidates('cakes')).toEqual(['cake', 'cak']);
    expect(lemmaCandidates('uses')).toEqual(['use', 'us']);
    expect(lemmaCandidates('kisses')).toEqual(['kiss', 'kisse']);
    expect(lemmaCandidates('goes')).toEqual(['go', 'goe']);
    expect(lemmaCandidates('studies')).toEqual(['study', 'studie', 'studi']);
    expect(lemmaCandidates('studied')).toEqual(['study', 'studi', 'studie']);
    expect(lemmaCandidates('used')).toEqual(['use']);
    expect(lemmaCandidates('liked')).toEqual(['lik', 'like']);
    expect(lemmaCandidates('stopped')).toEqual(['stop', 'stopp', 'stoppe']);
    expect(lemmaCandidates('running')).toEqual(['run', 'runn', 'runne']);
    expect(lemmaCandidates('making')).toEqual(['mak', 'make']);
  });

  it('returns nothing for plain words, very short strings or non-letter input', () => {
    expect(lemmaCandidates('apple')).toEqual([]);
    expect(lemmaCandidates('Word!')).toEqual([]);
    expect(lemmaCandidates('is')).toEqual([]);
    expect(lemmaCandidates('  ')).toEqual([]);
    expect(lemmaCandidates('')).toEqual([]);
  });
});

describe('quickLookup (mock provider)', () => {
  it('returns the exact dictionary result without lemma fallback', async () => {
    const h = await makeHarness();
    harness = h;
    const { calls, lookup } = mockLookup({ apple: fakeResult('apple') });
    const res = await quickLookup(h.db, 7, '  Apple  ', 'auto', 'us', null, h.now.toISOString(), lookup);
    expect(calls).toEqual(['Apple']);
    expect(res).toMatchObject({
      word: 'apple',
      queriedWord: 'Apple',
      matchedWord: 'apple',
      lemmaFallback: false,
      mark: null,
    });
    expect(res.definitions).toEqual([{ zh: '测试释义' }]);
  });

  it('falls back to the first resolvable lemma candidate and reports lemmaFallback', async () => {
    const h = await makeHarness();
    harness = h;

    const singular = mockLookup({
      apple: fakeResult('apple'),
      study: fakeResult('study'),
      stop: fakeResult('stop'),
    });
    const apples = await quickLookup(h.db, 7, 'apples', 'auto', 'us', null, h.now.toISOString(), singular.lookup);
    expect(singular.calls).toEqual(['apples', 'apple']);
    expect(apples).toMatchObject({ queriedWord: 'apples', matchedWord: 'apple', lemmaFallback: true });
    expect(apples.word).toBe('apple');

    singular.calls.length = 0;
    const studies = await quickLookup(h.db, 7, 'studies', 'auto', 'us', null, h.now.toISOString(), singular.lookup);
    expect(singular.calls).toEqual(['studies', 'study']);
    expect(studies).toMatchObject({ matchedWord: 'study', lemmaFallback: true });

    singular.calls.length = 0;
    const stopped = await quickLookup(h.db, 7, 'stopped', 'auto', 'us', null, h.now.toISOString(), singular.lookup);
    expect(singular.calls).toEqual(['stopped', 'stop']);
    expect(stopped).toMatchObject({ matchedWord: 'stop', lemmaFallback: true });
  });

  it('throws 404 WORD_NOT_FOUND when neither the word nor any candidate resolves', async () => {
    const h = await makeHarness();
    harness = h;
    const { calls, lookup } = mockLookup({});
    const error = await quickLookup(h.db, 7, 'zzz', 'auto', 'us', null, h.now.toISOString(), lookup)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).status).toBe(404);
    expect((error as AppError).code).toBe('WORD_NOT_FOUND');
    expect(calls).toEqual(['zzz']);
  });

  it('treats an empty-definition provider result as a miss and propagates unexpected errors', async () => {
    const h = await makeHarness();
    harness = h;
    const empty = mockLookup({ apple: { ...fakeResult('apple'), definitions: [] } });
    const missing = await quickLookup(h.db, 7, 'apple', 'auto', 'us', null, h.now.toISOString(), empty.lookup)
      .catch((e: unknown) => e);
    expect((missing as AppError).code).toBe('WORD_NOT_FOUND');

    const boom = async (): Promise<DictionaryResult> => {
      throw new Error('provider exploded');
    };
    await expect(
      quickLookup(h.db, 7, 'apple', 'auto', 'us', null, h.now.toISOString(), boom),
    ).rejects.toThrow('provider exploded');
  });

  it('attaches mark metadata only for words being learned in the current bank', async () => {
    const h = await makeHarness();
    harness = h;
    const bank = seedBank(h, {
      slug: 'core',
      words: [{ headword: 'apple' }, { headword: 'banana' }, { headword: 'cat' }, { headword: 'dog' }],
    });
    const other = seedBank(h, {
      slug: 'other', sortOrder: 2, words: [{ headword: 'apple' }, { headword: 'kiwi' }],
    });
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bob');
    const [appleId, bananaId, catId] = bank.wordIds as [number, number, number];
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: appleId, status: 'learning' });
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: bananaId, status: 'known' });
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: catId, status: 'learned' });
    addMark(h, alice.userId, bank.bankId, appleId);
    addMark(h, alice.userId, bank.bankId, catId);

    const map = {
      apple: fakeResult('apple'),
      banana: fakeResult('banana'),
      cat: fakeResult('cat'),
      dog: fakeResult('dog'),
    };
    const lookup = mockLookup(map);
    const now = h.now.toISOString();
    const query = async (word: string, bankId: number | null, userId = alice.userId) =>
      quickLookup(h.db, userId, word, 'auto', 'us', bankId, now, lookup.lookup);

    // learning + marked
    expect((await query('apple', bank.bankId)).mark).toEqual({ wordId: appleId, bankId: bank.bankId, marked: true });
    // marked state is matched case-insensitively against the matched word
    const upperLookup = mockLookup({ apple: fakeResult('Apple') });
    const upper = await quickLookup(h.db, alice.userId, 'Apple', 'auto', 'us', bank.bankId, now, upperLookup.lookup);
    expect(upper.matchedWord).toBe('Apple');
    expect(upper.mark).toEqual({ wordId: appleId, bankId: bank.bankId, marked: true });
    // lemma fallback still resolves mark metadata for the matched base word
    const plural = await query('apples', bank.bankId);
    expect(plural).toMatchObject({ matchedWord: 'apple', lemmaFallback: true });
    expect(plural.mark).toEqual({ wordId: appleId, bankId: bank.bankId, marked: true });
    // learned word is also eligible
    expect((await query('cat', bank.bankId)).mark).toEqual({ wordId: catId, bankId: bank.bankId, marked: true });
    // known / unseen words have no mark metadata
    expect((await query('banana', bank.bankId)).mark).toBeNull();
    expect((await query('dog', bank.bankId)).mark).toBeNull();
    // no current bank -> no mark metadata
    expect((await query('apple', null)).mark).toBeNull();
    // same spelling in another bank where the user is not learning it -> null
    expect((await query('apple', other.bankId)).mark).toBeNull();

    // unmarking flips marked to false but keeps the metadata
    h.db.prepare('DELETE FROM user_word_marks WHERE user_id = ? AND word_id = ?').run(alice.userId, appleId);
    expect((await query('apple', bank.bankId)).mark).toEqual({ wordId: appleId, bankId: bank.bankId, marked: false });

    // another user's marks / learning state never leak in
    seedUserWord(h, { userId: bob.userId, bankId: bank.bankId, wordId: appleId, status: 'learning' });
    addMark(h, bob.userId, bank.bankId, appleId);
    expect((await query('apple', bank.bankId, bob.userId)).mark).toEqual({ wordId: appleId, bankId: bank.bankId, marked: true });
    expect((await query('apple', bank.bankId, alice.userId)).mark).toEqual({ wordId: appleId, bankId: bank.bankId, marked: false });
  });
});

describe('GET /api/dictionary/quick', () => {
  it('returns the exact result using the user source/accent and keeps /lookup unchanged', async () => {
    const h = await makeHarness();
    harness = h;
    const bank = seedBank(h, { slug: 'core', words: [{ headword: 'apple', meaningZh: '苹果；苹果树' }] });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const patched = await api.patch('/api/settings', { explainSource: 'iciba', accent: 'uk' });
    expect(patched.status).toBe(200);
    const calls = stubDictionaryFetch(['apple']);

    const res = await api.get('/api/dictionary/quick?word=apple');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      word: 'apple',
      queriedWord: 'apple',
      matchedWord: 'apple',
      lemmaFallback: false,
      mark: null,
      source: 'iciba',
      requestedSource: 'iciba',
      fallback: false,
    });
    expect(res.body.definitions.length).toBeGreaterThan(0);
    expect(res.body.examples.length).toBeGreaterThan(0);
    expect(calls).toHaveLength(1);
    const cacheKeys = (h.db.prepare('SELECT cache_key FROM dictionary_cache').all() as Array<{ cache_key: string }>)
      .map((row) => row.cache_key);
    expect(cacheKeys).toContain('v1:req:iciba:uk:apple');

    // The existing lookup endpoint keeps returning the plain DictionaryResult.
    const lookup = await api.get('/api/dictionary/lookup?word=apple');
    expect(lookup.status).toBe(200);
    expect(lookup.body.word).toBe('apple');
    expect(lookup.body.definitions.length).toBeGreaterThan(0);
    expect(lookup.body.queriedWord).toBeUndefined();
    expect(lookup.body.matchedWord).toBeUndefined();
    expect(lookup.body.lemmaFallback).toBeUndefined();
    expect(lookup.body.mark).toBeUndefined();
    expect(bank.bankId).toBeGreaterThan(0);
  });

  it('falls back to a conservative lemma candidate for inflected words', async () => {
    const h = await makeHarness();
    harness = h;
    seedBank(h, { slug: 'core', words: [{ headword: 'apple' }] });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const calls = stubDictionaryFetch(['apple']);

    const res = await api.get('/api/dictionary/quick?word=apples');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      word: 'apple',
      queriedWord: 'apples',
      matchedWord: 'apple',
      lemmaFallback: true,
      mark: null,
    });
    expect(res.body.definitions.length).toBeGreaterThan(0);
    expect(calls[0]).toContain('iciba.com/word?w=apples');
    expect(calls[calls.length - 1]).toContain('iciba.com/word?w=apple');
    expect(calls).toHaveLength(4);
  });

  it('returns 404 WORD_NOT_FOUND when exact and candidate lookups all miss', async () => {
    const h = await makeHarness();
    harness = h;
    seedBank(h, { slug: 'core', words: [{ headword: 'apple' }] });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const calls = stubDictionaryFetch([]);

    const res = await api.get('/api/dictionary/quick?word=zzz');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('WORD_NOT_FOUND');
    // no lemma candidates for "zzz": only the exact lookup touches providers
    expect(calls).toHaveLength(3);
  });

  it('returns mark metadata for words in the current bank being learned, without re-querying providers', async () => {
    const h = await makeHarness();
    harness = h;
    const bank = seedBank(h, { slug: 'core', words: [{ headword: 'apple' }] });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const wordId = bank.wordIds[0]!;
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId, status: 'learning' });
    addMark(h, user.userId, bank.bankId, wordId);
    const calls = stubDictionaryFetch(['apple']);

    const first = await api.get('/api/dictionary/quick?word=apple');
    expect(first.status).toBe(200);
    expect(first.body.mark).toEqual({ wordId, bankId: bank.bankId, marked: true });
    expect(calls).toHaveLength(1);

    h.db.prepare('DELETE FROM user_word_marks WHERE user_id = ? AND word_id = ?').run(user.userId, wordId);
    const second = await api.get('/api/dictionary/quick?word=apple');
    expect(second.status).toBe(200);
    expect(second.body.mark).toEqual({ wordId, bankId: bank.bankId, marked: false });
    expect(second.body.queriedWord).toBe('apple');
    // the dictionary result itself was served from cache
    expect(calls).toHaveLength(1);
  });

  it('validates auth and query parameters before touching providers', async () => {
    const h = await makeHarness();
    harness = h;
    seedBank(h, { slug: 'core', words: [{ headword: 'apple' }] });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const calls = stubDictionaryFetch(['apple']);

    const anon = await call(h, 'GET', '/api/dictionary/quick?word=apple');
    expect(anon.status).toBe(401);
    expect(anon.body.error.code).toBe('UNAUTHENTICATED');
    for (const query of [
      '',
      '?word=',
      '?word=%20%20',
      '?word=apple&source=google',
      '?word=apple&accent=au',
      `?word=${'a'.repeat(200)}`,
    ]) {
      const res = await api.get(`/api/dictionary/quick${query}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(calls).toHaveLength(0);
  });
});
