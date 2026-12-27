import fs from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, type DB } from '../../src/db/client.ts';
import { audioCachePath, buildLxznjyAudioUrl, fetchAudio } from '../../src/providers/dictionary.ts';
import {
  audioResponse,
  readFixtureBuffer,
  readFixtureText,
  requestUrl,
  textResponse,
} from './helpers/fixtures.ts';

type Route = {
  match: string;
  handler: (url: string) => Response | Promise<Response>;
};

const TEST_WORDS = [
  'zztestaudioyoudao',
  'zztestaudiotable',
  'zztestaudiobaidu',
  'zztestaudioidciba',
  'zztestaudiolxznjy',
  'zztestaudiolxznjyfallback',
  'zztestaudioexplicit',
  'zztestaudiofail',
  'zztestaudiohtml',
];
const SOURCES = ['lxznjy', 'youdao', 'baidu', 'iciba'] as const;
const ACCENTS = ['us', 'uk'] as const;

let db: DB;
let youdaoUs: Buffer;
let youdaoUk: Buffer;
let baiduMp3: Buffer;
let icibaUs: Buffer;
let icibaHtml: string;
const ICiba_US_AUDIO_URL =
  'http://res.iciba.com/resource/amp3/1/0/1f/38/1f3870be274f6c49b3e31a0c6728957f.mp3';

