import { afterEach, describe, expect, it } from 'vitest';
import { authed, call, makeHarness, registerUser, seedBank, seedUserWord, type Harness, type SeedWord } from './helpers.ts';

let harness: Harness | null = null;
const TODAY = '2026-03-01';

async function setup(): Promise<Harness> {
  harness = await makeHarness();
  return harness;
}

afterEach(async () => {
  if (harness) {
    await harness.close();
    harness = null;
  }
});

const SAMPLE_WORDS: SeedWord[] = [
  { headword: 'alpha', phoneticUs: 'ˈælfə', phoneticUk: 'ˈælfə', meaningZh: '阿尔法', pos: 'n.' },
  { headword: 'bravo', phoneticUs: 'ˈbrɑːvoʊ', phoneticUk: 'ˈbrɑːvəʊ', meaningZh: '好极了', pos: 'adj.' },
  { headword: 'charlie', phoneticUs: 'ˈtʃɑːrli', phoneticUk: 'ˈtʃɑːli', meaningZh: '查理', pos: 'n.' },
  { headword: 'delta', phoneticUs: 'ˈdeltə', phoneticUk: 'ˈdeltə', meaningZh: '三角洲', pos: 'n.' },
  { headword: 'echo', phoneticUs: 'ˈekoʊ', phoneticUk: 'ˈekəʊ', meaningZh: '回声', pos: 'n.' },
  { headword: 'foxtrot', phoneticUs: 'ˈfɑːkstrɑːt', phoneticUk: 'ˈfɒkstrɒt', meaningZh: '狐步舞', pos: 'n.' },
];

