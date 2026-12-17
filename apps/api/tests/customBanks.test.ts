import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applySchema, openDb } from '../src/db/client.ts';
import { buildApp } from '../src/app.ts';
import { setEnrichmentLookup, type EnrichmentResult } from '../src/services/enrichment.ts';
import {
  authed,
  call,
  makeHarness,
  registerUser,
  seedBank,
  seedUserWord,
  type Harness,
  type Method,
  type RegisterResult,
} from './helpers.ts';

const START = '2026-03-01T04:00:00.000Z';

type LookupImpl = (word: string) => EnrichmentResult | null | Promise<EnrichmentResult | null>;

function defaultEnrichment(word: string): EnrichmentResult {
  return {
    phoneticUs: `/${word}/`,
    phoneticUk: `/${word}/`,
    definitions: [{ zh: `${word} 的释义`, pos: 'n.' }],
    examples: [{ en: `This is ${word}.`, zh: `这是 ${word}。` }],
  };
}

let lookupImpl: LookupImpl;
let lookupCalls: string[];
let lookupGate: Promise<void> | null;
let releaseGate: (() => void) | null;
let harnesses: Harness[] = [];

beforeEach(() => {
  lookupImpl = defaultEnrichment;
  lookupCalls = [];
  lookupGate = null;
  releaseGate = null;
  setEnrichmentLookup(async (word: string) => {
    lookupCalls.push(word);
    if (lookupGate) await lookupGate;
    return lookupImpl(word);
  });
});

function unblockLookup(): void {
  const release = releaseGate;
  releaseGate = null;
  lookupGate = null;
  release?.();
}

function blockLookup(): void {
  lookupGate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
}

afterEach(async () => {
  unblockLookup();
  setEnrichmentLookup(null);
  const open = harnesses;
  harnesses = [];
  for (const h of open) await h.close();
});

async function newHarness(): Promise<Harness> {
  const h = await makeHarness();
  harnesses.push(h);
  return h;
}

async function setup(username = 'alice'): Promise<{ h: Harness; user: RegisterResult; api: ReturnType<typeof authed> }> {
  const h = await newHarness();
  const user = await registerUser(h, username);
  return { h, user, api: authed(h, user.cookie) };
}

interface BankApiShape {
  id: number;
  slug: string;
  title: string;
  description: string;
  wordCount: number;
  kind: 'official' | 'custom';
  ownerUserId: number | null;
  version: string | null;
}

async function createBank(
  api: ReturnType<typeof authed>,
  body: Record<string, unknown> = { title: '我的词库' },
): Promise<BankApiShape> {
  const res = await api.post('/api/custom-banks', body);
  expect(res.status).toBe(200);
  return res.body.bank as BankApiShape;
}

function del(h: Harness, cookie: string, url: string) {
  return call(h, 'DELETE', url, { cookie });
}

