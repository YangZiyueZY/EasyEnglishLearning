import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openPrimaryDb } from '../src/db.ts';
import { hashSessionToken } from '../src/auth/session.ts';
import {
  DictionaryLookupError,
  audioCacheKey,
  audioOrder,
  fetchAudio,
  lookupDictionary,
  lookupOrder,
} from '../src/providers/dictionary.ts';
import { fetchWithTimeout } from '../src/providers/http.ts';
import { asEnv, request, resetDatabase } from './helpers.ts';

const env = asEnv();

const ICIBA_ROUTE = 'www.iciba.com/word';
const BAIDU_ROUTE = 'fanyi.baidu.com/sug';
const YOUDAO_ROUTE = 'dict.youdao.com/jsonapi';
const ICIBA_AUDIO_US = 'https://res.iciba.com/resource/amp3/1/apple-us.mp3';

function primaryDb() {
  return openPrimaryDb(env.DB);
}

// ---------------------------------------------------------------------------
// HTTP mock helpers (tests run in the same isolate as the worker, so
// vi.stubGlobal('fetch') intercepts the provider's outbound requests).
// ---------------------------------------------------------------------------

type Route = {
  match: string;
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>;
};

function requestUrl(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return (input as Request).url;
}

function stubFetch(routes: Route[], calls: string[]): void {
  const handler = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = requestUrl(input);
    calls.push(url);
    const route = routes.find((candidate) => url.includes(candidate.match));
    if (!route) throw new Error(`unexpected fetch: ${url}`);
    return await route.handler(url, init);
  };
  vi.stubGlobal('fetch', handler as unknown as typeof fetch);
}

function textResponse(body: string, status = 200, contentType = 'text/html; charset=utf-8'): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function audioResponse(data: Uint8Array): Response {
  return new Response(data, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
}

/** A syntactically valid MP3 header (ID3 + >= 256 bytes) with deterministic content. */
function makeAudio(seed: number, length = 512): Uint8Array {
  const bytes = new Uint8Array(length);
  bytes[0] = 0x49; // I
  bytes[1] = 0x44; // D
  bytes[2] = 0x33; // 3
  for (let i = 3; i < length; i += 1) bytes[i] = (seed * 37 + i * 13) & 0xff;
  return bytes;
}

async function readR2Bytes(key: string): Promise<Uint8Array | null> {
  const object = await env.STORAGE.get(key);
  if (!object) return null;
  return new Uint8Array(await object.arrayBuffer());
}

async function listAudioKeys(): Promise<string[]> {
  const listed = await env.STORAGE.list({ prefix: 'audio/' });
  return listed.objects.map((object) => object.key).sort();
}

// ---------------------------------------------------------------------------
// Fixtures (compact substitutes for the apps/api HTML/JSON fixtures)
// ---------------------------------------------------------------------------

interface IcibaOptions {
  word?: string;
  missing?: boolean;
  noAudio?: boolean;
}

function icibaHtml(options: IcibaOptions = {}): string {
  const word = options.word ?? 'apple';
  const symbol: Record<string, unknown> = {
    ph_am: 'ˈæpl',
    ph_en: 'ˈæp(ə)l',
    parts: [{ part: 'n.', means: [{ word_mean: '苹果' }] }],
  };
  if (!options.noAudio) {
    symbol.ph_am_mp3 = ICIBA_AUDIO_US;
    symbol.ph_en_mp3 = 'https://res.iciba.com/resource/amp3/1/apple-uk.mp3';
    symbol.ph_tts_mp3 = 'https://res.iciba.com/resource/amp3/1/apple-tts.mp3';
  }
  const wordInfo = options.missing ? null : {
    baesInfo: { word_name: word, symbols: [symbol] },
    bidec: {
      parts: [{
        part_name: 'n.',
        means: [{
          word_mean: '苹果',
          sentences: [{ en: 'An apple a day.', cn: '一天一苹果。' }],
        }],
      }],
    },
  };
  const nextData = { props: { pageProps: { initialReduxState: { word: { wordInfo } } } } };
  return `<!DOCTYPE html><html><head><title>${word}</title></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;
}

function youdaoJson(options: { word?: string; missing?: boolean } = {}): unknown {
  const word = options.word ?? 'apple';
  if (options.missing) return { input: word, meta: {} };
  return {
    input: word,
    ec: {
      word: [{
        'return-phrase': { l: { i: word } },
        usphone: 'ˈæpl',
        ukphone: 'ˈæp(ə)l',
        trs: [{ tr: [{ l: { i: ['n. 苹果'] } }] }],
      }],
    },
    blng_sents_part: {
      'sentence-pair': [{ sentence: 'An apple a day keeps the doctor away.', 'sentence-translation': '一天一苹果，医生远离我。' }],
    },
  };
}

function baiduJson(word = 'apple'): unknown {
  if (!word) return { errno: 0, data: [] };
  return { errno: 0, data: [{ k: word, v: 'n. 苹果; 苹果公司; 苹果树' }] };
}

function stubMissing(calls: string[]): void {
  stubFetch(
    [
      { match: ICIBA_ROUTE, handler: () => textResponse(icibaHtml({ missing: true })) },
      { match: BAIDU_ROUTE, handler: () => jsonResponse({ errno: 0, data: [] }) },
      { match: YOUDAO_ROUTE, handler: () => jsonResponse(youdaoJson({ missing: true })) },
    ],
    calls,
  );
}

// ---------------------------------------------------------------------------
// D1 seeding helpers
// ---------------------------------------------------------------------------

interface SeedWord {
  headword: string;
  phoneticUs?: string | null;
  phoneticUk?: string | null;
  meaningZh?: string;
  pos?: string | null;
  definitions?: unknown[];
  examples?: unknown[];
  audioUsParam?: string | null;
  audioUkParam?: string | null;
}

async function seedBank(slug: string, words: SeedWord[]): Promise<{ bankId: number; wordIds: number[] }> {
  const now = new Date().toISOString();
  const info = await env.DB.prepare(
    "INSERT INTO banks (slug, title, description, sort_order, kind, created_at) VALUES (?, ?, '', 1, 'official', ?)",
  ).bind(slug, slug, now).run();
  const bankId = Number(info.meta.last_row_id);
  if (words.length === 0) return { bankId, wordIds: [] };
  const db = primaryDb();
  const results = await db.batch(words.map((word, index) => ({
    sql: `INSERT INTO words (
            bank_id, rank, headword, normalized, phonetic_us, phonetic_uk, meaning_zh, pos,
            definitions_json, examples_json, synonyms_json, phrases_json, audio_us_param, audio_uk_param, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', ?, ?, ?)`,
    params: [
      bankId,
      index + 1,
      word.headword,
      word.headword.trim().toLowerCase(),
      word.phoneticUs ?? null,
      word.phoneticUk ?? null,
      word.meaningZh ?? `${word.headword} 的释义`,
      word.pos ?? 'n.',
      JSON.stringify(word.definitions ?? []),
      JSON.stringify(word.examples ?? []),
      word.audioUsParam ?? null,
      word.audioUkParam ?? null,
      now,
    ],
  })));
  return { bankId, wordIds: results.map((result) => Number(result.meta.last_row_id)) };
}

