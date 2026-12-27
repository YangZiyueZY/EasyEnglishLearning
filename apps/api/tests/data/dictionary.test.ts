import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, type DB } from '../../src/db/client.ts';
import {
  DictionaryLookupError,
  audioOrder,
  buildLxznjyAudioUrl,
  lookupDictionary,
  lookupOrder,
} from '../../src/providers/dictionary.ts';
import { fetchWithTimeout } from '../../src/providers/http.ts';
import {
  jsonResponse,
  readFixtureJson,
  readFixtureText,
  requestUrl,
  textResponse,
} from './helpers/fixtures.ts';

type Route = {
  match: string;
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>;
};

let db: DB;

beforeEach(() => {
  db = initDb(':memory:');
});

afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubFetch(routes: Route[], calls: string[]): void {
  const handler = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    calls.push(url);
    const route = routes.find((r) => url.includes(r.match));
    if (!route) throw new Error(`unexpected fetch: ${url}`);
    return route.handler(url, init);
  };
  vi.stubGlobal('fetch', handler as unknown as typeof fetch);
}

interface LocalSeed {
  headword?: string;
  normalized?: string;
  phoneticUs?: string | null;
  phoneticUk?: string | null;
  meaningZh?: string;
  pos?: string | null;
  definitions?: unknown[];
  examples?: unknown[];
}

function seedLocalWord(overrides: LocalSeed = {}): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO banks (slug, title, description, sort_order, created_at)
     VALUES ('local-test', 'Local Test', '', 1, ?)`,
  ).run(now);
  const bank = db.prepare("SELECT id FROM banks WHERE slug = 'local-test'").get() as { id: number };
  const row = {
    headword: 'apple',
    normalized: 'apple',
    phoneticUs: 'ˈæp(ə)l',
    phoneticUk: 'ˈæpl',
    meaningZh: '苹果；苹果树',
    pos: 'n',
    definitions: [
      { pos: 'n', zh: '苹果' },
      { pos: 'n', zh: '苹果树', en: 'a tree bearing apples' },
    ],
    examples: [{ en: 'I ate an apple.', zh: '我吃了一个苹果。' }],
    ...overrides,
  };
  db.prepare(
    `INSERT INTO words (
       bank_id, rank, headword, normalized, phonetic_us, phonetic_uk, meaning_zh, pos,
       definitions_json, examples_json, synonyms_json, phrases_json, created_at
     ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', ?)`,
  ).run(
    bank.id,
    row.headword,
    row.normalized,
    row.phoneticUs,
    row.phoneticUk,
    row.meaningZh,
    row.pos,
    JSON.stringify(row.definitions),
    JSON.stringify(row.examples),
    now,
  );
}

const ICiba_ROUTE = 'www.iciba.com/word';
const YOUDAO_ROUTE = 'dict.youdao.com/jsonapi';
const BAIDU_ROUTE = 'fanyi.baidu.com/sug';

describe('source ordering helpers', () => {
  it('puts the requested source first and auto in canonical order', () => {
    expect(lookupOrder('auto')).toEqual(['iciba', 'baidu', 'youdao']);
    expect(lookupOrder('iciba')).toEqual(['iciba', 'baidu', 'youdao']);
    expect(lookupOrder('baidu')).toEqual(['baidu', 'iciba', 'youdao']);
    expect(lookupOrder('youdao')).toEqual(['youdao', 'iciba', 'baidu']);
    expect(audioOrder('auto')).toEqual(['lxznjy', 'youdao', 'baidu', 'iciba']);
    expect(audioOrder('lxznjy')).toEqual(['lxznjy', 'youdao', 'baidu', 'iciba']);
    expect(audioOrder('youdao')).toEqual(['youdao', 'lxznjy', 'baidu', 'iciba']);
    expect(audioOrder('baidu')).toEqual(['baidu', 'lxznjy', 'youdao', 'iciba']);
    expect(audioOrder('iciba')).toEqual(['iciba', 'lxznjy', 'youdao', 'baidu']);
  });

  it('builds lxznjy word audio URLs with encoded words', () => {
    const base = 'https://assets-lingxue-words.oss-cn-hangzhou.aliyuncs.com/voices/words/us';
    expect(buildLxznjyAudioUrl('Spanish')).toBe(`${base}/Spanish@1x.mp3`);
    expect(buildLxznjyAudioUrl('upside down?')).toBe(`${base}/upside%20down@1x.mp3`);
    expect(buildLxznjyAudioUrl('Mrs.')).toBe(`${base}/Mrs.@1x.mp3`);
  });
});