describe('print data', () => {
  it('lists words first heard on the given day (learning or learned) by first_heard_at then id, scoped to the user', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', title: '核心词库', description: 'desc', words: SAMPLE_WORDS });
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bob');
    const api = authed(h, alice.cookie);
    const ids = bank.wordIds;
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[0]!, status: 'learning', learnedOn: TODAY, firstHeardAt: '2026-03-01T05:00:00.000Z' });
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[1]!, status: 'learned', learnedOn: TODAY, firstHeardAt: '2026-03-01T03:00:00.000Z', learnedAt: '2026-03-01T06:00:00.000Z' });
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[2]!, status: 'learned', learnedOn: '2026-02-28', firstHeardAt: '2026-02-28T04:00:00.000Z', learnedAt: '2026-02-28T04:10:00.000Z' });
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[3]!, status: 'known' });
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[4]!, status: 'learning', learnedOn: TODAY, firstHeardAt: '2026-03-01T03:00:00.000Z' });
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[5]!, status: 'learned', learnedOn: '2026-02-27', firstHeardAt: '2026-02-27T04:00:00.000Z', learnedAt: '2026-02-27T04:10:00.000Z' });
    // Bob also heard one word today (the same word id as Alice's day-2 word) - must remain private.
    seedUserWord(h, { userId: bob.userId, bankId: bank.bankId, wordId: ids[2]!, status: 'learned', learnedOn: TODAY, firstHeardAt: '2026-03-01T04:00:00.000Z', learnedAt: '2026-03-01T05:00:00.000Z' });

    const res = await api.get(`/api/print/daily?bankId=${bank.bankId}&date=${TODAY}`);
    expect(res.status).toBe(200);
    expect(res.body.bank).toEqual({
      id: bank.bankId, slug: 'core', title: '核心词库', description: 'desc', wordCount: 6,
      kind: 'official', ownerUserId: null, version: null,
    });
    expect(res.body.date).toBe(TODAY);
    expect(res.body.count).toBe(3);
    expect(res.body.words.map((w: { id: number }) => w.id)).toEqual([ids[1], ids[4], ids[0]]);
    expect(res.body.words[0]).toEqual({
      id: ids[1], headword: 'bravo', phoneticUs: 'ˈbrɑːvoʊ', phoneticUk: 'ˈbrɑːvəʊ', meaningZh: '好极了', pos: 'adj.',
    });

    const otherDay = await api.get(`/api/print/daily?bankId=${bank.bankId}&date=2026-02-28`);
    expect(otherDay.body.count).toBe(1);
    expect(otherDay.body.words.map((w: { id: number }) => w.id)).toEqual([ids[2]]);
    const thirdDay = await api.get(`/api/print/daily?bankId=${bank.bankId}&date=2026-02-27`);
    expect(thirdDay.body.words.map((w: { id: number }) => w.id)).toEqual([ids[5]]);
    const emptyDay = await api.get(`/api/print/daily?bankId=${bank.bankId}&date=2026-02-26`);
    expect(emptyDay.status).toBe(200);
    expect(emptyDay.body.count).toBe(0);
    expect(emptyDay.body.words).toEqual([]);

    // Bob only sees his own record.
    const bobApi = authed(h, bob.cookie);
    const bobToday = await bobApi.get(`/api/print/daily?bankId=${bank.bankId}&date=${TODAY}`);
    expect(bobToday.body.count).toBe(1);
    expect(bobToday.body.words.map((w: { id: number }) => w.id)).toEqual([ids[2]]);
    const bobOther = await bobApi.get(`/api/print/daily?bankId=${bank.bankId}&date=2026-02-28`);
    expect(bobOther.body.count).toBe(0);

    const anon = await call(h, 'GET', `/api/print/daily?bankId=${bank.bankId}&date=${TODAY}`);
    expect(anon.status).toBe(401);
    expect(anon.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('validates date/bank parameters and serves PDF or reports PDF_UNAVAILABLE', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', title: '核心词库', words: SAMPLE_WORDS.slice(0, 3) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);

    const noWords = await api.get(`/api/print/pdf?bankId=${bank.bankId}&date=2026-02-20&ipa=1`);
    expect(noWords.status).toBe(409);
    expect(noWords.body.error.code).toBe('NO_WORDS_TO_PRINT');

    for (const query of [
      `bankId=${bank.bankId}&date=2026-3-1`,
      `bankId=${bank.bankId}&date=2026-02-30`,
      `bankId=${bank.bankId}`,
      `date=2026-03-01`,
      `bankId=abc&date=2026-03-01`,
      `bankId=${bank.bankId}&date=2026-03-01&ipa=2`,
      `bankId=${bank.bankId}&date=2026-03-01&accent=au`,
      `bankId=${bank.bankId}&date=2026-03-01&accent=`,
    ]) {
      const res = await api.get(`/api/print/daily?${query}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    for (const accent of ['au', 'US', '']) {
      for (const method of ['get', 'post'] as const) {
        const res = method === 'get'
          ? await api.get(`/api/print/pdf?bankId=${bank.bankId}&date=2026-02-20&ipa=1&accent=${accent}`)
          : await api.post(`/api/print/pdf?bankId=${bank.bankId}&date=2026-02-20&ipa=1&accent=${accent}`, {});
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
    }
    const usDaily = await api.get(`/api/print/daily?bankId=${bank.bankId}&date=2026-02-20&accent=us`);
    expect(usDaily.status).toBe(200);
    expect(usDaily.body.count).toBe(0);
    const missingBank = await api.get('/api/print/daily?bankId=99999&date=2026-03-01');
    expect(missingBank.status).toBe(404);
    expect(missingBank.body.error.code).toBe('BANK_NOT_FOUND');

    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, status: 'learned', learnedOn: TODAY, firstHeardAt: '2026-03-01T04:00:00.000Z' });
    const pdf = await api.get(`/api/print/pdf?bankId=${bank.bankId}&date=${TODAY}&ipa=1&accent=uk`);
    if (pdf.status === 200) {
      expect(String(pdf.res.headers['content-type'])).toContain('application/pdf');
      expect(String(pdf.res.headers['content-disposition'])).toContain(`filename="words-${TODAY}.pdf"`);
      expect(pdf.res.rawPayload.subarray(0, 4).toString('latin1')).toBe('%PDF');
    } else {
      expect(pdf.status).toBe(503);
      expect(pdf.body.error.code).toBe('PDF_UNAVAILABLE');
    }
    const pdfUs = await api.get(`/api/print/pdf?bankId=${bank.bankId}&date=${TODAY}&ipa=1&accent=us`);
    expect([200, 503]).toContain(pdfUs.status);
    if (pdfUs.status === 200) {
      expect(pdfUs.res.rawPayload.subarray(0, 4).toString('latin1')).toBe('%PDF');
    } else {
      expect(pdfUs.body.error.code).toBe('PDF_UNAVAILABLE');
    }
    const pdfPost = await api.post(`/api/print/pdf?bankId=${bank.bankId}&date=${TODAY}&ipa=1&accent=us`, {});
    expect([200, 503]).toContain(pdfPost.status);
    if (pdfPost.status === 200) {
      expect(String(pdfPost.res.headers['content-type'])).toContain('application/pdf');
      expect(pdfPost.res.rawPayload.subarray(0, 4).toString('latin1')).toBe('%PDF');
    } else {
      expect(pdfPost.body.error.code).toBe('PDF_UNAVAILABLE');
    }
    const anonPdf = await call(h, 'GET', `/api/print/pdf?bankId=${bank.bankId}&date=${TODAY}&ipa=1`);
    expect(anonPdf.status).toBe(401);
  }, 120_000);
});

describe('dictionary and audio routes, unknown API paths', () => {
  it('validates lookup and audio query parameters before hitting providers', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: SAMPLE_WORDS.slice(0, 1) });
    expect(bank.bankId).toBeGreaterThan(0);
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);

    const anonLookup = await call(h, 'GET', '/api/dictionary/lookup?word=alpha');
    expect(anonLookup.status).toBe(401);
    expect(anonLookup.body.error.code).toBe('UNAUTHENTICATED');
    for (const query of [
      '',
      '?word=',
      '?word=%20%20',
      '?word=alpha&source=google',
      '?word=alpha&accent=au',
      `?word=${'a'.repeat(200)}`,
    ]) {
      const res = await api.get(`/api/dictionary/lookup${query}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }

    const anonAudio = await call(h, 'GET', '/api/dictionary/audio?word=alpha');
    expect(anonAudio.status).toBe(401);
    for (const query of ['', '?word=', '?word=alpha&source=google', '?word=alpha&accent=au']) {
      const res = await api.get(`/api/dictionary/audio${query}`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('returns JSON 404 for unknown API routes and enforces CSRF first on non-GET', async () => {
    const h = await setup();
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const missing = await api.get('/api/does-not-exist');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');
    const postNoHeader = await call(h, 'POST', '/api/does-not-exist', { cookie: user.cookie, body: {}, csrf: false });
    expect(postNoHeader.status).toBe(403);
    expect(postNoHeader.body.error.code).toBe('CSRF_HEADER_MISSING');
    const post = await call(h, 'POST', '/api/does-not-exist', { cookie: user.cookie, body: {} });
    expect(post.status).toBe(404);
    expect(post.body.error.code).toBe('NOT_FOUND');
  });
});