function seedLocalApple(): Promise<{ bankId: number; wordIds: number[] }> {
  return seedBank('local-test', [{
    headword: 'apple',
    phoneticUs: 'ˈæp(ə)l',
    phoneticUk: 'ˈæpl',
    meaningZh: '苹果；苹果树',
    pos: 'n',
    definitions: [
      { pos: 'n', zh: '苹果' },
      { pos: 'n', zh: '苹果树', en: 'a tree bearing apples' },
    ],
    examples: [{ en: 'I ate an apple.', zh: '我吃了一个苹果。' }],
  }]);
}

async function seedUser(username = 'alice'): Promise<{ userId: number; cookie: string }> {
  const now = new Date().toISOString();
  const info = await env.DB.prepare(
    "INSERT INTO users (username, password_hash, timezone, role, created_at) VALUES (?, 'x', 'Asia/Shanghai', 'user', ?)",
  ).bind(username, now).run();
  const userId = Number(info.meta.last_row_id);
  const token = `tok-${username}-${Math.random().toString(36).slice(2)}`;
  await env.DB.prepare(
    'INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).bind(hashSessionToken(token), userId, now, new Date(Date.now() + 7 * 86_400_000).toISOString()).run();
  return { userId, cookie: `ee_session=${token}` };
}

async function seedSettings(
  userId: number,
  settings: { audioSource?: string; explainSource?: string; accent?: string } = {},
): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO user_settings (user_id, current_bank_id, audio_source, explain_source, accent, theme, updated_at) VALUES (?, NULL, ?, ?, ?, 'light', ?)",
  ).bind(
    userId,
    settings.audioSource ?? 'auto',
    settings.explainSource ?? 'auto',
    settings.accent ?? 'us',
    new Date().toISOString(),
  ).run();
}