describe('lookupDictionary', () => {
  it('uses iciba for auto, caches the result with a 24h TTL, and reuses it', async () => {
    const calls: string[] = [];
    stubFetch(
      [
        {
          match: ICiba_ROUTE,
          handler: () => textResponse(readFixtureText('iciba-apple.html')),
        },
      ],
      calls,
    );

    const result = await lookupDictionary(db, 'apple', 'auto', 'us');
    expect(result).toMatchObject({
      word: 'apple',
      phonetic: 'ˈæpl',
      phoneticUs: 'ˈæpl',
      phoneticUk: 'ˈæpl',
      source: 'iciba',
      requestedSource: 'auto',
      fallback: false,
    });
    expect(result.definitions[0]).toEqual({ pos: 'n.', zh: '苹果' });
    expect(result.examples.length).toBe(4);
    expect(Number.isFinite(Date.parse(result.fetchedAt))).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(`${ICiba_ROUTE}?w=apple`);

    const rows = db.prepare('SELECT * FROM dictionary_cache').all() as Array<{
      cache_key: string;
      source: string;
      accent: string;
      payload_json: string;
      fetched_at: string;
      expires_at: string;
    }>;
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const sourceRow = rows.find((r) => r.cache_key === 'v1:lookup:iciba:us:apple');
    expect(sourceRow).toBeDefined();
    expect(sourceRow?.source).toBe('iciba');
    expect(sourceRow?.accent).toBe('us');
    expect(Date.parse(sourceRow!.expires_at) - Date.parse(sourceRow!.fetched_at)).toBe(
      24 * 60 * 60 * 1000,
    );
    expect(rows.some((r) => r.cache_key === 'v1:req:auto:us:apple')).toBe(true);

    // repeated auto lookup is served from cache
    const cached = await lookupDictionary(db, 'apple', 'auto', 'us');
    expect(cached).toEqual(result);
    expect(calls).toHaveLength(1);

    // explicit iciba request reuses the per-source cache entry
    const explicit = await lookupDictionary(db, 'apple', 'iciba', 'us');
    expect(explicit.source).toBe('iciba');
    expect(explicit.requestedSource).toBe('iciba');
    expect(explicit.fallback).toBe(false);
    expect(calls).toHaveLength(1);

    // accent is part of the cache key
    const uk = await lookupDictionary(db, 'apple', 'auto', 'uk');
    expect(uk.source).toBe('iciba');
    expect(calls).toHaveLength(2);

    // expired cache entries are refetched
    db.prepare("UPDATE dictionary_cache SET expires_at = '2000-01-01T00:00:00.000Z' WHERE cache_key LIKE '%:us:apple'").run();
    const refreshed = await lookupDictionary(db, 'apple', 'auto', 'us');
    expect(refreshed.source).toBe('iciba');
    expect(calls).toHaveLength(3);
  });

  it('falls back from a failing primary source to the next online source (auto)', async () => {
    const calls: string[] = [];
    stubFetch(
      [
        { match: ICiba_ROUTE, handler: () => textResponse('bad gateway', 502) },
        {
          match: BAIDU_ROUTE,
          handler: () => jsonResponse(readFixtureJson('baidu-apple.json')),
        },
        {
          match: YOUDAO_ROUTE,
          handler: () => {
            throw new Error('youdao should not be reached when baidu succeeds');
          },
        },
      ],
      calls,
    );

    const result = await lookupDictionary(db, 'apple', 'auto', 'us');
    expect(result).toMatchObject({
      word: 'apple',
      source: 'baidu',
      requestedSource: 'auto',
      fallback: true,
      phonetic: null,
    });
    expect(result.definitions).toEqual([{ pos: 'n.', zh: '苹果；苹果公司；苹果树' }]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain(ICiba_ROUTE);
    expect(calls[1]).toContain(BAIDU_ROUTE);

    // fallback result is cached for the same request, so no network on repeat
    const again = await lookupDictionary(db, 'apple', 'auto', 'us');
    expect(again.source).toBe('baidu');
    expect(again.fallback).toBe(true);
    expect(again.requestedSource).toBe('auto');
    expect(calls).toHaveLength(2);
  });

  it('tries the requested explicit source first, then falls back to iciba', async () => {
    const calls: string[] = [];
    stubFetch(
      [
        {
          match: YOUDAO_ROUTE,
          handler: () => {
            throw new Error('network down');
          },
        },
        {
          match: ICiba_ROUTE,
          handler: () => textResponse(readFixtureText('iciba-apple.html')),
        },
        {
          match: BAIDU_ROUTE,
          handler: () => {
            throw new Error('baidu should not be reached when iciba succeeds');
          },
        },
      ],
      calls,
    );

    const result = await lookupDictionary(db, 'apple', 'youdao', 'us');
    expect(result.source).toBe('iciba');
    expect(result.requestedSource).toBe('youdao');
    expect(result.fallback).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain(YOUDAO_ROUTE);
    expect(calls[1]).toContain(ICiba_ROUTE);
  });

  it('falls back to the local words table when every online source has no entry', async () => {
    seedLocalWord();
    const calls: string[] = [];
    stubFetch(
      [
        { match: ICiba_ROUTE, handler: () => textResponse(readFixtureText('iciba-missing.html')) },
        { match: BAIDU_ROUTE, handler: () => jsonResponse({ errno: 0, data: [] }) },
        {
          match: YOUDAO_ROUTE,
          handler: () => jsonResponse(readFixtureJson('youdao-missing.json')),
        },
      ],
      calls,
    );

    const result = await lookupDictionary(db, 'Apple', 'auto', 'uk');
    expect(result).toMatchObject({
      word: 'apple',
      source: 'local',
      requestedSource: 'auto',
      fallback: true,
      phonetic: 'ˈæpl',
      phoneticUs: 'ˈæp(ə)l',
      phoneticUk: 'ˈæpl',
    });
    expect(result.definitions).toEqual([
      { pos: 'n', zh: '苹果' },
      { pos: 'n', zh: '苹果树', en: 'a tree bearing apples' },
    ]);
    expect(result.examples).toEqual([{ en: 'I ate an apple.', zh: '我吃了一个苹果。' }]);
    expect(calls.map((u) => (u.includes(ICiba_ROUTE) ? 'iciba' : u.includes(BAIDU_ROUTE) ? 'baidu' : 'youdao'))).toEqual([
      'iciba',
      'baidu',
      'youdao',
    ]);
    const cacheCount = (db.prepare('SELECT COUNT(*) AS c FROM dictionary_cache').get() as { c: number }).c;
    expect(cacheCount).toBe(0);
  });

  it('never throws 5xx on network failures and still returns the local word', async () => {
    seedLocalWord();
    const calls: string[] = [];
    stubFetch(
      [
        {
          match: 'www.iciba.com',
          handler: () => {
            throw new Error('timeout');
          },
        },
        {
          match: 'fanyi.baidu.com',
          handler: () => {
            throw new Error('ECONNRESET');
          },
        },
        {
          match: 'dict.youdao.com',
          handler: () => {
            throw new Error('ENOTFOUND');
          },
        },
      ],
      calls,
    );

    const result = await lookupDictionary(db, 'apple', 'auto', 'us');
    expect(result.source).toBe('local');
    expect(result.requestedSource).toBe('auto');
    expect(result.fallback).toBe(true);
    expect(result.phonetic).toBe('ˈæp(ə)l');
    expect(result.definitions).toHaveLength(2);
    expect(calls).toHaveLength(3);
    const cacheCount = (db.prepare('SELECT COUNT(*) AS c FROM dictionary_cache').get() as { c: number }).c;
    expect(cacheCount).toBe(0);
  });

  it('throws DictionaryLookupError with code WORD_NOT_FOUND when nothing is found anywhere', async () => {
    const calls: string[] = [];
    stubFetch(
      [
        {
          match: 'www.iciba.com',
          handler: () => textResponse(readFixtureText('iciba-missing.html')),
        },
        { match: 'fanyi.baidu.com', handler: () => jsonResponse({ errno: 0, data: [] }) },
        { match: 'dict.youdao.com', handler: () => jsonResponse(readFixtureJson('youdao-missing.json')) },
      ],
      calls,
    );

    const error = await lookupDictionary(db, 'zz-not-a-word', 'auto', 'us').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DictionaryLookupError);
    expect((error as DictionaryLookupError).code).toBe('WORD_NOT_FOUND');
    expect(String((error as Error).message)).toContain('WORD_NOT_FOUND');
    expect(calls).toHaveLength(3);

    // empty words short-circuit without any request
    const before = calls.length;
    const emptyError = await lookupDictionary(db, '   ', 'auto', 'us').catch((e: unknown) => e);
    expect((emptyError as DictionaryLookupError).code).toBe('WORD_NOT_FOUND');
    expect(calls.length).toBe(before);
  });
});

describe('http helper', () => {
  it('sends a browser User-Agent and caller headers', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      (async (url: unknown, init?: RequestInit) => {
        seen.push({ url: requestUrl(url), init });
        return textResponse('ok');
      }) as unknown as typeof fetch,
    );
    const res = await fetchWithTimeout('https://example.test/page', {
      headers: { Referer: 'https://example.test/' },
    });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    const headers = seen[0].init?.headers as Record<string, string>;
    expect(headers['User-Agent']).toContain('Mozilla/5.0');
    expect(headers.Referer).toBe('https://example.test/');
    expect(seen[0].init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('aborts requests that exceed the timeout', async () => {
    vi.stubGlobal(
      'fetch',
      ((_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted by timeout')));
        })) as unknown as typeof fetch,
    );
    const started = Date.now();
    await expect(fetchWithTimeout('https://slow.example/', { timeoutMs: 40 })).rejects.toThrow(
      /aborted by timeout/,
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