function removeCache(word: string): void {
  for (const source of SOURCES) {
    for (const accent of ACCENTS) {
      try {
        fs.rmSync(audioCachePath(source, accent, word), { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

function stubFetch(routes: Route[], calls: string[]): void {
  const handler = async (input: unknown): Promise<Response> => {
    const url = requestUrl(input);
    calls.push(url);
    const route = routes.find((r) => url.includes(r.match));
    if (!route) throw new Error(`unexpected fetch: ${url}`);
    return route.handler(url);
  };
  vi.stubGlobal('fetch', handler as unknown as typeof fetch);
}

function seedLocalAudioWord(word: string, usParam: string, ukParam: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO banks (slug, title, description, sort_order, created_at)
     VALUES ('audio-test', 'Audio Test', '', 1, ?)`,
  ).run(now);
  const bank = db.prepare("SELECT id FROM banks WHERE slug = 'audio-test'").get() as { id: number };
  db.prepare(
    `INSERT INTO words (
       bank_id, rank, headword, normalized, meaning_zh, pos, definitions_json, examples_json,
       synonyms_json, phrases_json, audio_us_param, audio_uk_param, created_at
     ) VALUES (?, 1, ?, ?, '测试', 'n', '[]', '[]', '[]', '[]', ?, ?, ?)`,
  ).run(bank.id, word, word.toLowerCase(), usParam, ukParam, now);
}

beforeAll(() => {
  db = initDb(':memory:');
  youdaoUs = readFixtureBuffer('youdao-apple-us.mp3');
  youdaoUk = readFixtureBuffer('youdao-apple-uk.mp3');
  baiduMp3 = readFixtureBuffer('baidu-apple.mp3');
  icibaUs = readFixtureBuffer('iciba-apple-us.mp3');
  icibaHtml = readFixtureText('iciba-apple.html');
  seedLocalAudioWord('zztestaudiotable', 'zzcustomus', 'zzcustomuk');
});

afterAll(() => {
  db.close();
});

beforeEach(() => {
  for (const word of TEST_WORDS) removeCache(word);
});

afterEach(() => {
  for (const word of TEST_WORDS) removeCache(word);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchAudio', () => {
  it('uses lxznjy word audio first for auto and caches on disk', async () => {
    const word = 'zztestaudiolxznjy';
    const calls: string[] = [];
    stubFetch(
      [
        {
          match: 'assets-lingxue-words.oss-cn-hangzhou.aliyuncs.com',
          handler: () => audioResponse(baiduMp3),
        },
      ],
      calls,
    );

    const result = await fetchAudio(db, word, 'auto', 'us');
    expect(result).not.toBeNull();
    expect(result?.source).toBe('lxznjy');
    expect(result?.contentType).toBe('audio/mpeg');
    expect(result?.data.equals(baiduMp3)).toBe(true);
    expect(calls).toEqual([buildLxznjyAudioUrl(word)]);
    expect(fs.existsSync(audioCachePath('lxznjy', 'us', word))).toBe(true);

    const cached = await fetchAudio(db, word, 'auto', 'us');
    expect(cached?.source).toBe('lxznjy');
    expect(calls).toHaveLength(1);
  });

  it('falls back from lxznjy to youdao when the word audio is unavailable', async () => {
    const word = 'zztestaudiolxznjyfallback';
    const calls: string[] = [];
    stubFetch(
      [
        {
          match: 'assets-lingxue-words.oss-cn-hangzhou.aliyuncs.com',
          handler: () => textResponse('not found', 404, 'application/xml'),
        },
        {
          match: 'dict.youdao.com/dictvoice',
          handler: () => audioResponse(youdaoUs),
        },
      ],
      calls,
    );

    const result = await fetchAudio(db, word, 'auto', 'us');
    expect(result?.source).toBe('youdao');
    expect(result?.data.equals(youdaoUs)).toBe(true);
    expect(calls).toEqual([
      buildLxznjyAudioUrl(word),
      `https://dict.youdao.com/dictvoice?audio=${word}&type=2`,
    ]);
  });

  it('uses the requested youdao source, requests the right accent type, and caches on disk', async () => {
    const word = 'zztestaudioyoudao';
    const calls: string[] = [];
    stubFetch(
      [
        {
          match: 'dict.youdao.com/dictvoice',
          handler: (url) => audioResponse(url.includes('type=1') ? youdaoUk : youdaoUs),
        },
      ],
      calls,
    );

    const result = await fetchAudio(db, word, 'youdao', 'us');
    expect(result).not.toBeNull();
    expect(result?.source).toBe('youdao');
    expect(result?.contentType).toBe('audio/mpeg');
    expect(result?.data.equals(youdaoUs)).toBe(true);
    expect(calls).toEqual([`https://dict.youdao.com/dictvoice?audio=${word}&type=2`]);
    expect(fs.existsSync(audioCachePath('youdao', 'us', word))).toBe(true);

    // second call is served from data/cache/audio without any network request
    const cached = await fetchAudio(db, word, 'youdao', 'us');
    expect(cached?.source).toBe('youdao');
    expect(cached?.data.equals(youdaoUs)).toBe(true);
    expect(calls).toHaveLength(1);

    // uk uses type=1 and its own cache entry
    const uk = await fetchAudio(db, word, 'youdao', 'uk');
    expect(uk?.source).toBe('youdao');
    expect(uk?.data.equals(youdaoUk)).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toBe(`https://dict.youdao.com/dictvoice?audio=${word}&type=1`);
  });

  it('uses audio_us_param / audio_uk_param from the local words table for youdao', async () => {
    const word = 'zztestaudiotable';
    const calls: string[] = [];
    stubFetch(
      [
        {
          match: 'dict.youdao.com/dictvoice',
          handler: () => audioResponse(youdaoUs),
        },
      ],
      calls,
    );

    const us = await fetchAudio(db, word, 'youdao', 'us');
    expect(us?.source).toBe('youdao');
    expect(calls[0]).toBe('https://dict.youdao.com/dictvoice?audio=zzcustomus&type=2');

    const uk = await fetchAudio(db, word, 'youdao', 'uk');
    expect(uk?.source).toBe('youdao');
    expect(calls[1]).toBe('https://dict.youdao.com/dictvoice?audio=zzcustomuk&type=1');
  });

  it('falls back to baidu when youdao fails', async () => {
    const word = 'zztestaudiobaidu';
    const calls: string[] = [];
    stubFetch(
      [
        {
          match: 'assets-lingxue-words.oss-cn-hangzhou.aliyuncs.com',
          handler: () => textResponse('not found', 404, 'application/xml'),
        },
        { match: 'dict.youdao.com/dictvoice', handler: () => textResponse('bad gateway', 502) },
        { match: 'fanyi.baidu.com/gettts', handler: () => audioResponse(baiduMp3) },
        {
          match: 'www.iciba.com',
          handler: () => {
            throw new Error('iciba should not be reached when baidu succeeds');
          },
        },
      ],
      calls,
    );

    const result = await fetchAudio(db, word, 'auto', 'us');
    expect(result).not.toBeNull();
    expect(result?.source).toBe('baidu');
    expect(result?.contentType).toBe('audio/mpeg');
    expect(result?.data.equals(baiduMp3)).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain('assets-lingxue-words.oss-cn-hangzhou.aliyuncs.com');
    expect(calls[1]).toContain('dict.youdao.com/dictvoice');
    expect(calls[2]).toBe(
      `https://fanyi.baidu.com/gettts?lan=en&text=${word}&spd=3&source=web`,
    );
    expect(fs.existsSync(audioCachePath('baidu', 'us', word))).toBe(true);

    // baidu cache hit on repeat: youdao is retried (failures are not cached) but
    // the baidu clip is read from disk instead of being downloaded again
    const again = await fetchAudio(db, word, 'auto', 'us');
    expect(again?.source).toBe('baidu');
    expect(calls).toHaveLength(5);
    expect(calls.filter((u) => u.includes('fanyi.baidu.com/gettts'))).toHaveLength(1);
  });

  it('falls back to iciba by extracting the audio URL from the word page', async () => {
    const word = 'zztestaudioidciba';
    const calls: string[] = [];
    stubFetch(
      [
        {
          match: 'assets-lingxue-words.oss-cn-hangzhou.aliyuncs.com',
          handler: () => textResponse('not found', 404, 'application/xml'),
        },
        { match: 'dict.youdao.com/dictvoice', handler: () => textResponse('err', 500) },
        { match: 'fanyi.baidu.com/gettts', handler: () => textResponse('err', 500) },
        { match: 'www.iciba.com/word', handler: () => textResponse(icibaHtml) },
        { match: 'res.iciba.com/resource/amp3/1/', handler: () => audioResponse(icibaUs) },
      ],
      calls,
    );

    const result = await fetchAudio(db, word, 'auto', 'us');
    expect(result).not.toBeNull();
    expect(result?.source).toBe('iciba');
    expect(result?.data.equals(icibaUs)).toBe(true);
    expect(calls).toHaveLength(5);
    expect(calls[3]).toContain(`www.iciba.com/word?w=${word}`);
    expect(calls[4]).toBe(ICiba_US_AUDIO_URL);
    expect(fs.existsSync(audioCachePath('iciba', 'us', word))).toBe(true);
  });

  it('honours an explicit source before falling back to others', async () => {
    const word = 'zztestaudioexplicit';
    const calls: string[] = [];
    stubFetch(
      [
        { match: 'fanyi.baidu.com/gettts', handler: () => audioResponse(baiduMp3) },
        {
          match: 'dict.youdao.com',
          handler: () => {
            throw new Error('youdao should not be called when baidu is requested');
          },
        },
      ],
      calls,
    );

    const result = await fetchAudio(db, word, 'baidu', 'us');
    expect(result?.source).toBe('baidu');
    expect(calls).toEqual([
      `https://fanyi.baidu.com/gettts?lan=en&text=${word}&spd=3&source=web`,
    ]);
  });

  it('rejects non-audio responses (e.g. HTML error pages) and continues to the next source', async () => {
    const word = 'zztestaudiohtml';
    const calls: string[] = [];
    stubFetch(
      [
        {
          match: 'assets-lingxue-words.oss-cn-hangzhou.aliyuncs.com',
          handler: () => textResponse('<html>missing</html>', 404, 'text/html'),
        },
        {
          match: 'dict.youdao.com/dictvoice',
          handler: () => textResponse('<html><body>blocked</body></html>', 200, 'text/html'),
        },
        { match: 'fanyi.baidu.com/gettts', handler: () => audioResponse(baiduMp3) },
        {
          match: 'www.iciba.com',
          handler: () => {
            throw new Error('iciba should not be reached when baidu succeeds');
          },
        },
      ],
      calls,
    );

    const result = await fetchAudio(db, word, 'auto', 'us');
    expect(result?.source).toBe('baidu');
    expect(calls).toHaveLength(3);
    expect(fs.existsSync(audioCachePath('youdao', 'us', word))).toBe(false);
  });

  it('returns null when every source fails and returns null for empty words', async () => {
    const word = 'zztestaudiofail';
    const calls: string[] = [];
    stubFetch(
      [
        {
          match: 'assets-lingxue-words.oss-cn-hangzhou.aliyuncs.com',
          handler: () => {
            throw new Error('timeout');
          },
        },
        {
          match: 'dict.youdao.com',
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
          match: 'www.iciba.com',
          handler: () => {
            throw new Error('ENOTFOUND');
          },
        },
      ],
      calls,
    );

    const result = await fetchAudio(db, word, 'auto', 'us');
    expect(result).toBeNull();
    expect(calls).toHaveLength(4);
    for (const source of SOURCES) {
      expect(fs.existsSync(audioCachePath(source, 'us', word))).toBe(false);
    }

    const before = calls.length;
    expect(await fetchAudio(db, '   ', 'auto', 'us')).toBeNull();
    expect(calls).toHaveLength(before);
  });
});
