import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { registerUser, request, resetDatabase } from './helpers.ts';
import { setEnrichmentLookup, type EnrichmentResult } from '../src/services/enrichment.ts';

const CREATED = '2026-01-01T00:00:00.000Z';

type LookupImpl = (word: string) => EnrichmentResult | null;
let lookupImpl: LookupImpl;
let lookupCalls: string[] = [];
let inFlight = 0;
let lookupGate: Promise<void> | null = null;
let releaseLookupGate: (() => void) | null = null;
let seq = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (true) {
    if (await condition()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await sleep(10);
  }
}

function defaultEnrichment(word: string): EnrichmentResult {
  return {
    word,
    phoneticUs: `/${word}/`,
    phoneticUk: `/${word}/`,
    phonetic: `/${word}/`,
    definitions: [{ zh: `${word} 的释义`, pos: 'n.' }],
    examples: [{ en: `This is ${word}.`, zh: `这是 ${word}。` }],
    source: 'iciba',
    fetchedAt: new Date().toISOString(),
  };
}

function blockLookup(): void {
  lookupGate = new Promise<void>((resolve) => {
    releaseLookupGate = resolve;
  });
}

function unblockLookup(): void {
  const release = releaseLookupGate;
  releaseLookupGate = null;
  lookupGate = null;
  release?.();
}

beforeEach(async () => {
  await resetDatabase();
  seq = 0;
  lookupImpl = defaultEnrichment;
  lookupCalls = [];
  inFlight = 0;
  lookupGate = null;
  releaseLookupGate = null;
  setEnrichmentLookup(async (_db, word) => {
    lookupCalls.push(word);
    inFlight += 1;
    try {
      const gate = lookupGate;
      if (gate) await gate;
      return lookupImpl(word);
    } finally {
      inFlight -= 1;
    }
  });
});

afterEach(async () => {
  unblockLookup();
  await waitFor(() => inFlight === 0, 3000, 'in-flight lookups').catch(() => {});
  await sleep(30);
  setEnrichmentLookup(null);
});

async function waitForNoPending(): Promise<void> {
  await waitFor(async () => {
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM words WHERE enrichment_status = 'pending'").first<{ n: number }>();
    return Number(row?.n ?? 0) === 0;
  }, 8000, 'pending enrichment to settle');
  await waitFor(() => inFlight === 0, 3000, 'lookups to finish');
  await sleep(20);
}

async function setupUser(username = 'alice'): Promise<{ cookie: string; userId: number }> {
  const reg = await registerUser(username);
  return { cookie: reg.cookie, userId: reg.body.user.id as number };
}

interface ApiResult {
  status: number;
  body: any;
  text: string;
  res: Response;
}

async function call(cookie: string | undefined, method: string, path: string, body?: unknown): Promise<ApiResult> {
  const res = await request(path, { method, cookie, body });
  const text = await res.text();
  let parsed: any = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  return { status: res.status, body: parsed, text, res };
}

async function createBank(cookie: string, body: Record<string, unknown> = { title: '我的词库' }): Promise<any> {
  const res = await call(cookie, 'POST', '/api/custom-banks', body);
  expect(res.status).toBe(200);
  return res.body.bank;
}

async function seedBankRow(opts: { ownerUserId?: number | null; slug?: string; title?: string; sortOrder?: number } = {}): Promise<number> {
  seq += 1;
  const info = await env.DB.prepare(
    "INSERT INTO banks (slug, title, description, source_book_id, sort_order, kind, owner_user_id, version, created_at) VALUES (?, ?, '', NULL, ?, ?, ?, NULL, ?)",
  ).bind(
    opts.slug ?? `seed-bank-${seq}`,
    opts.title ?? '种子词库',
    opts.sortOrder ?? 0,
    opts.ownerUserId ? 'custom' : 'official',
    opts.ownerUserId ?? null,
    CREATED,
  ).run();
  return Number(info.meta.last_row_id);
}

async function seedWordsRaw(bankId: number, count: number, options: { prefix?: string; status?: string; rankBase?: number } = {}): Promise<void> {
  if (count <= 0) return;
  const prefix = options.prefix ?? 'w';
  await env.DB.prepare(
    `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ?)
     INSERT INTO words (bank_id, rank, headword, normalized, meaning_zh, definitions_json, examples_json, enrichment_status, created_at)
     SELECT ?, ? + x, ? || x, ? || x, '', '[]', '[]', ?, ? FROM seq`,
  ).bind(count, bankId, options.rankBase ?? 0, prefix, prefix, options.status ?? 'done', CREATED).run();
}

async function seedUserWord(userId: number, bankId: number, wordId: number, status = 'learning'): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO user_words (user_id, word_id, bank_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(userId, wordId, bankId, status, CREATED, CREATED).run();
}