beforeEach(async () => {
  await resetDatabase();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Source ordering
// ---------------------------------------------------------------------------

describe('source ordering helpers', () => {
  it('puts the requested source first and auto in canonical order', () => {
    expect(lookupOrder('auto')).toEqual(['iciba', 'baidu', 'youdao']);
    expect(lookupOrder('iciba')).toEqual(['iciba', 'baidu', 'youdao']);
    expect(lookupOrder('baidu')).toEqual(['baidu', 'iciba', 'youdao']);
    expect(lookupOrder('youdao')).toEqual(['youdao', 'iciba', 'baidu']);
    expect(audioOrder('auto')).toEqual(['youdao', 'baidu', 'iciba']);
    expect(audioOrder('baidu')).toEqual(['baidu', 'youdao', 'iciba']);
    expect(audioOrder('iciba')).toEqual(['iciba', 'youdao', 'baidu']);
  });

  it('uses the audio/<source>/<accent>/<encoded normalized>.mp3 R2 key shape', () => {
    expect(audioCacheKey('youdao', 'us', 'Apple')).toBe('audio/youdao/us/apple.mp3');
    expect(audioCacheKey('baidu', 'uk', 'Ice Cream')).toBe('audio/baidu/uk/ice%20cream.mp3');
  });
});

// ---------------------------------------------------------------------------
// lookupDictionary
// ---------------------------------------------------------------------------

describe('lookupDictionary', () => {
  it('uses iciba for auto, caches with a 24h TTL, and reuses the cache', async () => {
    const calls: string[] = [];
    stubFetch([{ match: ICIBA_ROUTE, handler: () => textResponse(icibaHtml()) }], calls);

    const result = await lookupDictionary(primaryDb(), 'apple', 'auto', 'us');
    expect(result).toMatchObject({
      word: 'apple',
      phonetic: 'ˈæpl',
      phoneticUs: 'ˈæpl',
      phoneticUk: 'ˈæp(ə)l',
      source: 'iciba',
      requestedSource: 'auto',
      fallback: false,
    });
    expect(result.definitions).toEqual([{ pos: 'n.', zh: '苹果' }]);
    expect(result.examples).toEqual([{ en: 'An apple a day.', zh: '一天一苹果。' }]);
    expect(Number.isFinite(Date.parse(result.fetchedAt))).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(`${ICIBA_ROUTE}?w=apple`);

    const rows = await env.DB.prepare(
      'SELECT cache_key, source, accent, fetched_at, expires_at FROM dictionary_cache',
    ).all<{ cache_key: string; source: string; accent: string; fetched_at: string; expires_at: string }>();
    const list = rows.results;
    expect(list.length).toBeGreaterThanOrEqual(2);
    const sourceRow = list.find((row) => row.cache_key === 'v1:lookup:iciba:us:apple');
    expect(sourceRow).toBeDefined();
    expect(sourceRow?.source).toBe('iciba');
    expect(sourceRow?.accent).toBe('us');
    expect(Date.parse(sourceRow!.expires_at) - Date.parse(sourceRow!.fetched_at)).toBe(24 * 60 * 60 * 1000);
    expect(list.some((row) => row.cache_key === 'v1:req:auto:us:apple')).toBe(true);

    // repeated auto lookup is served from the request cache
    const cached = await lookupDictionary(primaryDb(), 'apple', 'auto', 'us');
    expect(cached).toEqual(result);
    expect(calls).toHaveLength(1);

    // explicit iciba request reuses the per-source cache entry
    const explicit = await lookupDictionary(primaryDb(), 'apple', 'iciba', 'us');
    expect(explicit.source).toBe('iciba');
    expect(explicit.requestedSource).toBe('iciba');
    expect(explicit.fallback).toBe(false);
    expect(calls).toHaveLength(1);

    // accent is part of the cache key (uk gets its own phonetic and fetch)
    const uk = await lookupDictionary(primaryDb(), 'apple', 'auto', 'uk');
    expect(uk.source).toBe('iciba');
    expect(uk.phonetic).toBe('ˈæp(ə)l');
    expect(calls).toHaveLength(2);

    // expired rows are deleted on read and refetched
    await env.DB.prepare("UPDATE dictionary_cache SET expires_at = '2000-01-01T00:00:00.000Z' WHERE cache_key LIKE '%:us:apple'").run();
    const refreshed = await lookupDictionary(primaryDb(), 'apple', 'auto', 'us');
    expect(refreshed.source).toBe('iciba');
    expect(calls).toHaveLength(3);
  });

  it('falls back from a failing primary source to the next online source (auto)', async () => {
    const calls: string[] = [];
    stubFetch(
      [
        { match: ICIBA_ROUTE, handler: () => textResponse('bad gateway', 502) },
        { match: BAIDU_ROUTE, handler: () => jsonResponse(baiduJson()) },
        {
          match: YOUDAO_ROUTE,
          handler: () => {
            throw new Error('youdao should not be reached when baidu succeeds');
          },
        },
      ],
      calls,
    );

    const result = await lookupDictionary(primaryDb(), 'apple', 'auto', 'us');
    expect(result).toMatchObject({
      word: 'apple',
      source: 'baidu',
      requestedSource: 'auto',
      fallback: true,
      phonetic: null,
    });
    expect(result.definitions).toEqual([{ pos: 'n.', zh: '苹果；苹果公司；苹果树' }]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain(ICIBA_ROUTE);
    expect(calls[1]).toContain(BAIDU_ROUTE);

    // fallback result is cached for the same request, so no network on repeat
    const again = await lookupDictionary(primaryDb(), 'apple', 'auto', 'us');
    expect(again.source).toBe('baidu');
    expect(again.fallback).toBe(true);
    expect(again.requestedSource).toBe('auto');
    expect(calls).toHaveLength(2);
  });

  it('tries the requested explicit source first, then falls back to iciba', async () => {
    const calls: string[] = [];
    stubFetch(
      [
        { match: YOUDAO_ROUTE, handler: () => { throw new Error('network down'); } },
        { match: ICIBA_ROUTE, handler: () => textResponse(icibaHtml()) },
        { match: BAIDU_ROUTE, handler: () => { throw new Error('baidu should not be reached'); } },
      ],
      calls,
    );

    const result = await lookupDictionary(primaryDb(), 'apple', 'youdao', 'us');
    expect(result.source).toBe('iciba');
    expect(result.requestedSource).toBe('youdao');
    expect(result.fallback).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain(YOUDAO_ROUTE);
    expect(calls[1]).toContain(ICIBA_ROUTE);
  });

  it('falls back to the local words table when every online source has no entry', async () => {
    await seedLocalApple();
    const calls: string[] = [];
    stubMissing(calls);

    const result = await lookupDictionary(primaryDb(), 'Apple', 'auto', 'uk');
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
    expect(calls.map((url) => (url.includes(ICIBA_ROUTE) ? 'iciba' : url.includes(BAIDU_ROUTE) ? 'baidu' : 'youdao'))).toEqual([
      'iciba',
      'baidu',
      'youdao',
    ]);
    const cacheCount = await env.DB.prepare('SELECT COUNT(*) AS c FROM dictionary_cache').first<{ c: number }>();
    expect(Number(cacheCount?.c ?? -1)).toBe(0);
  });

  it('never throws 5xx on network failures and still returns the local word', async () => {
    await seedLocalApple();
    const calls: string[] = [];
    stubFetch(
      [
        { match: 'www.iciba.com', handler: () => { throw new Error('timeout'); } },
        { match: 'fanyi.baidu.com', handler: () => { throw new Error('ECONNRESET'); } },
        { match: 'dict.youdao.com', handler: () => { throw new Error('ENOTFOUND'); } },
      ],
      calls,
    );

    const result = await lookupDictionary(primaryDb(), 'apple', 'auto', 'us');
    expect(result.source).toBe('local');
    expect(result.requestedSource).toBe('auto');
    expect(result.fallback).toBe(true);
    expect(result.phonetic).toBe('ˈæp(ə)l');
    expect(result.definitions).toHaveLength(2);
    expect(calls).toHaveLength(3);
    const cacheCount = await env.DB.prepare('SELECT COUNT(*) AS c FROM dictionary_cache').first<{ c: number }>();
    expect(Number(cacheCount?.c ?? -1)).toBe(0);
  });

  it('throws DictionaryLookupError with code WORD_NOT_FOUND when nothing is found anywhere', async () => {
    const calls: string[] = [];
    stubMissing(calls);

    const error = await lookupDictionary(primaryDb(), 'zz-not-a-word', 'auto', 'us').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DictionaryLookupError);
    expect((error as DictionaryLookupError).code).toBe('WORD_NOT_FOUND');
    expect(String((error as Error).message)).toContain('WORD_NOT_FOUND');
    expect(calls).toHaveLength(3);

    const before = calls.length;
    const emptyError = await lookupDictionary(primaryDb(), '   ', 'auto', 'us').catch((caught: unknown) => caught);
    expect((emptyError as DictionaryLookupError).code).toBe('WORD_NOT_FOUND');
    expect(calls.length).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// http helper
// ---------------------------------------------------------------------------

describe('http helper', () => {
  it('sends a browser User-Agent, caller headers and an AbortSignal', async () => {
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
    const headers = seen[0]!.init?.headers as Record<string, string>;
    expect(headers['User-Agent']).toContain('Mozilla/5.0');
    expect(headers.Referer).toBe('https://example.test/');
    expect(seen[0]!.init?.signal).toBeInstanceOf(AbortSignal);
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
    await expect(fetchWithTimeout('https://slow.example/', { timeoutMs: 40 })).rejects.toThrow(/aborted by timeout/);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

// ---------------------------------------------------------------------------
// fetchAudio (R2 cache, header validation, source order)
// ---------------------------------------------------------------------------

describe('fetchAudio (R2 cache + source fallback)', () => {
  it('uses youdao for auto, stores the clip in R2, and serves repeats from R2', async () => {
    const word = 'zztestaudioyoudao';
    const us = makeAudio(1, 400);
    const uk = makeAudio(2, 420);
    const calls: string[] = [];
    stubFetch(
      [
        {
          match: 'dict.youdao.com/dictvoice',
          handler: (url) => audioResponse(url.includes('type=1') ? uk : us),
        },
      ],
      calls,
    );

    const result = await fetchAudio(primaryDb(), env.STORAGE, word, 'auto', 'us');
    expect(result).not.toBeNull();
    expect(result?.source).toBe('youdao');
    expect(result?.contentType).toBe('audio/mpeg');
    expect(Array.from(result!.data)).toEqual(Array.from(us));
    expect(calls).toEqual([`https://dict.youdao.com/dictvoice?audio=${word}&type=2`]);
    const cached = await readR2Bytes(`audio/youdao/us/${word}.mp3`);
    expect(cached).not.toBeNull();
    expect(Array.from(cached!)).toEqual(Array.from(us));

    // second call is served from R2 without any network request
    const cachedCall = await fetchAudio(primaryDb(), env.STORAGE, word, 'auto', 'us');
    expect(cachedCall?.source).toBe('youdao');
    expect(Array.from(cachedCall!.data)).toEqual(Array.from(us));
    expect(calls).toHaveLength(1);

    // uk uses type=1 and its own R2 key
    const ukResult = await fetchAudio(primaryDb(), env.STORAGE, word, 'auto', 'uk');
    expect(ukResult?.source).toBe('youdao');
    expect(Array.from(ukResult!.data)).toEqual(Array.from(uk));
    expect(calls).toHaveLength(2);
    expect(calls[1]).toBe(`https://dict.youdao.com/dictvoice?audio=${word}&type=1`);
  });

  it('uses audio_us_param / audio_uk_param from the local words table for youdao', async () => {
    const word = 'zztestaudiotable';
    await seedBank('audio-test', [{ headword: word, audioUsParam: 'zzcustomus', audioUkParam: 'zzcustomuk' }]);
    const calls: string[] = [];
    stubFetch([{ match: 'dict.youdao.com/dictvoice', handler: () => audioResponse(makeAudio(3)) }], calls);

    const us = await fetchAudio(primaryDb(), env.STORAGE, word, 'youdao', 'us');
    expect(us?.source).toBe('youdao');
    expect(calls[0]).toBe('https://dict.youdao.com/dictvoice?audio=zzcustomus&type=2');

    const uk = await fetchAudio(primaryDb(), env.STORAGE, word, 'youdao', 'uk');
    expect(uk?.source).toBe('youdao');
    expect(calls[1]).toBe('https://dict.youdao.com/dictvoice?audio=zzcustomuk&type=1');
  });

  it('falls back to baidu when youdao fails and caches the baidu clip in R2', async () => {
    const word = 'zztestaudiobaidu';
    const baiduMp3 = makeAudio(4, 450);
    const calls: string[] = [];
    stubFetch(
      [
        { match: 'dict.youdao.com/dictvoice', handler: () => textResponse('bad gateway', 502) },
        { match: 'fanyi.baidu.com/gettts', handler: () => audioResponse(baiduMp3) },
        { match: 'www.iciba.com', handler: () => { throw new Error('iciba should not be reached'); } },
      ],
      calls,
    );

    const result = await fetchAudio(primaryDb(), env.STORAGE, word, 'auto', 'us');
    expect(result?.source).toBe('baidu');
    expect(result?.contentType).toBe('audio/mpeg');
    expect(Array.from(result!.data)).toEqual(Array.from(baiduMp3));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('dict.youdao.com/dictvoice');
    expect(calls[1]).toBe(`https://fanyi.baidu.com/gettts?lan=en&text=${word}&spd=3&source=web`);
    expect(await readR2Bytes(`audio/baidu/us/${word}.mp3`)).not.toBeNull();

    // failures are not cached: youdao is retried, baidu is served from R2
    const again = await fetchAudio(primaryDb(), env.STORAGE, word, 'auto', 'us');
    expect(again?.source).toBe('baidu');
    expect(calls).toHaveLength(3);
    expect(calls.filter((url) => url.includes('fanyi.baidu.com/gettts'))).toHaveLength(1);
  });

  it('falls back to iciba by extracting the audio URL from the word page', async () => {
    const word = 'zztestaudioidciba';
    const icibaAudio = makeAudio(5, 460);
    const calls: string[] = [];
    stubFetch(
      [
        { match: 'dict.youdao.com/dictvoice', handler: () => textResponse('err', 500) },
        { match: 'fanyi.baidu.com/gettts', handler: () => textResponse('err', 500) },
        { match: 'www.iciba.com/word', handler: () => textResponse(icibaHtml()) },
        { match: 'res.iciba.com/resource/amp3/1/', handler: () => audioResponse(icibaAudio) },
      ],
      calls,
    );

    const result = await fetchAudio(primaryDb(), env.STORAGE, word, 'auto', 'us');
    expect(result?.source).toBe('iciba');
    expect(Array.from(result!.data)).toEqual(Array.from(icibaAudio));
    expect(calls).toHaveLength(4);
    expect(calls[2]).toContain(`www.iciba.com/word?w=${word}`);
    expect(calls[3]).toBe(ICIBA_AUDIO_US);
    expect(await readR2Bytes(`audio/iciba/us/${word}.mp3`)).not.toBeNull();
  });

  it('honours an explicit source before falling back to others', async () => {
    const word = 'zztestaudioexplicit';
    const calls: string[] = [];
    stubFetch(
      [
        { match: 'fanyi.baidu.com/gettts', handler: () => audioResponse(makeAudio(6)) },
        { match: 'dict.youdao.com', handler: () => { throw new Error('youdao should not be called'); } },
      ],
      calls,
    );

    const result = await fetchAudio(primaryDb(), env.STORAGE, word, 'baidu', 'us');
    expect(result?.source).toBe('baidu');
    expect(calls).toEqual([`https://fanyi.baidu.com/gettts?lan=en&text=${word}&spd=3&source=web`]);
  });

  it('rejects non-audio content types and invalid audio headers, then continues', async () => {
    // youdao returns a 200 HTML page
    const htmlWord = 'zztestaudiocontenttype';
    const calls: string[] = [];
    stubFetch(
      [
        { match: 'dict.youdao.com/dictvoice', handler: () => textResponse('<html><body>blocked</body></html>', 200, 'text/html') },
        { match: 'fanyi.baidu.com/gettts', handler: () => audioResponse(makeAudio(7)) },
      ],
      calls,
    );
    const htmlResult = await fetchAudio(primaryDb(), env.STORAGE, htmlWord, 'auto', 'us');
    expect(htmlResult?.source).toBe('baidu');
    expect(calls).toHaveLength(2);
    expect(await readR2Bytes(`audio/youdao/us/${htmlWord}.mp3`)).toBeNull();

    // youdao returns audio/mpeg but with non-audio bytes (header validation)
    const headerWord = 'zztestaudioheader';
    const headerCalls: string[] = [];
    stubFetch(
      [
        {
          match: 'dict.youdao.com/dictvoice',
          handler: () => new Response(new Uint8Array(300), { status: 200, headers: { 'content-type': 'audio/mpeg' } }),
        },
        { match: 'fanyi.baidu.com/gettts', handler: () => audioResponse(makeAudio(8)) },
      ],
      headerCalls,
    );
    const headerResult = await fetchAudio(primaryDb(), env.STORAGE, headerWord, 'auto', 'us');
    expect(headerResult?.source).toBe('baidu');
    expect(headerCalls).toHaveLength(2);
    expect(await readR2Bytes(`audio/youdao/us/${headerWord}.mp3`)).toBeNull();
    expect(await readR2Bytes(`audio/baidu/us/${headerWord}.mp3`)).not.toBeNull();
  });

  it('returns null when every source fails and for empty words', async () => {
    const word = 'zztestaudiofail';
    const calls: string[] = [];
    stubFetch(
      [
        { match: 'dict.youdao.com', handler: () => { throw new Error('timeout'); } },
        { match: 'fanyi.baidu.com', handler: () => { throw new Error('ECONNRESET'); } },
        { match: 'www.iciba.com', handler: () => { throw new Error('ENOTFOUND'); } },
      ],
      calls,
    );

    const result = await fetchAudio(primaryDb(), env.STORAGE, word, 'auto', 'us');
    expect(result).toBeNull();
    expect(calls).toHaveLength(3);
    expect(await listAudioKeys()).toEqual([]);

    const before = calls.length;
    expect(await fetchAudio(primaryDb(), env.STORAGE, '   ', 'auto', 'us')).toBeNull();
    expect(calls).toHaveLength(before);
  });
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

describe('dictionary routes', () => {
  it('requires auth and validates lookup/audio query parameters before providers', async () => {
    await seedUser('alice');
    const { cookie } = await seedUser('bob');
    stubFetch([], []);

    const anonLookup = await request('/api/dictionary/lookup?word=alpha');
    expect(anonLookup.status).toBe(401);
    expect((await anonLookup.json() as any).error.code).toBe('UNAUTHENTICATED');
    for (const query of [
      '',
      '?word=',
      '?word=%20%20',
      '?word=alpha&source=google',
      '?word=alpha&accent=au',
      `?word=${'a'.repeat(200)}`,
    ]) {
      const res = await request(`/api/dictionary/lookup${query}`, { cookie });
      expect(res.status).toBe(400);
      expect((await res.json() as any).error.code).toBe('VALIDATION_ERROR');
    }

    const anonAudio = await request('/api/dictionary/audio?word=alpha');
    expect(anonAudio.status).toBe(401);
    for (const query of ['', '?word=', '?word=alpha&source=google', '?word=alpha&accent=au']) {
      const res = await request(`/api/dictionary/audio${query}`, { cookie });
      expect(res.status).toBe(400);
      expect((await res.json() as any).error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('looks up via the primary/write session and writes dictionary_cache', async () => {
    const { userId, cookie } = await seedUser('alice');
    const calls: string[] = [];
    stubFetch([{ match: ICIBA_ROUTE, handler: () => textResponse(icibaHtml()) }], calls);

    const res = await request('/api/dictionary/lookup?word=apple', { cookie });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body).toMatchObject({
      word: 'apple',
      phonetic: 'ˈæpl',
      source: 'iciba',
      requestedSource: 'auto',
      fallback: false,
    });
    expect(body.definitions).toEqual([{ pos: 'n.', zh: '苹果' }]);
    // writeDb() marks the request as a write flow, so the D1 bookmark header is returned
    expect(res.headers.get('x-ee-d1-bookmark')).toBeTruthy();
    expect(calls).toHaveLength(1);

    const row = await env.DB.prepare(
      "SELECT cache_key, source, accent FROM dictionary_cache WHERE cache_key = 'v1:lookup:iciba:us:apple'",
    ).first<{ cache_key: string; source: string; accent: string }>();
    expect(row).not.toBeNull();
    expect(row?.source).toBe('iciba');
    const reqRow = await env.DB.prepare(
      "SELECT cache_key FROM dictionary_cache WHERE cache_key = 'v1:req:auto:us:apple'",
    ).first<{ cache_key: string }>();
    expect(reqRow).not.toBeNull();

    // the settings row is created on first use for this user
    const settings = await env.DB.prepare('SELECT audio_source, explain_source, accent FROM user_settings WHERE user_id = ?').bind(userId).first<{ audio_source: string; explain_source: string; accent: string }>();
    expect(settings).toMatchObject({ audio_source: 'auto', explain_source: 'auto', accent: 'us' });

    // repeated lookup is served from the cache without network
    const again = await request('/api/dictionary/lookup?word=apple', { cookie });
    expect(again.status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  it('uses the user explain_source/accent defaults when query params are omitted', async () => {
    const { userId, cookie } = await seedUser('alice');
    await seedSettings(userId, { explainSource: 'baidu', audioSource: 'iciba', accent: 'uk' });
    const calls: string[] = [];
    stubFetch(
      [
        { match: BAIDU_ROUTE, handler: () => jsonResponse(baiduJson()) },
        { match: ICIBA_ROUTE, handler: () => { throw new Error('iciba should not be reached when baidu is the default'); } },
      ],
      calls,
    );

    const res = await request('/api/dictionary/lookup?word=apple', { cookie });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.source).toBe('baidu');
    expect(body.requestedSource).toBe('baidu');
    expect(body.fallback).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(BAIDU_ROUTE);

    // an explicit source + accent override the settings defaults
    const explicitCalls: string[] = [];
    stubFetch([{ match: ICIBA_ROUTE, handler: () => textResponse(icibaHtml()) }], explicitCalls);
    const explicit = await request('/api/dictionary/lookup?word=apple&source=iciba&accent=us', { cookie });
    expect(explicit.status).toBe(200);
    const explicitBody = await explicit.json() as any;
    expect(explicitBody.requestedSource).toBe('iciba');
    expect(explicitBody.phonetic).toBe('ˈæpl');
    expect(explicitCalls[0]).toContain('iciba.com');
  });

  it('falls back to a local word and returns 404 WORD_NOT_FOUND otherwise', async () => {
    const { cookie } = await seedUser('alice');
    await seedLocalApple();
    const calls: string[] = [];
    stubMissing(calls);

    const found = await request('/api/dictionary/lookup?word=Apple', { cookie });
    expect(found.status).toBe(200);
    const body = await found.json() as any;
    expect(body.source).toBe('local');
    expect(body.fallback).toBe(true);
    expect(body.word).toBe('apple');
    expect(body.definitions.length).toBeGreaterThan(0);

    const missing = await request('/api/dictionary/lookup?word=zz-not-a-word', { cookie });
    expect(missing.status).toBe(404);
    expect((await missing.json() as any).error.code).toBe('WORD_NOT_FOUND');
  });

  it('serves audio via R2 cache and supports Range requests', async () => {
    const { cookie } = await seedUser('alice');
    const word = 'alpha';
    const audioBytes = makeAudio(9, 400);
    const calls: string[] = [];
    stubFetch([{ match: 'dict.youdao.com/dictvoice', handler: () => audioResponse(audioBytes) }], calls);

    const full = await request(`/api/dictionary/audio?word=${word}`, { cookie });
    expect(full.status).toBe(200);
    expect(full.headers.get('content-type')).toBe('audio/mpeg');
    expect(full.headers.get('cache-control')).toBe('private, max-age=3600');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(full.headers.get('content-length')).toBe(String(audioBytes.length));
    expect(calls).toEqual([`https://dict.youdao.com/dictvoice?audio=${word}&type=2`]);
    expect(Array.from(new Uint8Array(await full.arrayBuffer()))).toEqual(Array.from(audioBytes));
    expect(await readR2Bytes(`audio/youdao/us/${word}.mp3`)).not.toBeNull();

    // Range requests are served from the cached bytes without touching the network
    const noNetwork: string[] = [];
    stubFetch([], noNetwork);
    const ranged = await request(`/api/dictionary/audio?word=${word}`, {
      cookie,
      headers: { Range: 'bytes=10-19' },
    });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('content-range')).toBe(`bytes 10-19/${audioBytes.length}`);
    expect(ranged.headers.get('content-length')).toBe('10');
    expect(ranged.headers.get('accept-ranges')).toBe('bytes');
    expect(Array.from(new Uint8Array(await ranged.arrayBuffer()))).toEqual(Array.from(audioBytes.slice(10, 20)));
    expect(noNetwork).toHaveLength(0);
  });

  it('serves audio from the Cache API when available, before R2 and providers', async () => {
    const { cookie } = await seedUser('alice');
    const word = 'cacheword';
    const audioBytes = makeAudio(13, 300);
    const cache = (caches as { default?: Cache }).default;
    expect(cache).toBeTruthy();
    const key = `https://example.test/__ee_cache/audio/auto/us/${word}`;
    await cache!.put(
      new Request(key),
      new Response(audioBytes, {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=3600' },
      }),
    );
    const calls: string[] = [];
    stubFetch([], calls);
    expect(await listAudioKeys()).toEqual([]);

    const res = await request(`/api/dictionary/audio?word=${word}`, { cookie });
    expect(res.status).toBe(200);
    expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual(Array.from(audioBytes));
    expect(calls).toHaveLength(0);
  });
  it('handles suffix, open-ended, clipped and unsatisfiable Range headers', async () => {
    const { cookie } = await seedUser('alice');
    const word = 'bravo';
    const audioBytes = makeAudio(10, 400);
    await env.STORAGE.put(`audio/youdao/us/${word}.mp3`, audioBytes, { httpMetadata: { contentType: 'audio/mpeg' } });
    const noNetwork: string[] = [];
    stubFetch([], noNetwork);

    const suffix = await request(`/api/dictionary/audio?word=${word}`, { cookie, headers: { Range: 'bytes=-16' } });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get('content-range')).toBe(`bytes ${400 - 16}-399/400`);
    expect(Array.from(new Uint8Array(await suffix.arrayBuffer()))).toEqual(Array.from(audioBytes.slice(400 - 16)));

    const open = await request(`/api/dictionary/audio?word=${word}`, { cookie, headers: { Range: 'bytes=390-' } });
    expect(open.status).toBe(206);
    expect(open.headers.get('content-range')).toBe('bytes 390-399/400');
    expect((await open.arrayBuffer()).byteLength).toBe(10);

    const clipped = await request(`/api/dictionary/audio?word=${word}`, { cookie, headers: { Range: 'bytes=0-99999' } });
    expect(clipped.status).toBe(206);
    expect(clipped.headers.get('content-range')).toBe('bytes 0-399/400');
    expect((await clipped.arrayBuffer()).byteLength).toBe(400);

    const unsatisfiable = await request(`/api/dictionary/audio?word=${word}`, { cookie, headers: { Range: 'bytes=9999-' } });
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get('content-range')).toBe('bytes */400');
    expect(noNetwork).toHaveLength(0);
  });

  it('falls back across audio sources and encodes the normalized word in the R2 key', async () => {
    const { cookie } = await seedUser('alice');
    const word = 'Ice Cream';
    const baiduAudio = makeAudio(11, 410);
    const calls: string[] = [];
    stubFetch(
      [
        { match: 'dict.youdao.com/dictvoice', handler: () => textResponse('bad gateway', 502) },
        { match: 'fanyi.baidu.com/gettts', handler: () => audioResponse(baiduAudio) },
      ],
      calls,
    );

    const res = await request(`/api/dictionary/audio?word=${encodeURIComponent(word)}`, { cookie });
    expect(res.status).toBe(200);
    expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual(Array.from(baiduAudio));
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe('https://dict.youdao.com/dictvoice?audio=Ice%20Cream&type=2');
    expect(calls[1]).toBe('https://fanyi.baidu.com/gettts?lan=en&text=Ice%20Cream&spd=3&source=web');
    expect(await readR2Bytes('audio/baidu/us/ice%20cream.mp3')).not.toBeNull();
  });

  it('uses the settings audio_source/accent defaults and rejects when nothing is available', async () => {
    const { userId, cookie } = await seedUser('alice');
    await seedSettings(userId, { audioSource: 'baidu', accent: 'uk' });
    const baiduAudio = makeAudio(12, 430);
    const calls: string[] = [];
    stubFetch(
      [
        { match: 'fanyi.baidu.com/gettts', handler: () => audioResponse(baiduAudio) },
        { match: 'dict.youdao.com', handler: () => { throw new Error('youdao should not be called when baidu is the default'); } },
      ],
      calls,
    );
    const ok = await request('/api/dictionary/audio?word=charlie', { cookie });
    expect(ok.status).toBe(200);
    expect(await readR2Bytes('audio/baidu/uk/charlie.mp3')).not.toBeNull();
    expect(calls).toHaveLength(1);

    // every source fails / returns non-audio
    const failCalls: string[] = [];
    stubFetch(
      [
        { match: 'dict.youdao.com', handler: () => textResponse('bad gateway', 502) },
        { match: 'fanyi.baidu.com', handler: () => new Response(new Uint8Array(300), { status: 200, headers: { 'content-type': 'audio/mpeg' } }) },
        { match: 'www.iciba.com', handler: () => textResponse(icibaHtml({ missing: true })) },
      ],
      failCalls,
    );
    const fail = await request('/api/dictionary/audio?word=zztestaudiofail', { cookie });
    expect(fail.status).toBe(404);
    expect((await fail.json() as any).error.code).toBe('AUDIO_UNAVAILABLE');
    expect(failCalls).toHaveLength(3);
  });
});