async function waitFor(condition: () => boolean, timeoutMs = 3000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

function wordRow(h: Harness, id: number): Record<string, any> {
  return h.db.prepare('SELECT * FROM words WHERE id = ?').get(id) as Record<string, any>;
}

function pendingCount(h: Harness, bankId: number): number {
  const row = h.db
    .prepare("SELECT COUNT(*) AS n FROM words WHERE bank_id = ? AND enrichment_status = 'pending'")
    .get(bankId) as { n: number };
  return Number(row.n);
}

function countWords(h: Harness, bankId: number): number {
  const row = h.db.prepare('SELECT COUNT(*) AS n FROM words WHERE bank_id = ?').get(bankId) as { n: number };
  return Number(row.n);
}

function currentBankOf(h: Harness, userId: number): number | null {
  const row = h.db.prepare('SELECT current_bank_id FROM user_settings WHERE user_id = ?').get(userId) as {
    current_bank_id: number | null;
  };
  return row.current_bank_id;
}

function setCurrentBank(h: Harness, userId: number, bankId: number | null): void {
  h.db.prepare('UPDATE user_settings SET current_bank_id = ? WHERE user_id = ?').run(bankId, userId);
}

function seedActiveSession(h: Harness, userId: number, bankId: number, kind: 'learn' | 'review' | 'anti' = 'learn'): void {
  const nowIso = h.now.toISOString();
  h.db
    .prepare(
      `INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, revision, created_at, updated_at)
       VALUES (?, ?, ?, 'screening', 'active', '2026-03-01', 'Asia/Shanghai', 1, ?, ?)`,
    )
    .run(userId, bankId, kind, nowIso, nowIso);
}

function seedWordsRaw(h: Harness, bankId: number, count: number, prefix = 'w'): void {
  const insert = h.db.prepare(
    `INSERT INTO words (bank_id, rank, headword, normalized, meaning_zh, definitions_json, examples_json, enrichment_status, created_at)
     VALUES (?, ?, ?, ?, '', '[]', '[]', 'done', ?)`,
  );
  const tx = h.db.transaction(() => {
    for (let i = 0; i < count; i += 1) {
      const word = `${prefix}${i}`;
      insert.run(bankId, i + 1, word, word, START);
    }
  });
  tx();
}

/** Base-26 letters only (valid headwords) for generating unique test words. */
function letters(n: number, width = 4): string {
  let s = '';
  let value = n;
  for (let i = 0; i < width; i += 1) {
    s = String.fromCharCode(97 + (value % 26)) + s;
    value = Math.floor(value / 26);
  }
  return s;
}

describe('custom banks: auth and ownership', () => {
  it('requires login on every custom-bank endpoint', async () => {
    const { h, api } = await setup();
    blockLookup();
    const bank = await createBank(api);
    await api.post(`/api/custom-banks/${bank.id}/words`, { words: [{ headword: 'apple', meaningZh: '苹果' }] });
    const wordId = (await api.get(`/api/custom-banks/${bank.id}`)).body.words[0].id as number;
    const requests: Array<{ method: Method; url: string; body?: unknown }> = [
      { method: 'POST', url: '/api/custom-banks', body: { title: 'x' } },
      { method: 'GET', url: `/api/custom-banks/${bank.id}` },
      { method: 'PATCH', url: `/api/custom-banks/${bank.id}`, body: { title: 'x' } },
      { method: 'DELETE', url: `/api/custom-banks/${bank.id}` },
      { method: 'POST', url: `/api/custom-banks/${bank.id}/words`, body: { words: ['x'] } },
      { method: 'PATCH', url: `/api/custom-banks/${bank.id}/words/${wordId}`, body: { meaningZh: 'x' } },
      { method: 'DELETE', url: `/api/custom-banks/${bank.id}/words/${wordId}` },
      { method: 'POST', url: `/api/custom-banks/${bank.id}/words/batch-delete`, body: { wordIds: [wordId] } },
      { method: 'POST', url: `/api/custom-banks/${bank.id}/import`, body: { format: 'text', content: 'x' } },
      { method: 'GET', url: `/api/custom-banks/${bank.id}/export` },
      { method: 'POST', url: `/api/custom-banks/${bank.id}/enrich` },
    ];
    for (const req of requests) {
      const res = await call(h, req.method, req.url, req.body === undefined ? {} : { body: req.body });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
    // Owner still works.
    expect((await api.get(`/api/custom-banks/${bank.id}`)).status).toBe(200);
    expect(countWords(h, bank.id)).toBe(1);
  });

  it('returns 404 CUSTOM_BANK_NOT_FOUND for other users, official banks and invalid ids', async () => {
    const { h, api } = await setup();
    const bank = await createBank(api, { title: '私有词库' });
    await api.post(`/api/custom-banks/${bank.id}/words`, { words: [{ headword: 'apple', meaningZh: '苹果' }] });
    const wordId = (await api.get(`/api/custom-banks/${bank.id}`)).body.words[0].id as number;
    const bob = await registerUser(h, 'bob');
    const checks: Array<{ method: Method; url: string; body?: unknown }> = [
      { method: 'GET', url: `/api/custom-banks/${bank.id}` },
      { method: 'PATCH', url: `/api/custom-banks/${bank.id}`, body: { title: 'x' } },
      { method: 'DELETE', url: `/api/custom-banks/${bank.id}` },
      { method: 'POST', url: `/api/custom-banks/${bank.id}/words`, body: { words: ['x'] } },
      { method: 'PATCH', url: `/api/custom-banks/${bank.id}/words/${wordId}`, body: { meaningZh: 'x' } },
      { method: 'DELETE', url: `/api/custom-banks/${bank.id}/words/${wordId}` },
      { method: 'POST', url: `/api/custom-banks/${bank.id}/words/batch-delete`, body: { wordIds: [wordId] } },
      { method: 'POST', url: `/api/custom-banks/${bank.id}/import`, body: { format: 'text', content: 'x' } },
      { method: 'GET', url: `/api/custom-banks/${bank.id}/export` },
      { method: 'POST', url: `/api/custom-banks/${bank.id}/enrich` },
    ];
    for (const req of checks) {
      const res = await call(h, req.method, req.url, req.body === undefined ? { cookie: bob.cookie } : { cookie: bob.cookie, body: req.body });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('CUSTOM_BANK_NOT_FOUND');
    }
    // Owner's bank is untouched.
    expect((await api.get(`/api/custom-banks/${bank.id}`)).body.total).toBe(1);
    // Official banks are not reachable through custom-bank routes.
    const official = seedBank(h, { slug: 'official-x', title: '官方', words: [{ headword: 'apple' }] });
    const officialRes = await api.get(`/api/custom-banks/${official.bankId}`);
    expect(officialRes.status).toBe(404);
    expect(officialRes.body.error.code).toBe('CUSTOM_BANK_NOT_FOUND');
    for (const bad of ['999999', 'abc', '0', '-1']) {
      const res = await api.get(`/api/custom-banks/${bad}`);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('CUSTOM_BANK_NOT_FOUND');
    }
  });
});

describe('custom banks: create / patch / limits', () => {
  it('creates a bank with trimmed title, custom slug and does not switch current bank', async () => {
    const { h, user, api } = await setup();
    seedBank(h, { slug: 'official-a', title: '官方', words: [{ headword: 'alpha' }] });
    setCurrentBank(h, user.userId, 1);
    const res = await api.post('/api/custom-banks', { title: '  我的词库  ', description: '  描述  ' });
    expect(res.status).toBe(200);
    const bank = res.body.bank as BankApiShape;
    expect(bank).toMatchObject({
      title: '我的词库',
      description: '描述',
      wordCount: 0,
      kind: 'custom',
      ownerUserId: user.userId,
      version: null,
    });
    expect(bank.slug).toMatch(/^custom-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(currentBankOf(h, user.userId)).toBe(1);
    // description is optional
    const second = await api.post('/api/custom-banks', { title: '第二个' });
    expect(second.status).toBe(200);
    expect(second.body.bank.description).toBe('');
    expect(second.body.bank.id).not.toBe(bank.id);
    // validation
    expect((await api.post('/api/custom-banks', { title: 'a'.repeat(81) })).status).toBe(400);
    expect((await api.post('/api/custom-banks', { title: '   ' })).status).toBe(400);
    expect((await api.post('/api/custom-banks', { title: 'ok', description: 'd'.repeat(501) })).status).toBe(400);
    expect((await api.post('/api/custom-banks', { title: 'ok', extra: true })).status).toBe(400);
    expect((await api.post('/api/custom-banks', {})).status).toBe(400);
    expect((await api.post('/api/custom-banks', { title: 'a'.repeat(80), description: 'd'.repeat(500) })).status).toBe(200);
  });

  it('enforces the per-user limit of 50 custom banks', async () => {
    const { h, user, api } = await setup();
    const insert = h.db.prepare(
      "INSERT INTO banks (slug, title, description, sort_order, kind, owner_user_id, created_at) VALUES (?, ?, '', 0, 'custom', ?, ?)",
    );
    for (let i = 0; i < 49; i += 1) insert.run(`custom-raw-${i}`, `raw ${i}`, user.userId, START);
    expect((await api.post('/api/custom-banks', { title: '第 50 个' })).status).toBe(200);
    const rejected = await api.post('/api/custom-banks', { title: '第 51 个' });
    expect(rejected.status).toBe(422);
    expect(rejected.body.error.code).toBe('CUSTOM_BANK_LIMIT');
    // Limit is per user.
    const bob = await registerUser(h, 'bob');
    expect((await authed(h, bob.cookie).post('/api/custom-banks', { title: 'bob 的词库' })).status).toBe(200);
  });

  it('patches title and description with validation', async () => {
    const { api } = await setup();
    const bank = await createBank(api);
    const res = await api.patch(`/api/custom-banks/${bank.id}`, { title: ' 新标题 ', description: ' 新描述 ' });
    expect(res.status).toBe(200);
    expect(res.body.bank).toMatchObject({ id: bank.id, title: '新标题', description: '新描述', wordCount: 0, kind: 'custom' });
    expect((await api.patch(`/api/custom-banks/${bank.id}`, { title: '' })).status).toBe(400);
    expect((await api.patch(`/api/custom-banks/${bank.id}`, { title: 'a'.repeat(81) })).status).toBe(400);
    expect((await api.patch(`/api/custom-banks/${bank.id}`, { description: 'd'.repeat(501) })).status).toBe(400);
    expect((await api.patch(`/api/custom-banks/${bank.id}`, { unknown: true })).status).toBe(400);
    const unchanged = await api.patch(`/api/custom-banks/${bank.id}`, {});
    expect(unchanged.status).toBe(200);
    expect(unchanged.body.bank.title).toBe('新标题');
  });
});

describe('custom banks: adding words and enrichment', () => {
  it('adds words with dedupe, invalid reporting, user meanings and background enrichment', async () => {
    const { h, api } = await setup();
    const bank = await createBank(api);
    blockLookup();
    const res = await api.post(`/api/custom-banks/${bank.id}/words`, {
      words: [
        'Apple',
        'apple',
        'hello world',
        'banana',
        { headword: 'cherry', meaningZh: '樱桃', phoneticUs: '/ˈtʃeri/', phoneticUk: '/ˈtʃeri/', pos: 'n.' },
        { headword: 'date', phoneticUk: '/deɪt/' },
        { headword: 'egg', meaningZh: 123 },
        42,
        '',
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      added: 4,
      skipped: 1,
      pendingEnrichment: 3,
      invalid: [
        { value: 'hello world', reason: '不是有效的英文单词' },
        { value: 'egg', reason: '格式不正确' },
        { value: '42', reason: '格式不正确' },
        { value: '', reason: '不是有效的英文单词' },
      ],
    });

    const detail = await api.get(`/api/custom-banks/${bank.id}`);
    expect(detail.body.total).toBe(4);
    expect(detail.body.pendingEnrichment).toBe(3);
    expect(detail.body.words.map((w: any) => w.headword)).toEqual(['Apple', 'banana', 'cherry', 'date']);
    expect(detail.body.words.map((w: any) => w.normalized)).toEqual(['apple', 'banana', 'cherry', 'date']);
    expect(detail.body.words.map((w: any) => w.enrichmentStatus)).toEqual(['pending', 'pending', 'done', 'pending']);
    expect(Object.keys(detail.body.words[0]).sort()).toEqual([
      'createdAt',
      'enrichmentStatus',
      'headword',
      'id',
      'meaningZh',
      'normalized',
      'phoneticUk',
      'phoneticUs',
      'pos',
    ]);
    const cherry = detail.body.words[2];
    expect(cherry).toMatchObject({
      meaningZh: '樱桃',
      phoneticUs: '/ˈtʃeri/',
      phoneticUk: '/ˈtʃeri/',
      pos: 'n.',
    });
    const cherryRow = wordRow(h, cherry.id);
    expect(JSON.parse(cherryRow.definitions_json)).toEqual([{ zh: '樱桃', pos: 'n.' }]);
    expect(cherryRow.enriched_at).toBe(h.now.toISOString());
    const date = detail.body.words[3];
    expect(date).toMatchObject({ phoneticUs: null, phoneticUk: '/deɪt/' });
    expect(wordRow(h, date.id).enriched_at).toBeNull();

    // Background worker is blocked on the gate; it has picked up only the pending words.
    await waitFor(() => lookupCalls.length === 3, 1000, 'initial lookups to start');
    expect(lookupCalls.slice().sort()).toEqual(['Apple', 'banana', 'date']);
    expect(cherryRow.enrichment_status).toBe('done');

    unblockLookup();
    await waitFor(() => pendingCount(h, bank.id) === 0, 3000, 'enrichment to finish');
    const apple = detail.body.words[0];
    const appleRow = wordRow(h, apple.id);
    expect(appleRow).toMatchObject({
      headword: 'Apple',
      normalized: 'apple',
      phonetic_us: '/Apple/',
      phonetic_uk: '/Apple/',
      meaning_zh: 'Apple 的释义',
      pos: 'n.',
      enrichment_status: 'done',
    });
    expect(appleRow.enriched_at).toBe(h.now.toISOString());
    expect(JSON.parse(appleRow.definitions_json)).toEqual([{ zh: 'Apple 的释义', pos: 'n.' }]);
    expect(JSON.parse(appleRow.examples_json)).toEqual([{ en: 'This is Apple.', zh: '这是 Apple。' }]);
    const dateRow = wordRow(h, date.id);
    expect(dateRow).toMatchObject({ meaning_zh: 'date 的释义', enrichment_status: 'done', phonetic_us: '/date/' });
    expect(lookupCalls).not.toContain('cherry');
    const after = await api.get(`/api/custom-banks/${bank.id}`);
    expect(after.body.pendingEnrichment).toBe(0);
    expect(after.body.words.every((w: any) => w.enrichmentStatus === 'done')).toBe(true);

    // A second add skips existing normalized words and only adds the new one.
    const duplicate = await api.post(`/api/custom-banks/${bank.id}/words`, { words: ['apple', 'kiwi'] });
    expect(duplicate.status).toBe(200);
    expect(duplicate.body).toMatchObject({ added: 1, skipped: 1 });
    await waitFor(() => wordRow(h, (after.body.words.at(-1).id as number) + 1).enrichment_status === 'done', 3000, 'kiwi enrichment');
    expect((await api.get(`/api/custom-banks/${bank.id}`)).body.total).toBe(5);
  });

  it('rejects more than 2000 words in one add batch', async () => {
    const { h, api } = await setup();
    const bank = await createBank(api);
    blockLookup();
    const tooMany = Array.from({ length: 2001 }, (_, i) => `w${letters(i)}`);
    const rejected = await api.post(`/api/custom-banks/${bank.id}/words`, { words: tooMany });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.code).toBe('VALIDATION_ERROR');
    expect(countWords(h, bank.id)).toBe(0);
    const ok = await api.post(`/api/custom-banks/${bank.id}/words`, { words: tooMany.slice(0, 2000) });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ added: 2000, skipped: 0, invalid: [] });
    expect(countWords(h, bank.id)).toBe(2000);
  });

  it('rejects additions that would exceed 20000 words without partial inserts', async () => {
    const { h, api } = await setup();
    const bank = await createBank(api);
    seedWordsRaw(h, bank.id, 19999);
    const over = await api.post(`/api/custom-banks/${bank.id}/words`, { words: ['newone', 'newtwo'] });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('CUSTOM_BANK_WORD_LIMIT');
    expect(countWords(h, bank.id)).toBe(19999);
    const one = await api.post(`/api/custom-banks/${bank.id}/words`, { words: ['newone'] });
    expect(one.status).toBe(200);
    expect(one.body.added).toBe(1);
    expect(countWords(h, bank.id)).toBe(20000);
    // Duplicates never trip the limit.
    const dup = await api.post(`/api/custom-banks/${bank.id}/words`, { words: ['newone'] });
    expect(dup.status).toBe(200);
    expect(dup.body).toMatchObject({ added: 0, skipped: 1 });
    const more = await api.post(`/api/custom-banks/${bank.id}/words`, { words: ['another'] });
    expect(more.status).toBe(422);
    expect(more.body.error.code).toBe('CUSTOM_BANK_WORD_LIMIT');
  });
});

describe('custom banks: reading, searching and editing words', () => {
  it('returns paginated/searchable words with totals and pending counts', async () => {
    const { h, api } = await setup();
    const bank = await createBank(api);
    blockLookup();
    const add = await api.post(`/api/custom-banks/${bank.id}/words`, {
      words: [
        { headword: 'apple', meaningZh: '苹果', pos: 'n.' },
        { headword: 'application', meaningZh: '应用' },
        { headword: 'banana', meaningZh: '香蕉' },
        { headword: 'cherry', meaningZh: '樱桃' },
        { headword: 'grape', meaningZh: '葡萄' },
      ],
    });
    expect(add.status).toBe(200);
    const page1 = await api.get(`/api/custom-banks/${bank.id}?limit=2`);
    expect(page1.body.total).toBe(5);
    expect(page1.body.filteredTotal).toBe(5);
    expect(page1.body.pendingEnrichment).toBe(0);
    expect(page1.body.bank).toMatchObject({ id: bank.id, wordCount: 5, kind: 'custom', title: '我的词库' });
    expect(page1.body.words.map((w: any) => w.headword)).toEqual(['apple', 'application']);
    const page2 = await api.get(`/api/custom-banks/${bank.id}?limit=2&offset=2`);
    expect(page2.body.words.map((w: any) => w.headword)).toEqual(['banana', 'cherry']);
    const page3 = await api.get(`/api/custom-banks/${bank.id}?limit=2&offset=4`);
    expect(page3.body.words.map((w: any) => w.headword)).toEqual(['grape']);
    const searchHeadword = await api.get(`/api/custom-banks/${bank.id}?q=app`);
    expect(searchHeadword.body.total).toBe(5);
    expect(searchHeadword.body.filteredTotal).toBe(2);
    expect(searchHeadword.body.words.map((w: any) => w.headword)).toEqual(['apple', 'application']);
    const searchMeaning = await api.get(`/api/custom-banks/${bank.id}?q=${encodeURIComponent('苹果')}`);
    expect(searchMeaning.body.filteredTotal).toBe(1);
    expect(searchMeaning.body.words[0].headword).toBe('apple');
    const searchUpper = await api.get(`/api/custom-banks/${bank.id}?q=BANANA`);
    expect(searchUpper.body.words.map((w: any) => w.headword)).toEqual(['banana']);
    const searchNone = await api.get(`/api/custom-banks/${bank.id}?q=zzz`);
    expect(searchNone.body).toMatchObject({ total: 5, filteredTotal: 0, words: [] });
    // LIKE wildcards are literal.
    const wildcard = await api.get(`/api/custom-banks/${bank.id}?q=${encodeURIComponent('%')}`);
    expect(wildcard.body.filteredTotal).toBe(0);
    // pendingEnrichment counts only pending words.
    h.db.prepare("UPDATE words SET enrichment_status = 'pending' WHERE bank_id = ? AND headword IN ('apple','banana')").run(bank.id);
    h.db.prepare("UPDATE words SET enrichment_status = 'failed' WHERE bank_id = ? AND headword = 'cherry'").run(bank.id);
    const withPending = await api.get(`/api/custom-banks/${bank.id}`);
    expect(withPending.body.pendingEnrichment).toBe(2);
    // query validation / clamping
    expect((await api.get(`/api/custom-banks/${bank.id}?limit=1000`)).status).toBe(200);
    expect((await api.get(`/api/custom-banks/${bank.id}?limit=0`)).status).toBe(400);
    expect((await api.get(`/api/custom-banks/${bank.id}?limit=abc`)).status).toBe(400);
    expect((await api.get(`/api/custom-banks/${bank.id}?offset=-1`)).status).toBe(400);
  });

  it('edits words, enforces unique normalized headwords and preserves ids', async () => {
    const { h, api } = await setup();
    const bank = await createBank(api);
    blockLookup();
    await api.post(`/api/custom-banks/${bank.id}/words`, {
      words: ['apple', 'banana', { headword: 'cherry', meaningZh: '樱桃' }],
    });
    const detail = await api.get(`/api/custom-banks/${bank.id}`);
    const [apple, banana, cherry] = detail.body.words;
    const edited = await api.patch(`/api/custom-banks/${bank.id}/words/${apple.id}`, {
      meaningZh: ' 苹果 ',
      phoneticUs: '/ˈæpl/',
      phoneticUk: '/ˈæpl/',
      pos: 'n.',
    });
    expect(edited.status).toBe(200);
    expect(edited.body.word).toMatchObject({
      id: apple.id,
      headword: 'apple',
      normalized: 'apple',
      meaningZh: '苹果',
      phoneticUs: '/ˈæpl/',
      phoneticUk: '/ˈæpl/',
      pos: 'n.',
      enrichmentStatus: 'done',
      createdAt: apple.createdAt,
    });
    const row = wordRow(h, apple.id);
    expect(row.enriched_at).toBe(h.now.toISOString());
    expect(JSON.parse(row.definitions_json)).toEqual([{ zh: '苹果', pos: 'n.' }]);
    // Renaming recomputes normalized and keeps the word id (and progress).
    seedUserWord(h, { userId: 1, bankId: bank.id, wordId: apple.id, status: 'learning' });
    const renamed = await api.patch(`/api/custom-banks/${bank.id}/words/${apple.id}`, { headword: '  Appleton  ' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.word).toMatchObject({ id: apple.id, headword: 'Appleton', normalized: 'appleton' });
    expect(h.db.prepare('SELECT 1 AS x FROM user_words WHERE word_id = ?').get(apple.id)).toBeTruthy();
    // Conflict with an existing normalized headword in the same bank.
    const conflict = await api.patch(`/api/custom-banks/${bank.id}/words/${banana.id}`, { headword: 'APPLETON' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('DUPLICATE_WORD');
    expect(wordRow(h, banana.id).headword).toBe('banana');
    // Invalid headword.
    const invalid = await api.patch(`/api/custom-banks/${bank.id}/words/${banana.id}`, { headword: 'two words' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR');
    // Clearing optional fields with null.
    const cleared = await api.patch(`/api/custom-banks/${bank.id}/words/${apple.id}`, { phoneticUs: null, pos: null });
    expect(cleared.body.word).toMatchObject({ phoneticUs: null, pos: null, phoneticUk: '/ˈæpl/' });
    // Unknown word / word from another bank.
    expect((await api.patch(`/api/custom-banks/${bank.id}/words/999999`, { meaningZh: 'x' })).status).toBe(404);
    const otherBank = await createBank(api, { title: '另一个' });
    await api.post(`/api/custom-banks/${otherBank.id}/words`, { words: ['zebra'] });
    const foreignWordId = (await api.get(`/api/custom-banks/${otherBank.id}`)).body.words[0].id as number;
    const foreign = await api.patch(`/api/custom-banks/${bank.id}/words/${foreignWordId}`, { meaningZh: 'x' });
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.code).toBe('WORD_NOT_FOUND');
    expect(countWords(h, bank.id)).toBe(3);
    expect(wordRow(h, cherry.id).meaning_zh).toBe('樱桃');
  });

  it('re-enqueues pending/failed words whose headword changes and never overwrites a user meaning', async () => {
    const { h, api } = await setup();
    const bank = await createBank(api);
    lookupImpl = (word) => (word === 'zebra' ? null : defaultEnrichment(word));
    await api.post(`/api/custom-banks/${bank.id}/words`, { words: ['zebra', 'kiwi'] });
    const detail = await api.get(`/api/custom-banks/${bank.id}`);
    const zebra = detail.body.words.find((w: any) => w.headword === 'zebra');
    const kiwi = detail.body.words.find((w: any) => w.headword === 'kiwi');
    await waitFor(
      () => wordRow(h, zebra.id).enrichment_status === 'failed' && wordRow(h, kiwi.id).enrichment_status === 'done',
      3000,
      'initial enrichment',
    );
    expect((await api.get(`/api/custom-banks/${bank.id}`)).body.pendingEnrichment).toBe(0);
    // Renaming a failed word queues it again and enriches the new headword.
    lookupImpl = (word) => ({ definitions: [{ zh: `${word} 的新释义`, pos: 'n.' }] });
    const renamed = await api.patch(`/api/custom-banks/${bank.id}/words/${zebra.id}`, { headword: 'zebras' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.word).toMatchObject({ headword: 'zebras', enrichmentStatus: 'pending' });
    await waitFor(() => wordRow(h, zebra.id).enrichment_status === 'done', 3000, 'renamed word enrichment');
    expect(wordRow(h, zebra.id).meaning_zh).toBe('zebras 的新释义');
    expect(lookupCalls.filter((w) => w === 'zebras')).toHaveLength(1);
    // A meaning supplied while a lookup is in flight wins and is not overwritten.
    blockLookup();
    await api.post(`/api/custom-banks/${bank.id}/words`, { words: ['mango'] });
    const mango = (await api.get(`/api/custom-banks/${bank.id}?q=mango`)).body.words[0];
    const manual = await api.patch(`/api/custom-banks/${bank.id}/words/${mango.id}`, { meaningZh: '芒果' });
    expect(manual.body.word).toMatchObject({ meaningZh: '芒果', enrichmentStatus: 'done' });
    unblockLookup();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(wordRow(h, mango.id).meaning_zh).toBe('芒果');
    expect(wordRow(h, mango.id).enrichment_status).toBe('done');
  });
});

describe('custom banks: deletion and current bank switching', () => {
  it('blocks word and bank deletions while an active study session exists, then cascades', async () => {
    const { h, user, api } = await setup();
    const bank = await createBank(api);
    await api.post(`/api/custom-banks/${bank.id}/words`, {
      words: [
        { headword: 'apple', meaningZh: '苹果' },
        { headword: 'banana', meaningZh: '香蕉' },
        { headword: 'cherry', meaningZh: '樱桃' },
      ],
    });
    const detail = await api.get(`/api/custom-banks/${bank.id}`);
    const [apple, banana] = detail.body.words;
    seedActiveSession(h, user.userId, bank.id, 'review');
    const blocked = [
      await del(h, user.cookie, `/api/custom-banks/${bank.id}/words/${apple.id}`),
      await api.post(`/api/custom-banks/${bank.id}/words/batch-delete`, { wordIds: [apple.id, banana.id] }),
      await del(h, user.cookie, `/api/custom-banks/${bank.id}`),
    ];
    for (const res of blocked) {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('BANK_HAS_ACTIVE_SESSION');
    }
    expect((await api.get(`/api/custom-banks/${bank.id}`)).body.total).toBe(3);
    // Adding and editing stay allowed during a session.
    expect((await api.post(`/api/custom-banks/${bank.id}/words`, { words: [{ headword: 'date', meaningZh: '枣' }] })).status).toBe(200);
    expect((await api.patch(`/api/custom-banks/${bank.id}/words/${apple.id}`, { meaningZh: '苹果（改）' })).status).toBe(200);
    // Completing the session unblocks deletion.
    h.db.prepare("UPDATE study_sessions SET status = 'completed' WHERE bank_id = ?").run(bank.id);
    seedUserWord(h, { userId: user.userId, bankId: bank.id, wordId: apple.id, status: 'learning' });
    const delWord = await del(h, user.cookie, `/api/custom-banks/${bank.id}/words/${apple.id}`);
    expect(delWord.status).toBe(200);
    expect(delWord.body).toEqual({ ok: true });
    // user_words cascade with the word.
    expect(h.db.prepare('SELECT 1 AS x FROM user_words WHERE word_id = ?').get(apple.id)).toBeUndefined();
    expect((await api.get(`/api/custom-banks/${bank.id}`)).body.total).toBe(3);
    expect((await del(h, user.cookie, `/api/custom-banks/${bank.id}/words/999999`)).status).toBe(404);
    // Batch deletion only removes words belonging to this bank.
    const other = await createBank(api, { title: '其他' });
    await api.post(`/api/custom-banks/${other.id}/words`, { words: [{ headword: 'zebra', meaningZh: '斑马' }] });
    const otherWord = (await api.get(`/api/custom-banks/${other.id}`)).body.words[0];
    const batch = await api.post(`/api/custom-banks/${bank.id}/words/batch-delete`, {
      wordIds: [banana.id, otherWord.id, 999999, banana.id],
    });
    expect(batch.status).toBe(200);
    expect(batch.body).toEqual({ deleted: 1 });
    expect((await api.get(`/api/custom-banks/${other.id}`)).body.total).toBe(1);
    expect((await api.post(`/api/custom-banks/${bank.id}/words/batch-delete`, { wordIds: [] })).body).toEqual({ deleted: 0 });
    expect((await api.post(`/api/custom-banks/${bank.id}/words/batch-delete`, { wordIds: 'nope' })).status).toBe(400);
    const tooManyIds = Array.from({ length: 2001 }, (_, i) => i + 1);
    expect((await api.post(`/api/custom-banks/${bank.id}/words/batch-delete`, { wordIds: tooManyIds })).status).toBe(400);
  });

  it('deletes a custom bank, cascades data and switches currentBankId to an official bank first', async () => {
    const { h, user, api } = await setup();
    const officialA = seedBank(h, { slug: 'official-a', title: '官方 A', words: [{ headword: 'alpha' }], sortOrder: 1 });
    seedBank(h, { slug: 'official-b', title: '官方 B', words: [{ headword: 'beta' }], sortOrder: 2 });
    const bank = await createBank(api, { title: '待删除' });
    const spare = await createBank(api, { title: '备用自建' });
    await api.post(`/api/custom-banks/${bank.id}/words`, {
      words: [{ headword: 'apple', meaningZh: '苹果' }, { headword: 'banana', meaningZh: '香蕉' }],
    });
    const apple = (await api.get(`/api/custom-banks/${bank.id}`)).body.words[0];
    seedUserWord(h, { userId: user.userId, bankId: bank.id, wordId: apple.id, status: 'learned', learnedOn: '2026-03-01' });
    seedActiveSession(h, user.userId, bank.id, 'learn');
    setCurrentBank(h, user.userId, bank.id);
    const blocked = await del(h, user.cookie, `/api/custom-banks/${bank.id}`);
    expect(blocked.status).toBe(409);
    expect(currentBankOf(h, user.userId)).toBe(bank.id);
    h.db.prepare("UPDATE study_sessions SET status = 'abandoned' WHERE bank_id = ?").run(bank.id);
    const deleted = await del(h, user.cookie, `/api/custom-banks/${bank.id}`);
    expect(deleted.status).toBe(200);
    // Official banks win over the owner's other custom bank.
    expect(deleted.body).toEqual({ ok: true, currentBankId: officialA.bankId });
    expect(currentBankOf(h, user.userId)).toBe(officialA.bankId);
    expect(h.db.prepare('SELECT 1 AS x FROM banks WHERE id = ?').get(bank.id)).toBeUndefined();
    expect(h.db.prepare('SELECT 1 AS x FROM words WHERE bank_id = ?').get(bank.id)).toBeUndefined();
    expect(h.db.prepare('SELECT 1 AS x FROM user_words WHERE bank_id = ?').get(bank.id)).toBeUndefined();
    expect(h.db.prepare('SELECT 1 AS x FROM study_sessions WHERE bank_id = ?').get(bank.id)).toBeUndefined();
    // Deleting a bank that is not current leaves currentBankId alone.
    setCurrentBank(h, user.userId, officialA.bankId);
    const delSpare = await del(h, user.cookie, `/api/custom-banks/${spare.id}`);
    expect(delSpare.status).toBe(200);
    expect(delSpare.body).toEqual({ ok: true, currentBankId: officialA.bankId });
    expect(currentBankOf(h, user.userId)).toBe(officialA.bankId);
  });

  it('falls back to another own custom bank, otherwise null, ignoring other users banks', async () => {
    const h = await newHarness();
    const alice = await registerUser(h, 'alice');
    const api = authed(h, alice.cookie);
    expect(currentBankOf(h, alice.userId)).toBeNull();
    const first = await createBank(api, { title: '第一个' });
    const second = await createBank(api, { title: '第二个' });
    setCurrentBank(h, alice.userId, first.id);
    const bob = await registerUser(h, 'bob');
    const bobBank = await createBank(authed(h, bob.cookie), { title: 'bob 的' });
    const delFirst = await del(h, alice.cookie, `/api/custom-banks/${first.id}`);
    expect(delFirst.status).toBe(200);
    expect(delFirst.body).toEqual({ ok: true, currentBankId: second.id });
    setCurrentBank(h, alice.userId, second.id);
    const delSecond = await del(h, alice.cookie, `/api/custom-banks/${second.id}`);
    expect(delSecond.status).toBe(200);
    expect(delSecond.body).toEqual({ ok: true, currentBankId: null });
    expect(currentBankOf(h, alice.userId)).toBeNull();
    // Bob's bank was never touched or selected.
    expect(h.db.prepare('SELECT title FROM banks WHERE id = ?').get(bobBank.id)).toEqual({ title: 'bob 的' });
  });
});

describe('custom banks: import and export', () => {
  it('imports text, json and csv (quotes, newlines, escapes) and merges without overwriting', async () => {
    const { api } = await setup();
    const bank = await createBank(api, { title: '导入词库' });
    blockLookup();

    const text = await api.post(`/api/custom-banks/${bank.id}/import`, {
      format: 'text',
      content: 'apple\nbanana, apple\n123\ncherry\n',
    });
    expect(text.status).toBe(200);
    expect(text.body).toMatchObject({ added: 3, skipped: 1, total: 5, pendingEnrichment: 3 });
    expect(text.body.invalid).toEqual([{ value: '123', reason: '不是有效的英文单词' }]);
    const again = await api.post(`/api/custom-banks/${bank.id}/import`, {
      format: 'text',
      content: 'apple\nbanana, apple\n123\ncherry\n',
    });
    expect(again.body).toMatchObject({ added: 0, skipped: 4, total: 5 });
    expect(again.body.invalid).toEqual([{ value: '123', reason: '不是有效的英文单词' }]);

    const jsonBank = await createBank(api, { title: 'JSON 导入' });
    const json = await api.post(`/api/custom-banks/${jsonBank.id}/import`, {
      format: 'json',
      content: JSON.stringify({
        title: '来自文件',
        description: '来自文件描述',
        words: [
          'apple',
          { headword: 'banana', meaningZh: '香蕉', phoneticUs: '/bəˈnɑːnə/', phoneticUk: '/bəˈnɑːnə/', pos: 'n.' },
          { headword: 'bad word' },
          'apple',
        ],
      }),
    });
    expect(json.status).toBe(200);
    expect(json.body).toMatchObject({ added: 2, skipped: 1, total: 4, pendingEnrichment: 1 });
    expect(json.body.invalid).toEqual([{ value: 'bad word', reason: '不是有效的英文单词' }]);
    const jsonDetail = await api.get(`/api/custom-banks/${jsonBank.id}`);
    expect(jsonDetail.body.bank.title).toBe('JSON 导入');
    expect(jsonDetail.body.words[0]).toMatchObject({ headword: 'apple', enrichmentStatus: 'pending' });
    expect(jsonDetail.body.words[1]).toMatchObject({
      headword: 'banana',
      meaningZh: '香蕉',
      phoneticUs: '/bəˈnɑːnə/',
      phoneticUk: '/bəˈnɑːnə/',
      pos: 'n.',
      enrichmentStatus: 'done',
    });
    const arrayBank = await createBank(api, { title: 'JSON 数组' });
    const arr = await api.post(`/api/custom-banks/${arrayBank.id}/import`, {
      format: 'json',
      content: JSON.stringify(['date', { headword: 'elder', meaningZh: '接骨木' }]),
    });
    expect(arr.status).toBe(200);
    expect(arr.body).toMatchObject({ added: 2, skipped: 0, total: 2, pendingEnrichment: 1 });

    const csvBank = await createBank(api, { title: 'CSV 导入' });
    const csv =
      '\uFEFFheadword,phoneticUs,phoneticUk,pos,meaningZh\r\n'
      + 'apple,/ˈæpl/,/ˈæpl/,n.,"苹果；苹果树"\r\n'
      + 'banana,/bəˈnɑːnə/,/bəˈnɑːnə/,n.,"香蕉，\n芭蕉"\r\n'
      + 'cherry,,,n.,"带""引号""的释义"\r\n'
      + 'bad word,,,,\r\n'
      + ',,,,\r\n';
    const csvRes = await api.post(`/api/custom-banks/${csvBank.id}/import`, { format: 'csv', content: csv });
    expect(csvRes.status).toBe(200);
    expect(csvRes.body).toMatchObject({ added: 3, skipped: 0, total: 4, pendingEnrichment: 0 });
    expect(csvRes.body.invalid).toEqual([{ value: 'bad word', reason: '不是有效的英文单词' }]);
    const csvDetail = await api.get(`/api/custom-banks/${csvBank.id}`);
    expect(csvDetail.body.words.map((w: any) => w.headword)).toEqual(['apple', 'banana', 'cherry']);
    expect(csvDetail.body.words[0]).toMatchObject({
      meaningZh: '苹果；苹果树',
      phoneticUs: '/ˈæpl/',
      phoneticUk: '/ˈæpl/',
      pos: 'n.',
      enrichmentStatus: 'done',
    });
    expect(csvDetail.body.words[1].meaningZh).toBe('香蕉，\n芭蕉');
    expect(csvDetail.body.words[2].meaningZh).toBe('带"引号"的释义');
  });

  it('validates imports: bad payloads, content size and word count limits', async () => {
    const { h, api } = await setup();
    const bank = await createBank(api);
    blockLookup();
    const badPayloads: Array<{ format: string; content: string }> = [
      { format: 'json', content: '' },
      { format: 'json', content: '{not json' },
      { format: 'json', content: JSON.stringify({ title: 'no words' }) },
      { format: 'json', content: JSON.stringify('apple') },
      { format: 'json', content: JSON.stringify({ words: 'apple' }) },
      { format: 'csv', content: '' },
      { format: 'csv', content: 'word,meaning\napple,苹果\n' },
      { format: 'csv', content: 'headword,meaningZh\n"apple,苹果\n' },
    ];
    for (const payload of badPayloads) {
      const res = await api.post(`/api/custom-banks/${bank.id}/import`, payload);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('IMPORT_INVALID');
    }
    expect((await api.post(`/api/custom-banks/${bank.id}/import`, { format: 'xml', content: 'x' })).status).toBe(400);
    expect((await api.post(`/api/custom-banks/${bank.id}/import`, { format: 'text' })).status).toBe(400);
    // Content over 2MB is rejected with IMPORT_TOO_LARGE (413).
    const huge = await api.post(`/api/custom-banks/${bank.id}/import`, {
      format: 'text',
      content: 'a'.repeat(2 * 1024 * 1024 + 1),
    });
    expect(huge.status).toBe(413);
    expect(huge.body.error.code).toBe('IMPORT_TOO_LARGE');
    // More than 2000 parsed words is rejected (422) and nothing is added.
    const words2001 = Array.from({ length: 2001 }, (_, i) => `w${letters(i)}`).join('\n');
    const tooMany = await api.post(`/api/custom-banks/${bank.id}/import`, { format: 'text', content: words2001 });
    expect(tooMany.status).toBe(422);
    expect(tooMany.body.error.code).toBe('IMPORT_TOO_LARGE');
    expect(countWords(h, bank.id)).toBe(0);
    // Exactly 2000 words is accepted.
    const words2000 = Array.from({ length: 2000 }, (_, i) => `w${letters(i)}`).join('\n');
    const ok = await api.post(`/api/custom-banks/${bank.id}/import`, { format: 'text', content: words2000 });
    expect(ok.status).toBe(200);
    expect(ok.body.added).toBe(2000);
    expect(ok.body.total).toBe(2000);
  });

  it('accepts a 2MB import body even though the global Fastify body limit is 1MB', async () => {
    const { api } = await setup();
    const bank = await createBank(api);
    blockLookup();
    const words = Array.from({ length: 2000 }, (_, i) => `w${letters(i)}`).join('\n');
    const padding = 2 * 1024 * 1024 - Buffer.byteLength(words, 'utf8') - 1;
    expect(padding).toBeGreaterThan(1024 * 1024);
    // Pad with blank lines so the text parser does not emit empty tokens.
    const content = `${words}\n${' '.repeat(padding)}`;
    expect(Buffer.byteLength(content, 'utf8')).toBe(2 * 1024 * 1024);
    const res = await api.post(`/api/custom-banks/${bank.id}/import`, { format: 'text', content });
    expect(res.status).toBe(200);
    expect(res.body.added).toBe(2000);
    expect(res.body.total).toBe(2000);
  });

  it('exports JSON and CSV with attachments and round-trips CSV', async () => {
    const { h, api } = await setup();
    const bank = await createBank(api, { title: '导出词库', description: '导出描述' });
    await api.post(`/api/custom-banks/${bank.id}/words`, {
      words: [
        { headword: 'apple', meaningZh: '苹果', phoneticUs: '/ˈæpl/', phoneticUk: '/ˈæpl/', pos: 'n.' },
        { headword: 'banana', meaningZh: '香蕉，芭蕉', pos: 'n.' },
        { headword: 'cherry', meaningZh: '带"引号"\n和换行' },
      ],
    });
    const jsonRes = await api.get(`/api/custom-banks/${bank.id}/export`);
    expect(jsonRes.status).toBe(200);
    expect(String(jsonRes.res.headers['content-type'])).toContain('application/json');
    expect(String(jsonRes.res.headers['content-disposition'])).toBe(`attachment; filename="wordbook-${bank.id}.json"`);
    expect(jsonRes.body).toMatchObject({
      schemaVersion: 1,
      title: '导出词库',
      description: '导出描述',
      exportedAt: h.now.toISOString(),
    });
    expect(jsonRes.body.words).toEqual([
      { headword: 'apple', phoneticUs: '/ˈæpl/', phoneticUk: '/ˈæpl/', pos: 'n.', meaningZh: '苹果' },
      { headword: 'banana', phoneticUs: null, phoneticUk: null, pos: 'n.', meaningZh: '香蕉，芭蕉' },
      { headword: 'cherry', phoneticUs: null, phoneticUk: null, pos: null, meaningZh: '带"引号"\n和换行' },
    ]);
    expect((await api.get(`/api/custom-banks/${bank.id}/export?format=json`)).body.schemaVersion).toBe(1);

    const csvRes = await api.get(`/api/custom-banks/${bank.id}/export?format=csv`);
    expect(csvRes.status).toBe(200);
    expect(String(csvRes.res.headers['content-type'])).toContain('text/csv');
    expect(String(csvRes.res.headers['content-disposition'])).toBe(`attachment; filename="wordbook-${bank.id}.csv"`);
    const csv = String(csvRes.res.body);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    const bodyText = csv.slice(1);
    expect(bodyText.split('\r\n')[0]).toBe('headword,phoneticUs,phoneticUk,pos,meaningZh');
    // Round-trip: CSV export can be imported into a fresh bank.
    const target = await createBank(api, { title: '目标词库' });
    const imported = await api.post(`/api/custom-banks/${target.id}/import`, { format: 'csv', content: bodyText });
    expect(imported.status).toBe(200);
    expect(imported.body).toMatchObject({ added: 3, skipped: 0, total: 3, pendingEnrichment: 0 });
    const detail = await api.get(`/api/custom-banks/${target.id}`);
    expect(
      detail.body.words.map((w: any) => ({
        headword: w.headword,
        phoneticUs: w.phoneticUs,
        phoneticUk: w.phoneticUk,
        pos: w.pos,
        meaningZh: w.meaningZh,
      })),
    ).toEqual(jsonRes.body.words);
    const badFormat = await api.get(`/api/custom-banks/${bank.id}/export?format=xml`);
    expect(badFormat.status).toBe(400);
    expect(badFormat.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('custom banks: enrichment retry and startup', () => {
  it('retries failed enrichment via POST enrich and reports how many words were queued', async () => {
    const { h, api } = await setup();
    const bank = await createBank(api);
    lookupImpl = (word) => (word === 'mystery' || word === 'riddle' ? null : defaultEnrichment(word));
    await api.post(`/api/custom-banks/${bank.id}/words`, { words: ['mystery', 'riddle', 'known'] });
    const detail = await api.get(`/api/custom-banks/${bank.id}`);
    const byName: Record<string, any> = {};
    for (const word of detail.body.words) byName[word.headword] = word;
    await waitFor(
      () =>
        wordRow(h, byName.mystery.id).enrichment_status === 'failed'
        && wordRow(h, byName.riddle.id).enrichment_status === 'failed'
        && wordRow(h, byName.known.id).enrichment_status === 'done',
      3000,
      'initial failures',
    );
    expect((await api.get(`/api/custom-banks/${bank.id}`)).body.pendingEnrichment).toBe(0);
    lookupImpl = defaultEnrichment;
    const enrich = await api.post(`/api/custom-banks/${bank.id}/enrich`, {});
    expect(enrich.status).toBe(200);
    expect(enrich.body).toEqual({ queued: 2 });
    await waitFor(
      () =>
        wordRow(h, byName.mystery.id).enrichment_status === 'done'
        && wordRow(h, byName.riddle.id).enrichment_status === 'done',
      3000,
      'retry success',
    );
    expect(wordRow(h, byName.mystery.id).meaning_zh).toBe('mystery 的释义');
    expect(wordRow(h, byName.riddle.id).meaning_zh).toBe('riddle 的释义');
    expect((await api.post(`/api/custom-banks/${bank.id}/enrich`, {})).body).toEqual({ queued: 0 });
  });

  it('marks words failed when lookup throws and keeps serving requests', async () => {
    const { h, api } = await setup();
    const bank = await createBank(api);
    lookupImpl = () => {
      throw new Error('lookup exploded');
    };
    const add = await api.post(`/api/custom-banks/${bank.id}/words`, { words: ['boom'] });
    expect(add.status).toBe(200);
    const id = (await api.get(`/api/custom-banks/${bank.id}`)).body.words[0].id as number;
    await waitFor(() => wordRow(h, id).enrichment_status === 'failed', 3000, 'failed status');
    expect(wordRow(h, id).meaning_zh).toBe('');
    expect((await api.get(`/api/custom-banks/${bank.id}`)).status).toBe(200);
  });

  it('re-enqueues pending words when the service starts', async () => {
    const db = openDb(':memory:');
    applySchema(db);
    db.prepare(
      "INSERT INTO banks (slug, title, description, sort_order, kind, owner_user_id, created_at) VALUES ('custom-startup', '启动', '', 0, 'custom', NULL, ?)",
    ).run(START);
    const bankId = (db.prepare("SELECT id FROM banks WHERE slug = 'custom-startup'").get() as { id: number }).id;
    const insert = db.prepare(
      "INSERT INTO words (bank_id, rank, headword, normalized, meaning_zh, definitions_json, examples_json, enrichment_status, created_at) VALUES (?, ?, ?, ?, '', '[]', '[]', 'pending', ?)",
    );
    const first = Number(insert.run(bankId, 1, 'alpha', 'alpha', START).lastInsertRowid);
    const second = Number(insert.run(bankId, 2, 'beta', 'beta', START).lastInsertRowid);
    const app = await buildApp({ db, now: () => new Date(START) });
    try {
      await waitFor(
        () => {
          const rows = db
            .prepare('SELECT enrichment_status FROM words WHERE id IN (?, ?)')
            .all(first, second) as Array<{ enrichment_status: string }>;
          return rows.length === 2 && rows.every((row) => row.enrichment_status === 'done');
        },
        3000,
        'startup enrichment',
      );
      const rows = db
        .prepare('SELECT meaning_zh FROM words WHERE id IN (?, ?) ORDER BY id')
        .all(first, second) as Array<{ meaning_zh: string }>;
      expect(rows.map((row) => row.meaning_zh)).toEqual(['alpha 的释义', 'beta 的释义']);
    } finally {
      await app.close();
      db.close();
    }
  });
});