async function seedActiveSession(userId: number, bankId: number, kind = 'learn'): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, revision, created_at, updated_at)
     VALUES (?, ?, ?, 'screening', 'active', '2026-03-01', 'Asia/Shanghai', 1, ?, ?)`,
  ).bind(userId, bankId, kind, CREATED, CREATED).run();
}

function wordRow(id: number): Promise<Record<string, any> | null> {
  return env.DB.prepare('SELECT * FROM words WHERE id = ?').bind(id).first<Record<string, any>>();
}

async function countWords(bankId: number): Promise<number> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM words WHERE bank_id = ?').bind(bankId).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function pendingCount(bankId: number): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM words WHERE bank_id = ? AND enrichment_status = 'pending'").bind(bankId).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function currentBankOf(userId: number): Promise<number | null> {
  const row = await env.DB.prepare('SELECT current_bank_id FROM user_settings WHERE user_id = ?').bind(userId).first<{ current_bank_id: number | null }>();
  return row ? row.current_bank_id : null;
}

async function setCurrentBank(userId: number, bankId: number | null): Promise<void> {
  const result = await env.DB.prepare('UPDATE user_settings SET current_bank_id = ? WHERE user_id = ?').bind(bankId, userId).run();
  if (Number(result.meta.changes ?? 0) === 0) {
    await env.DB.prepare('INSERT INTO user_settings (user_id, current_bank_id, updated_at) VALUES (?, ?, ?)').bind(userId, bankId, CREATED).run();
  }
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

describe('custom banks: auth, ownership and feature flag', () => {
  it('requires login on every custom-bank endpoint', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
    await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: [{ headword: 'apple', meaningZh: '苹果' }] });
    const wordId = (await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`)).body.words[0].id as number;
    const requests: Array<{ method: string; url: string; body?: unknown }> = [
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
      const res = await call(undefined, req.method, req.url, req.body);
      expect(res.status, `${req.method} ${req.url}`).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
    expect((await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`)).status).toBe(200);
    expect(await countWords(bank.id)).toBe(1);
  });

  it('returns 404 CUSTOM_BANK_NOT_FOUND for other users, official banks and invalid ids', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie, { title: '私有词库' });
    await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: [{ headword: 'apple', meaningZh: '苹果' }] });
    const wordId = (await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`)).body.words[0].id as number;
    const bob = await setupUser('bob');
    const checks: Array<{ method: string; url: string; body?: unknown }> = [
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
      const res = await call(bob.cookie, req.method, req.url, req.body);
      expect(res.status, `${req.method} ${req.url}`).toBe(404);
      expect(res.body.error.code).toBe('CUSTOM_BANK_NOT_FOUND');
    }
    expect((await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`)).body.total).toBe(1);
    const official = await seedBankRow({ slug: 'official-x', title: '官方' });
    const officialRes = await call(alice.cookie, 'GET', `/api/custom-banks/${official}`);
    expect(officialRes.status).toBe(404);
    expect(officialRes.body.error.code).toBe('CUSTOM_BANK_NOT_FOUND');
    for (const bad of ['999999', 'abc', '0', '-1']) {
      const res = await call(alice.cookie, 'GET', `/api/custom-banks/${bad}`);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('CUSTOM_BANK_NOT_FOUND');
    }
    const badWord = await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}/words/abc`, { meaningZh: 'x' });
    expect(badWord.status).toBe(404);
    expect(badWord.body.error.code).toBe('WORD_NOT_FOUND');
  });

  it('rejects every custom-bank request with FEATURE_DISABLED before auth when the feature is off', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
    await env.DB.prepare('UPDATE site_settings SET custom_banks_enabled = 0').run();
    const anon = await call(undefined, 'POST', '/api/custom-banks', { title: 'x' });
    expect(anon.status).toBe(403);
    expect(anon.body.error.code).toBe('FEATURE_DISABLED');
    const authed = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`);
    expect(authed.status).toBe(403);
    expect(authed.body.error.code).toBe('FEATURE_DISABLED');
  });
});

describe('custom banks: create / patch / limits', () => {
  it('creates a bank with trimmed title, custom slug and does not switch current bank', async () => {
    const alice = await setupUser();
    const official = await seedBankRow({ slug: 'official-a', title: '官方' });
    await setCurrentBank(alice.userId, official);
    const res = await call(alice.cookie, 'POST', '/api/custom-banks', { title: '  我的词库  ', description: '  描述  ' });
    expect(res.status).toBe(200);
    const bank = res.body.bank as BankApiShape;
    expect(bank).toMatchObject({
      title: '我的词库',
      description: '描述',
      wordCount: 0,
      kind: 'custom',
      ownerUserId: alice.userId,
      version: null,
    });
    expect(bank.slug).toMatch(/^custom-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(await currentBankOf(alice.userId)).toBe(official);
    const second = await call(alice.cookie, 'POST', '/api/custom-banks', { title: '第二个' });
    expect(second.status).toBe(200);
    expect(second.body.bank.description).toBe('');
    expect(second.body.bank.id).not.toBe(bank.id);
    expect((await call(alice.cookie, 'POST', '/api/custom-banks', { title: 'a'.repeat(81) })).status).toBe(400);
    expect((await call(alice.cookie, 'POST', '/api/custom-banks', { title: '   ' })).status).toBe(400);
    expect((await call(alice.cookie, 'POST', '/api/custom-banks', { title: 'ok', description: 'd'.repeat(501) })).status).toBe(400);
    expect((await call(alice.cookie, 'POST', '/api/custom-banks', { title: 'ok', extra: true })).status).toBe(400);
    expect((await call(alice.cookie, 'POST', '/api/custom-banks', {})).status).toBe(400);
    expect((await call(alice.cookie, 'POST', '/api/custom-banks', { title: 'a'.repeat(80), description: 'd'.repeat(500) })).status).toBe(200);
  });

  it('enforces the per-user limit of 50 custom banks', async () => {
    const alice = await setupUser();
    await env.DB.prepare(
      `WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 49)
       INSERT INTO banks (slug, title, description, sort_order, kind, owner_user_id, version, created_at)
       SELECT 'raw-' || x, 'raw ' || x, '', 0, 'custom', ?, NULL, ? FROM seq`,
    ).bind(alice.userId, CREATED).run();
    expect((await call(alice.cookie, 'POST', '/api/custom-banks', { title: '第 50 个' })).status).toBe(200);
    const rejected = await call(alice.cookie, 'POST', '/api/custom-banks', { title: '第 51 个' });
    expect(rejected.status).toBe(422);
    expect(rejected.body.error.code).toBe('CUSTOM_BANK_LIMIT');
    const bob = await setupUser('bob');
    expect((await call(bob.cookie, 'POST', '/api/custom-banks', { title: 'bob 的词库' })).status).toBe(200);
  });

  it('patches title and description with validation', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
    const res = await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}`, { title: ' 新标题 ', description: ' 新描述 ' });
    expect(res.status).toBe(200);
    expect(res.body.bank).toMatchObject({ id: bank.id, title: '新标题', description: '新描述', wordCount: 0, kind: 'custom' });
    expect((await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}`, { title: '' })).status).toBe(400);
    expect((await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}`, { title: 'a'.repeat(81) })).status).toBe(400);
    expect((await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}`, { description: 'd'.repeat(501) })).status).toBe(400);
    expect((await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}`, { unknown: true })).status).toBe(400);
    const unchanged = await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}`, {});
    expect(unchanged.status).toBe(200);
    expect(unchanged.body.bank.title).toBe('新标题');
  });
});

describe('custom banks: adding words and enrichment', () => {
  it('adds words with dedupe, invalid reporting, user meanings and background enrichment', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
    blockLookup();
    const res = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, {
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
    const detail = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`);
    expect(detail.body.total).toBe(4);
    expect(detail.body.pendingEnrichment).toBe(3);
    expect(detail.body.words.map((w: any) => w.headword)).toEqual(['Apple', 'banana', 'cherry', 'date']);
    expect(detail.body.words.map((w: any) => w.normalized)).toEqual(['apple', 'banana', 'cherry', 'date']);
    expect(detail.body.words.map((w: any) => w.enrichmentStatus)).toEqual(['pending', 'pending', 'done', 'pending']);
    expect(Object.keys(detail.body.words[0]).sort()).toEqual([
      'createdAt', 'enrichmentStatus', 'headword', 'id', 'meaningZh', 'normalized', 'phoneticUk', 'phoneticUs', 'pos',
    ]);
    const cherry = detail.body.words[2];
    expect(cherry).toMatchObject({
      meaningZh: '樱桃',
      phoneticUs: '/ˈtʃeri/',
      phoneticUk: '/ˈtʃeri/',
      pos: 'n.',
    });
    const cherryRow = await wordRow(cherry.id);
    expect(JSON.parse(cherryRow!.definitions_json)).toEqual([{ zh: '樱桃', pos: 'n.' }]);
    expect(cherryRow!.enriched_at).toBeTruthy();
    const date = detail.body.words[3];
    expect(date).toMatchObject({ phoneticUs: null, phoneticUk: '/deɪt/' });
    expect((await wordRow(date.id))!.enriched_at).toBeNull();

    await waitFor(() => lookupCalls.length === 3, 2000, 'initial lookups to start');
    expect(lookupCalls.slice().sort()).toEqual(['Apple', 'banana', 'date']);
    expect((await wordRow(cherry.id))!.enrichment_status).toBe('done');

    unblockLookup();
    await waitForNoPending();
    const apple = detail.body.words[0];
    const appleRow = await wordRow(apple.id);
    expect(appleRow).toMatchObject({
      headword: 'Apple',
      normalized: 'apple',
      phonetic_us: '/Apple/',
      phonetic_uk: '/Apple/',
      meaning_zh: 'Apple 的释义',
      pos: 'n.',
      enrichment_status: 'done',
    });
    expect(JSON.parse(appleRow!.definitions_json)).toEqual([{ zh: 'Apple 的释义', pos: 'n.' }]);
    expect(JSON.parse(appleRow!.examples_json)).toEqual([{ en: 'This is Apple.', zh: '这是 Apple。' }]);
    const dateRow = await wordRow(date.id);
    expect(dateRow).toMatchObject({ meaning_zh: 'date 的释义', enrichment_status: 'done', phonetic_us: '/date/' });
    expect(lookupCalls).not.toContain('cherry');
    const after = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`);
    expect(after.body.pendingEnrichment).toBe(0);
    expect(after.body.words.every((w: any) => w.enrichmentStatus === 'done')).toBe(true);

    const duplicate = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: ['apple', 'kiwi'] });
    expect(duplicate.status).toBe(200);
    expect(duplicate.body).toMatchObject({ added: 1, skipped: 1, pendingEnrichment: 1 });
    await waitForNoPending();
    expect((await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`)).body.total).toBe(5);
    const kiwi = await env.DB.prepare("SELECT enrichment_status FROM words WHERE bank_id = ? AND headword = 'kiwi'").bind(bank.id).first<{ enrichment_status: string }>();
    expect(kiwi!.enrichment_status).toBe('done');
  });

  it('rejects more than 2000 words in one add batch and accepts exactly 2000', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
    const tooMany = Array.from({ length: 2001 }, (_, i) => ({ headword: `w${letters(i)}`, meaningZh: '义' }));
    const rejected = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: tooMany });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.code).toBe('VALIDATION_ERROR');
    expect(await countWords(bank.id)).toBe(0);
    const ok = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: tooMany.slice(0, 2000) });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ added: 2000, skipped: 0, invalid: [] });
    expect(await countWords(bank.id)).toBe(2000);
  });

  it('rejects additions that would exceed 20000 words without partial inserts', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
    await seedWordsRaw(bank.id, 19999);
    expect(await countWords(bank.id)).toBe(19999);
    const over = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: ['newone', 'newtwo'] });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('CUSTOM_BANK_WORD_LIMIT');
    expect(await countWords(bank.id)).toBe(19999);
    const one = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: ['newone'] });
    expect(one.status).toBe(200);
    expect(one.body.added).toBe(1);
    expect(await countWords(bank.id)).toBe(20000);
    await waitForNoPending();
    const dup = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: ['newone'] });
    expect(dup.status).toBe(200);
    expect(dup.body).toMatchObject({ added: 0, skipped: 1 });
    const more = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: ['another'] });
    expect(more.status).toBe(422);
    expect(more.body.error.code).toBe('CUSTOM_BANK_WORD_LIMIT');
    expect(await countWords(bank.id)).toBe(20000);
  });
});

describe('custom banks: reading, searching and editing words', () => {
  it('returns paginated/searchable words with totals and pending counts', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
    const add = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, {
      words: [
        { headword: 'apple', meaningZh: '苹果', pos: 'n.' },
        { headword: 'application', meaningZh: '应用' },
        { headword: 'banana', meaningZh: '香蕉' },
        { headword: 'cherry', meaningZh: '樱桃' },
        { headword: 'grape', meaningZh: '葡萄' },
      ],
    });
    expect(add.status).toBe(200);
    const page1 = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}?limit=2`);
    expect(page1.body.total).toBe(5);
    expect(page1.body.filteredTotal).toBe(5);
    expect(page1.body.pendingEnrichment).toBe(0);
    expect(page1.body.bank).toMatchObject({ id: bank.id, wordCount: 5, kind: 'custom', title: '我的词库' });
    expect(page1.body.words.map((w: any) => w.headword)).toEqual(['apple', 'application']);
    const page2 = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}?limit=2&offset=2`);
    expect(page2.body.words.map((w: any) => w.headword)).toEqual(['banana', 'cherry']);
    const page3 = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}?limit=2&offset=4`);
    expect(page3.body.words.map((w: any) => w.headword)).toEqual(['grape']);
    const searchHeadword = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}?q=app`);
    expect(searchHeadword.body.total).toBe(5);
    expect(searchHeadword.body.filteredTotal).toBe(2);
    expect(searchHeadword.body.words.map((w: any) => w.headword)).toEqual(['apple', 'application']);
    const searchMeaning = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}?q=${encodeURIComponent('苹果')}`);
    expect(searchMeaning.body.filteredTotal).toBe(1);
    expect(searchMeaning.body.words[0].headword).toBe('apple');
    const searchUpper = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}?q=BANANA`);
    expect(searchUpper.body.words.map((w: any) => w.headword)).toEqual(['banana']);
    const searchNone = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}?q=zzz`);
    expect(searchNone.body).toMatchObject({ total: 5, filteredTotal: 0, words: [] });
    const wildcard = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}?q=${encodeURIComponent('%')}`);
    expect(wildcard.body.filteredTotal).toBe(0);
    // pendingEnrichment counts only pending words (seeded directly: no background work).
    await env.DB.prepare("UPDATE words SET enrichment_status = 'pending' WHERE bank_id = ? AND headword IN ('apple','banana')").bind(bank.id).run();
    await env.DB.prepare("UPDATE words SET enrichment_status = 'failed' WHERE bank_id = ? AND headword = 'cherry'").bind(bank.id).run();
    const withPending = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`);
    expect(withPending.body.pendingEnrichment).toBe(2);
    expect((await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}?limit=1000`)).status).toBe(200);
    expect((await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}?limit=0`)).status).toBe(400);
    expect((await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}?limit=abc`)).status).toBe(400);
    expect((await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}?offset=-1`)).status).toBe(400);
  });

  it('edits words, enforces unique normalized headwords and preserves ids', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
    await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, {
      words: [
        { headword: 'apple', meaningZh: '苹果' },
        { headword: 'banana', meaningZh: '香蕉' },
        { headword: 'cherry', meaningZh: '樱桃' },
      ],
    });
    const detail = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`);
    const [apple, banana, cherry] = detail.body.words;
    const edited = await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}/words/${apple.id}`, {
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
    const row = await wordRow(apple.id);
    expect(row!.enriched_at).toBeTruthy();
    expect(JSON.parse(row!.definitions_json)).toEqual([{ zh: '苹果', pos: 'n.' }]);
    await seedUserWord(alice.userId, bank.id, apple.id, 'learning');
    const renamed = await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}/words/${apple.id}`, { headword: '  Appleton  ' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.word).toMatchObject({ id: apple.id, headword: 'Appleton', normalized: 'appleton', enrichmentStatus: 'done' });
    expect(await env.DB.prepare('SELECT 1 AS x FROM user_words WHERE word_id = ?').bind(apple.id).first()).toBeTruthy();
    // A done word keeps its meaning when renamed: no re-enqueue happens.
    expect(lookupCalls).toEqual([]);
    const conflict = await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}/words/${banana.id}`, { headword: 'APPLETON' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('DUPLICATE_WORD');
    expect((await wordRow(banana.id))!.headword).toBe('banana');
    const invalid = await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}/words/${banana.id}`, { headword: 'two words' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR');
    const cleared = await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}/words/${apple.id}`, { phoneticUs: null, pos: null });
    expect(cleared.body.word).toMatchObject({ phoneticUs: null, pos: null, phoneticUk: '/ˈæpl/' });
    const clearedMeaning = await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}/words/${banana.id}`, { meaningZh: '   ' });
    expect(clearedMeaning.status).toBe(200);
    expect(clearedMeaning.body.word).toMatchObject({ meaningZh: '', enrichmentStatus: 'done' });
    expect(JSON.parse((await wordRow(banana.id))!.definitions_json)).toEqual([]);
    expect((await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}/words/999999`, { meaningZh: 'x' })).status).toBe(404);
    const otherBank = await createBank(alice.cookie, { title: '另一个' });
    await call(alice.cookie, 'POST', `/api/custom-banks/${otherBank.id}/words`, { words: [{ headword: 'zebra', meaningZh: '斑马' }] });
    const foreignWordId = (await call(alice.cookie, 'GET', `/api/custom-banks/${otherBank.id}`)).body.words[0].id as number;
    const foreign = await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}/words/${foreignWordId}`, { meaningZh: 'x' });
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.code).toBe('WORD_NOT_FOUND');
    expect(await countWords(bank.id)).toBe(3);
    expect((await wordRow(cherry.id))!.meaning_zh).toBe('樱桃');
  });

  it('re-enqueues pending/failed words whose headword changes and never overwrites a user meaning', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
    lookupImpl = (word) => (word === 'zebra' ? null : defaultEnrichment(word));
    await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: ['zebra', 'kiwi'] });
    const detail = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`);
    const zebra = detail.body.words.find((w: any) => w.headword === 'zebra');
    const kiwi = detail.body.words.find((w: any) => w.headword === 'kiwi');
    await waitFor(async () => {
      const z = await wordRow(zebra.id);
      const k = await wordRow(kiwi.id);
      return z!.enrichment_status === 'failed' && k!.enrichment_status === 'done';
    }, 4000, 'initial enrichment');
    expect((await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`)).body.pendingEnrichment).toBe(0);
    lookupImpl = (word) => ({ definitions: [{ zh: `${word} 的新释义`, pos: 'n.' }], source: 'iciba', fetchedAt: new Date().toISOString() });
    const renamed = await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}/words/${zebra.id}`, { headword: 'zebras' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.word).toMatchObject({ headword: 'zebras', enrichmentStatus: 'pending' });
    await waitFor(async () => (await wordRow(zebra.id))!.enrichment_status === 'done', 4000, 'renamed word enrichment');
    expect((await wordRow(zebra.id))!.meaning_zh).toBe('zebras 的新释义');
    expect(lookupCalls.filter((w) => w === 'zebras')).toHaveLength(1);

    // A meaning supplied while a lookup is in flight wins and is not overwritten.
    blockLookup();
    await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: ['mango'] });
    await waitFor(() => lookupCalls.includes('mango'), 3000, 'mango lookup to start');
    const mango = (await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}?q=mango`)).body.words[0];
    const manual = await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}/words/${mango.id}`, { meaningZh: '芒果' });
    expect(manual.body.word).toMatchObject({ meaningZh: '芒果', enrichmentStatus: 'done' });
    unblockLookup();
    await waitFor(() => inFlight === 0, 3000, 'mango lookup to finish');
    await sleep(60);
    expect(await wordRow(mango.id)).toMatchObject({ meaning_zh: '芒果', enrichment_status: 'done' });
  });
});

describe('custom banks: deletion and current bank switching', () => {
  it('blocks word and bank deletions while an active study session exists, then cascades', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
    await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, {
      words: [
        { headword: 'apple', meaningZh: '苹果' },
        { headword: 'banana', meaningZh: '香蕉' },
        { headword: 'cherry', meaningZh: '樱桃' },
      ],
    });
    const detail = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`);
    const [apple, banana] = detail.body.words;
    await seedActiveSession(alice.userId, bank.id, 'review');
    const blocked = [
      await call(alice.cookie, 'DELETE', `/api/custom-banks/${bank.id}/words/${apple.id}`),
      await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words/batch-delete`, { wordIds: [apple.id, banana.id] }),
      await call(alice.cookie, 'DELETE', `/api/custom-banks/${bank.id}`),
    ];
    for (const res of blocked) {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('BANK_HAS_ACTIVE_SESSION');
    }
    expect((await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`)).body.total).toBe(3);
    expect((await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: [{ headword: 'date', meaningZh: '枣' }] })).status).toBe(200);
    expect((await call(alice.cookie, 'PATCH', `/api/custom-banks/${bank.id}/words/${apple.id}`, { meaningZh: '苹果（改）' })).status).toBe(200);
    await env.DB.prepare("UPDATE study_sessions SET status = 'completed' WHERE bank_id = ?").bind(bank.id).run();
    await seedUserWord(alice.userId, bank.id, apple.id, 'learning');
    const delWord = await call(alice.cookie, 'DELETE', `/api/custom-banks/${bank.id}/words/${apple.id}`);
    expect(delWord.status).toBe(200);
    expect(delWord.body).toEqual({ ok: true });
    expect(await env.DB.prepare('SELECT 1 AS x FROM user_words WHERE word_id = ?').bind(apple.id).first()).toBeNull();
    expect(await countWords(bank.id)).toBe(3);
    expect((await call(alice.cookie, 'DELETE', `/api/custom-banks/${bank.id}/words/999999`)).status).toBe(404);
    const other = await createBank(alice.cookie, { title: '其他' });
    await call(alice.cookie, 'POST', `/api/custom-banks/${other.id}/words`, { words: [{ headword: 'zebra', meaningZh: '斑马' }] });
    const otherWord = (await call(alice.cookie, 'GET', `/api/custom-banks/${other.id}`)).body.words[0];
    const batch = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words/batch-delete`, {
      wordIds: [banana.id, otherWord.id, 999999, banana.id],
    });
    expect(batch.status).toBe(200);
    expect(batch.body).toEqual({ deleted: 1 });
    expect((await call(alice.cookie, 'GET', `/api/custom-banks/${other.id}`)).body.total).toBe(1);
    expect((await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words/batch-delete`, { wordIds: [] })).body).toEqual({ deleted: 0 });
    expect((await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words/batch-delete`, { wordIds: 'nope' })).status).toBe(400);
    const tooManyIds = Array.from({ length: 2001 }, (_, i) => i + 1);
    expect((await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words/batch-delete`, { wordIds: tooManyIds })).status).toBe(400);
  });

  it('deletes a custom bank, cascades data and switches currentBankId to an official bank first', async () => {
    const alice = await setupUser();
    const officialA = await seedBankRow({ slug: 'official-a', title: '官方 A', sortOrder: 1 });
    await seedBankRow({ slug: 'official-b', title: '官方 B', sortOrder: 2 });
    const bank = await createBank(alice.cookie, { title: '待删除' });
    const spare = await createBank(alice.cookie, { title: '备用自建' });
    await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, {
      words: [{ headword: 'apple', meaningZh: '苹果' }, { headword: 'banana', meaningZh: '香蕉' }],
    });
    const apple = (await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`)).body.words[0];
    await seedUserWord(alice.userId, bank.id, apple.id, 'learned');
    await seedActiveSession(alice.userId, bank.id, 'learn');
    await setCurrentBank(alice.userId, bank.id);
    const blocked = await call(alice.cookie, 'DELETE', `/api/custom-banks/${bank.id}`);
    expect(blocked.status).toBe(409);
    expect(await currentBankOf(alice.userId)).toBe(bank.id);
    await env.DB.prepare("UPDATE study_sessions SET status = 'abandoned' WHERE bank_id = ?").bind(bank.id).run();
    const deleted = await call(alice.cookie, 'DELETE', `/api/custom-banks/${bank.id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({ ok: true, currentBankId: officialA });
    expect(await currentBankOf(alice.userId)).toBe(officialA);
    expect(await env.DB.prepare('SELECT 1 AS x FROM banks WHERE id = ?').bind(bank.id).first()).toBeNull();
    expect(await env.DB.prepare('SELECT 1 AS x FROM words WHERE bank_id = ?').bind(bank.id).first()).toBeNull();
    expect(await env.DB.prepare('SELECT 1 AS x FROM user_words WHERE bank_id = ?').bind(bank.id).first()).toBeNull();
    expect(await env.DB.prepare('SELECT 1 AS x FROM study_sessions WHERE bank_id = ?').bind(bank.id).first()).toBeNull();
    await setCurrentBank(alice.userId, officialA);
    const delSpare = await call(alice.cookie, 'DELETE', `/api/custom-banks/${spare.id}`);
    expect(delSpare.status).toBe(200);
    expect(delSpare.body).toEqual({ ok: true, currentBankId: officialA });
    expect(await currentBankOf(alice.userId)).toBe(officialA);
  });

  it('falls back to another own custom bank, otherwise null, ignoring other users banks', async () => {
    const alice = await setupUser();
    expect(await currentBankOf(alice.userId)).toBeNull();
    const first = await createBank(alice.cookie, { title: '第一个' });
    const second = await createBank(alice.cookie, { title: '第二个' });
    await setCurrentBank(alice.userId, first.id);
    const bob = await setupUser('bob');
    const bobBank = await createBank(bob.cookie, { title: 'bob 的' });
    const delFirst = await call(alice.cookie, 'DELETE', `/api/custom-banks/${first.id}`);
    expect(delFirst.status).toBe(200);
    expect(delFirst.body).toEqual({ ok: true, currentBankId: second.id });
    await setCurrentBank(alice.userId, second.id);
    const delSecond = await call(alice.cookie, 'DELETE', `/api/custom-banks/${second.id}`);
    expect(delSecond.status).toBe(200);
    expect(delSecond.body).toEqual({ ok: true, currentBankId: null });
    expect(await currentBankOf(alice.userId)).toBeNull();
    const bobRow = await env.DB.prepare('SELECT title FROM banks WHERE id = ?').bind(bobBank.id).first<{ title: string }>();
    expect(bobRow!.title).toBe('bob 的');
  });

  it('deletes more than 500 words in chunks', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
    const words = Array.from({ length: 1100 }, (_, i) => ({ headword: `w${letters(i)}`, meaningZh: '义' }));
    const add = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words });
    expect(add.status).toBe(200);
    expect(add.body.added).toBe(1100);
    const ids = (await env.DB.prepare('SELECT id FROM words WHERE bank_id = ? ORDER BY id').bind(bank.id).all<{ id: number }>()).results.map((r) => Number(r.id));
    expect(ids).toHaveLength(1100);
    const batch = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words/batch-delete`, { wordIds: [...ids, 999999] });
    expect(batch.status).toBe(200);
    expect(batch.body).toEqual({ deleted: 1100 });
    expect(await countWords(bank.id)).toBe(0);
  });
});

describe('custom banks: import and export', () => {
  it('imports text, json and csv (quotes, newlines, escapes) and merges without overwriting', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie, { title: '导入词库' });
    blockLookup();

    const text = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/import`, {
      format: 'text',
      content: 'apple\nbanana, apple\n123\ncherry\n',
    });
    expect(text.status).toBe(200);
    expect(text.body).toMatchObject({ added: 3, skipped: 1, total: 5, pendingEnrichment: 3 });
    expect(text.body.invalid).toEqual([{ value: '123', reason: '不是有效的英文单词' }]);
    const again = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/import`, {
      format: 'text',
      content: 'apple\nbanana, apple\n123\ncherry\n',
    });
    expect(again.body).toMatchObject({ added: 0, skipped: 4, total: 5, pendingEnrichment: 3 });
    expect(again.body.invalid).toEqual([{ value: '123', reason: '不是有效的英文单词' }]);

    const jsonBank = await createBank(alice.cookie, { title: 'JSON 导入' });
    const jsonContent = JSON.stringify({
      title: '来自文件',
      description: '来自文件描述',
      words: [
        'apple',
        { headword: 'banana', meaningZh: '香蕉', phoneticUs: '/bəˈnɑːnə/', phoneticUk: '/bəˈnɑːnə/', pos: 'n.' },
        { headword: 'bad word' },
        'apple',
      ],
    });
    const json = await call(alice.cookie, 'POST', `/api/custom-banks/${jsonBank.id}/import`, { format: 'json', content: jsonContent });
    expect(json.status).toBe(200);
    expect(json.body).toMatchObject({ added: 2, skipped: 1, total: 4, pendingEnrichment: 1 });
    expect(json.body.invalid).toEqual([{ value: 'bad word', reason: '不是有效的英文单词' }]);
    const jsonDetail = await call(alice.cookie, 'GET', `/api/custom-banks/${jsonBank.id}`);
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
    const arrayBank = await createBank(alice.cookie, { title: 'JSON 数组' });
    const arr = await call(alice.cookie, 'POST', `/api/custom-banks/${arrayBank.id}/import`, {
      format: 'json',
      content: JSON.stringify(['date', { headword: 'elder', meaningZh: '接骨木' }]),
    });
    expect(arr.status).toBe(200);
    expect(arr.body).toMatchObject({ added: 2, skipped: 0, total: 2, pendingEnrichment: 1 });

    const csvBank = await createBank(alice.cookie, { title: 'CSV 导入' });
    const csv = '\uFEFFheadword,phoneticUs,phoneticUk,pos,meaningZh\r\n'
      + 'apple,/ˈæpl/,/ˈæpl/,n.,"苹果；苹果树"\r\n'
      + 'banana,/bəˈnɑːnə/,/bəˈnɑːnə/,n.,"香蕉，\n芭蕉"\r\n'
      + 'cherry,,,n.,"带""引号""的释义"\r\n'
      + 'bad word,,,,\r\n'
      + ',,,,\r\n';
    const csvRes = await call(alice.cookie, 'POST', `/api/custom-banks/${csvBank.id}/import`, { format: 'csv', content: csv });
    expect(csvRes.status).toBe(200);
    expect(csvRes.body).toMatchObject({ added: 3, skipped: 0, total: 4, pendingEnrichment: 0 });
    expect(csvRes.body.invalid).toEqual([{ value: 'bad word', reason: '不是有效的英文单词' }]);
    const csvDetail = await call(alice.cookie, 'GET', `/api/custom-banks/${csvBank.id}`);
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

    unblockLookup();
    await waitForNoPending();
    expect(lookupCalls.slice().sort()).toEqual(['apple', 'apple', 'banana', 'cherry', 'date']);
    for (const bankId of [bank.id, jsonBank.id, arrayBank.id, csvBank.id]) {
      expect(await pendingCount(bankId)).toBe(0);
    }
  });

  it('validates imports: bad payloads, content size and word count limits', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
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
      const res = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/import`, payload);
      expect(res.status, payload.content.slice(0, 30)).toBe(400);
      expect(res.body.error.code).toBe('IMPORT_INVALID');
    }
    expect((await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/import`, { format: 'xml', content: 'x' })).status).toBe(400);
    expect((await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/import`, { format: 'text' })).status).toBe(400);
    const huge = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/import`, {
      format: 'text',
      content: 'a'.repeat(2 * 1024 * 1024 + 1),
    });
    expect(huge.status).toBe(413);
    expect(huge.body.error.code).toBe('IMPORT_TOO_LARGE');
    const words2001 = Array.from({ length: 2001 }, (_, i) => `w${letters(i)}`).join('\n');
    const tooMany = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/import`, { format: 'text', content: words2001 });
    expect(tooMany.status).toBe(422);
    expect(tooMany.body.error.code).toBe('IMPORT_TOO_LARGE');
    expect(await countWords(bank.id)).toBe(0);

    // Exactly 2000 words, with the content padded to exactly 2MB.
    const words2000 = Array.from({ length: 2000 }, (_, i) => ({ headword: `w${letters(i)}`, meaningZh: '义' }));
    const base = JSON.stringify(words2000);
    const baseBytes = new TextEncoder().encode(base).byteLength;
    const content = base + ' '.repeat(2 * 1024 * 1024 - baseBytes);
    expect(new TextEncoder().encode(content).byteLength).toBe(2 * 1024 * 1024);
    const ok = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/import`, { format: 'json', content });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ added: 2000, skipped: 0, invalid: [], total: 2000, pendingEnrichment: 0 });
    expect(await countWords(bank.id)).toBe(2000);
  });

  it('exports JSON and CSV with attachments and round-trips CSV', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie, { title: '导出词库', description: '导出描述' });
    await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, {
      words: [
        { headword: 'apple', meaningZh: '苹果', phoneticUs: '/ˈæpl/', phoneticUk: '/ˈæpl/', pos: 'n.' },
        { headword: 'banana', meaningZh: '香蕉，芭蕉', pos: 'n.' },
        { headword: 'cherry', meaningZh: '带"引号"\n和换行' },
      ],
    });
    const start = Date.now();
    const jsonRes = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}/export`);
    const end = Date.now();
    expect(jsonRes.status).toBe(200);
    expect(String(jsonRes.res.headers.get('content-type'))).toContain('application/json');
    expect(jsonRes.res.headers.get('content-disposition')).toBe(`attachment; filename="wordbook-${bank.id}.json"`);
    expect(jsonRes.res.headers.get('cache-control')).toBe('no-store');
    expect(jsonRes.body).toMatchObject({ schemaVersion: 1, title: '导出词库', description: '导出描述' });
    const exportedAt = Date.parse(jsonRes.body.exportedAt);
    expect(Number.isFinite(exportedAt)).toBe(true);
    expect(exportedAt).toBeGreaterThanOrEqual(start - 5000);
    expect(exportedAt).toBeLessThanOrEqual(end + 5000);
    expect(jsonRes.body.words).toEqual([
      { headword: 'apple', phoneticUs: '/ˈæpl/', phoneticUk: '/ˈæpl/', pos: 'n.', meaningZh: '苹果' },
      { headword: 'banana', phoneticUs: null, phoneticUk: null, pos: 'n.', meaningZh: '香蕉，芭蕉' },
      { headword: 'cherry', phoneticUs: null, phoneticUk: null, pos: null, meaningZh: '带"引号"\n和换行' },
    ]);
    expect((await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}/export?format=json`)).body.schemaVersion).toBe(1);

    const csvRes = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}/export?format=csv`);
    expect(csvRes.status).toBe(200);
    expect(String(csvRes.res.headers.get('content-type'))).toContain('text/csv');
    expect(csvRes.res.headers.get('content-disposition')).toBe(`attachment; filename="wordbook-${bank.id}.csv"`);
    // Response.text() strips the UTF-8 BOM, so assert the BOM on the raw bytes.
    const rawCsv = await request(`/api/custom-banks/${bank.id}/export?format=csv`, { cookie: alice.cookie });
    const rawBytes = new Uint8Array(await rawCsv.arrayBuffer());
    expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const bodyText = csvRes.text;
    expect(bodyText.split('\r\n')[0]).toBe('headword,phoneticUs,phoneticUk,pos,meaningZh');
    const target = await createBank(alice.cookie, { title: '目标词库' });
    const imported = await call(alice.cookie, 'POST', `/api/custom-banks/${target.id}/import`, { format: 'csv', content: bodyText });
    expect(imported.status).toBe(200);
    expect(imported.body).toMatchObject({ added: 3, skipped: 0, total: 3, pendingEnrichment: 0 });
    const detail = await call(alice.cookie, 'GET', `/api/custom-banks/${target.id}`);
    expect(
      detail.body.words.map((w: any) => ({
        headword: w.headword, phoneticUs: w.phoneticUs, phoneticUk: w.phoneticUk, pos: w.pos, meaningZh: w.meaningZh,
      })),
    ).toEqual(jsonRes.body.words);
    const badFormat = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}/export?format=xml`);
    expect(badFormat.status).toBe(400);
    expect(badFormat.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('custom banks: enrichment retry', () => {
  it('retries failed enrichment via POST enrich and reports how many words were queued', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
    lookupImpl = (word) => (word === 'mystery' || word === 'riddle' ? null : defaultEnrichment(word));
    await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: ['mystery', 'riddle', 'known'] });
    const detail = await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`);
    const byName: Record<string, any> = {};
    for (const word of detail.body.words) byName[word.headword] = word;
    await waitFor(async () => {
      const m = await wordRow(byName.mystery.id);
      const r = await wordRow(byName.riddle.id);
      const k = await wordRow(byName.known.id);
      return m!.enrichment_status === 'failed' && r!.enrichment_status === 'failed' && k!.enrichment_status === 'done';
    }, 4000, 'initial failures');
    expect((await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`)).body.pendingEnrichment).toBe(0);
    lookupImpl = defaultEnrichment;
    const enrich = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/enrich`, {});
    expect(enrich.status).toBe(200);
    expect(enrich.body).toEqual({ queued: 2 });
    await waitFor(async () => {
      const m = await wordRow(byName.mystery.id);
      const r = await wordRow(byName.riddle.id);
      return m!.enrichment_status === 'done' && r!.enrichment_status === 'done';
    }, 4000, 'retry success');
    expect((await wordRow(byName.mystery.id))!.meaning_zh).toBe('mystery 的释义');
    expect((await wordRow(byName.riddle.id))!.meaning_zh).toBe('riddle 的释义');
    expect((await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/enrich`, {})).body).toEqual({ queued: 0 });
  });

  it('marks words failed when lookup throws and keeps serving requests', async () => {
    const alice = await setupUser();
    const bank = await createBank(alice.cookie);
    lookupImpl = () => {
      throw new Error('lookup exploded');
    };
    const add = await call(alice.cookie, 'POST', `/api/custom-banks/${bank.id}/words`, { words: ['boom'] });
    expect(add.status).toBe(200);
    const id = (await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`)).body.words[0].id as number;
    await waitFor(async () => (await wordRow(id))!.enrichment_status === 'failed', 4000, 'failed status');
    expect((await wordRow(id))!.meaning_zh).toBe('');
    expect((await call(alice.cookie, 'GET', `/api/custom-banks/${bank.id}`)).status).toBe(200);
  });
});
