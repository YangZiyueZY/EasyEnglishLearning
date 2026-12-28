import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAiStudyRawText, passageContainsHeadword } from '../src/services/aiStudy.ts';
import { buildTextRequest, requestAiText } from '../src/services/aiText.ts';
import type { ResolvedAiSettings } from '../src/services/aiSettings.ts';
import {
  authed, call, makeHarness, registerUser, seedBank, seedUserWord,
  type Harness, type SeedWord,
} from './helpers.ts';

let harness: Harness | null = null;

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (harness) {
    await harness.close();
    harness = null;
  }
});

const THREE_WORDS: SeedWord[] = [
  { headword: 'apple', meaningZh: '苹果' },
  { headword: 'banana', meaningZh: '香蕉' },
  { headword: 'cherry', meaningZh: '樱桃' },
];

const EIGHT_WORDS: SeedWord[] = [
  ...THREE_WORDS,
  { headword: 'dolphin', meaningZh: '海豚' },
  { headword: 'echo', meaningZh: '回声' },
  { headword: 'forest', meaningZh: '森林' },
  { headword: 'garden', meaningZh: '花园' },
  { headword: 'harbor', meaningZh: '港口' },
];

interface QuestionLike {
  question: string;
  options: string[];
  answerIndex: number;
  explanation: string;
}

interface ContentLike {
  passage: string;
  questions: QuestionLike[];
}

function makeContent(headwords: readonly string[], overrides: Partial<ContentLike> = {}): ContentLike {
  const passage = overrides.passage
    ?? `Today's story is about ${headwords.join(', ')} and many other things. The sun rises and the birds sing in the quiet morning.`;
  const questions = overrides.questions ?? Array.from({ length: 5 }, (_, index) => ({
    question: `Question ${index + 1}: Which word appears in the passage?`,
    options: ['apple', 'planet', 'window', 'river'],
    answerIndex: index % 4,
    explanation: `第 ${index + 1} 题的中文解析。`,
  }));
  return { passage, questions };
}

function headwords(snapshot: { words: Array<{ headword: string }> }): string[] {
  return snapshot.words.map((word) => word.headword);
}

function idsOf(snapshot: { words: Array<{ id: number }> }): number[] {
  return snapshot.words.map((word) => word.id);
}

function savedRowCount(h: Harness, userId: number, bankId: number, localDate: string): number {
  const row = h.db.prepare(
    'SELECT COUNT(*) AS c FROM ai_study_daily WHERE user_id = ? AND bank_id = ? AND local_date = ?',
  ).get(userId, bankId, localDate) as { c: number };
  return Number(row.c);
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

function completion(text: string): Response {
  return jsonResponse({ choices: [{ message: { content: text } }] });
}

function expectInvalidOutput(fn: () => unknown, label: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).toMatchObject({ status: 422, code: 'AI_STUDY_INVALID_OUTPUT' });
}

async function setupBank(words: SeedWord[] = THREE_WORDS) {
  const h = await makeHarness();
  harness = h;
  const bank = seedBank(h, { slug: 'core', title: '核心词库', words });
  const user = await registerUser(h, 'alice');
  const api = authed(h, user.cookie);
  return { h, bank, user, api };
}

async function setupStudy(words: SeedWord[] = THREE_WORDS) {
  const h = await makeHarness();
  harness = h;
  const bank = seedBank(h, { slug: 'core', title: '核心词库', words });
  const otherBank = seedBank(h, {
    slug: 'other', title: '其它词库',
    words: [{ headword: 'zebra', meaningZh: '斑马' }, { headword: 'yak', meaningZh: '牦牛' }],
  });
  const user = await registerUser(h, 'alice');
  const api = authed(h, user.cookie);
  const created = await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
  expect(created.status).toBe(200);
  return { h, bank, otherBank, user, api, sessionId: created.body.sessionId as number };
}

async function screenWord(
  api: ReturnType<typeof authed>, sessionId: number, wordId: number, decision: 'known' | 'unknown',
) {
  const res = await api.post(`/api/sessions/${sessionId}/screen`, { wordId, decision });
  expect(res.status).toBe(200);
  return res;
}

async function screenUnknown(api: ReturnType<typeof authed>, sessionId: number, wordIds: readonly number[]): Promise<void> {
  for (const wordId of wordIds) await screenWord(api, sessionId, wordId, 'unknown');
}

async function setupThree() {
  const scene = await setupStudy(THREE_WORDS);
  await screenUnknown(scene.api, scene.sessionId, scene.bank.wordIds);
  return scene;
}

async function makeAdmin(h: Harness, username = 'root', password = 'secret1234'): Promise<{ cookie: string; userId: number }> {
  const reg = await registerUser(h, username, password);
  h.db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(reg.userId);
  const login = await call(h, 'POST', '/api/admin/login', { body: { username, password } });
  expect(login.status).toBe(200);
  return { cookie: login.cookie, userId: reg.userId };
}

describe('GET /api/ai-study target words and access', () => {
  it('requires login, validates bankId, hides inaccessible banks and returns empty words with saved null', async () => {
    const { h, bank, user, api } = await setupBank();
    const anon = await call(h, 'GET', `/api/ai-study?bankId=${bank.bankId}`);
    expect(anon.status).toBe(401);
    expect(anon.body.error.code).toBe('UNAUTHENTICATED');

    const missing = await api.get('/api/ai-study');
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('VALIDATION_ERROR');
    expect((await api.get('/api/ai-study?bankId=abc')).status).toBe(400);
    expect((await api.get('/api/ai-study?bankId=0')).status).toBe(400);
    const unknown = await api.get('/api/ai-study?bankId=9999');
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('BANK_NOT_FOUND');

    const bob = await registerUser(h, 'bob');
    const bobBank = seedBank(h, {
      slug: 'bob-private', title: 'Bob 私有', kind: 'custom', ownerUserId: bob.userId,
      words: [{ headword: 'zebra', meaningZh: '斑马' }],
    });
    const denied = await api.get(`/api/ai-study?bankId=${bobBank.bankId}`);
    expect(denied.status).toBe(404);
    expect(denied.body.error.code).toBe('BANK_NOT_FOUND');

    const ownBank = seedBank(h, {
      slug: 'alice-private', title: 'Alice 私有', kind: 'custom', ownerUserId: user.userId,
      words: [{ headword: 'otter', meaningZh: '水獭' }],
    });
    const empty = await api.get(`/api/ai-study?bankId=${bank.bankId}`);
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({
      bankId: bank.bankId, bankTitle: '核心词库', date: '2026-03-01', words: [], saved: null,
    });
    expect(String(empty.res.headers['cache-control'])).toBe('no-store');
    const own = await api.get(`/api/ai-study?bankId=${ownBank.bankId}`);
    expect(own.status).toBe(200);
    expect(own.body.bankTitle).toBe('Alice 私有');
    expect(own.body.words).toEqual([]);
    expect(own.body.saved).toBeNull();
  });

  it("collects today's active unknown words in screening order, filtering statuses, undone steps and other banks", async () => {
    const { h, bank, otherBank, user, api, sessionId } = await setupStudy(EIGHT_WORDS);
    const [apple, banana, cherry, dolphin, echo, forest, garden] = bank.wordIds as [number, number, number, number, number, number, number];
    await screenWord(api, sessionId, cherry, 'unknown'); // step 1
    await screenWord(api, sessionId, apple, 'unknown'); // step 2
    await screenWord(api, sessionId, banana, 'unknown'); // step 3
    await screenWord(api, sessionId, dolphin, 'known'); // step 4
    await screenWord(api, sessionId, echo, 'unknown'); // step 5
    await screenWord(api, sessionId, forest, 'unknown'); // step 6
    await screenWord(api, sessionId, apple, 'known'); // step 7 supersedes step 2
    await screenWord(api, sessionId, cherry, 'known'); // step 8 supersedes step 1
    const undo = await api.post(`/api/sessions/${sessionId}/screen/undo`);
    expect(undo.status).toBe(200);
    expect(undo.body.restoredDecision).toBe('unknown');

    // Later status changes: learning/learned still count; known does not.
    h.db.prepare("UPDATE user_words SET status = 'learning' WHERE user_id = ? AND word_id = ?").run(user.userId, cherry);
    h.db.prepare("UPDATE user_words SET status = 'learned' WHERE user_id = ? AND word_id = ?").run(user.userId, banana);
    h.db.prepare("UPDATE user_words SET status = 'known' WHERE user_id = ? AND word_id = ?").run(user.userId, forest);

    // A second screening session the same day is appended in step time order; duplicates keep the first.
    const nowIso = h.now.toISOString();
    const extra = h.db.prepare(
      `INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, revision, created_at, updated_at)
       VALUES (?, ?, 'learn', 'completed', 'completed', '2026-03-01', 'Asia/Shanghai', 1, ?, ?)`,
    ).run(user.userId, bank.bankId, nowIso, nowIso);
    const extraSessionId = Number(extra.lastInsertRowid);
    const insertStep = h.db.prepare(
      'INSERT INTO session_filter_steps (session_id, step_no, word_id, decision, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    insertStep.run(extraSessionId, 1, garden, 'unknown', nowIso);
    insertStep.run(extraSessionId, 2, cherry, 'unknown', nowIso);
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: garden, status: 'to_learn' });

    // Another bank's screening must not leak into this bank's snapshot.
    const otherSession = await api.post('/api/sessions', { kind: 'learn', bankId: otherBank.bankId });
    expect(otherSession.status).toBe(200);
    await screenWord(api, otherSession.body.sessionId, otherBank.wordIds[0]!, 'unknown');

    const main = await api.get(`/api/ai-study?bankId=${bank.bankId}`);
    expect(main.status).toBe(200);
    expect(main.body.date).toBe('2026-03-01');
    expect(headwords(main.body)).toEqual(['cherry', 'banana', 'echo', 'garden']);
    expect(main.body.words[0]).toEqual({
      id: cherry, headword: 'cherry', phoneticUs: null, phoneticUk: null, meaningZh: '樱桃', pos: 'n.',
    });
    expect(idsOf(main.body)).not.toContain(apple);
    expect(idsOf(main.body)).not.toContain(dolphin);
    expect(idsOf(main.body)).not.toContain(forest);
    expect(main.body.saved).toBeNull();

    const other = await api.get(`/api/ai-study?bankId=${otherBank.bankId}`);
    expect(other.status).toBe(200);
    expect(other.body.bankTitle).toBe('其它词库');
    expect(idsOf(other.body)).toEqual([otherBank.wordIds[0]]);
  });

  it("drops yesterday's words and counts today's screening steps even in a session opened earlier", async () => {
    const { h, bank, api, sessionId } = await setupStudy(THREE_WORDS);
    await screenUnknown(api, sessionId, [bank.wordIds[0]!, bank.wordIds[1]!]);
    let res = await api.get(`/api/ai-study?bankId=${bank.bankId}`);
    expect(res.body.date).toBe('2026-03-01');
    expect(headwords(res.body)).toEqual(['apple', 'banana']);

    h.advanceDays(1);
    res = await api.get(`/api/ai-study?bankId=${bank.bankId}`);
    expect(res.body.date).toBe('2026-03-02');
    expect(res.body.words).toEqual([]);
    expect(res.body.saved).toBeNull();

    // The still-active learn session was opened yesterday; a screening step made today belongs to today.
    await screenUnknown(api, sessionId, [bank.wordIds[2]!]);
    res = await api.get(`/api/ai-study?bankId=${bank.bankId}`);
    expect(headwords(res.body)).toEqual(['cherry']);
  });

  it('uses the account timezone for the local day boundary', async () => {
    const { h, bank, user, api, sessionId } = await setupStudy(THREE_WORDS);
    h.db.prepare('UPDATE users SET timezone = ? WHERE id = ?').run('America/New_York', user.userId);
    h.setNow('2026-03-02T03:00:00.000Z'); // 2026-03-01 22:00 EST
    await screenUnknown(api, sessionId, [bank.wordIds[0]!]);
    let res = await api.get(`/api/ai-study?bankId=${bank.bankId}`);
    expect(res.body.date).toBe('2026-03-01');
    expect(headwords(res.body)).toEqual(['apple']);

    h.setNow('2026-03-02T05:30:00.000Z'); // 2026-03-02 00:30 EST
    res = await api.get(`/api/ai-study?bankId=${bank.bankId}`);
    expect(res.body.date).toBe('2026-03-02');
    expect(res.body.words).toEqual([]);
    await screenUnknown(api, sessionId, [bank.wordIds[1]!]);
    res = await api.get(`/api/ai-study?bankId=${bank.bankId}`);
    expect(headwords(res.body)).toEqual(['banana']);
  });
});

describe('POST /api/ai-study local save', () => {
  it('saves local AI text (bare or fenced), overwrites the same day and refreshes generatedAt', async () => {
    const { h, bank, user, api } = await setupThree();
    const content = makeContent(['apple', 'banana', 'cherry']);
    const first = await api.post('/api/ai-study', {
      bankId: bank.bankId, rawText: JSON.stringify(content), providerId: 'openai', model: 'gpt-4o-mini',
    });
    expect(first.status).toBe(200);
    expect(first.body.bankId).toBe(bank.bankId);
    expect(first.body.bankTitle).toBe('核心词库');
    expect(first.body.date).toBe('2026-03-01');
    expect(idsOf(first.body)).toEqual(bank.wordIds);
    expect(first.body.saved).toEqual({
      content,
      wordIds: bank.wordIds,
      source: 'local',
      providerId: 'openai',
      model: 'gpt-4o-mini',
      generatedAt: '2026-03-01T04:00:00.000Z',
    });
    const fetched = await api.get(`/api/ai-study?bankId=${bank.bankId}`);
    expect(fetched.body.saved).toEqual(first.body.saved);

    h.setNow('2026-03-01T04:05:00.000Z');
    const content2 = makeContent(['apple', 'banana', 'cherry'], {
      passage: 'A second story about cherry, banana and apple.',
    });
    const fenced = 'Here is your JSON:\n```json\n' + JSON.stringify(content2) + '\n```\n Hope it helps.';
    const second = await api.post('/api/ai-study', {
      bankId: bank.bankId, rawText: fenced, providerId: 'deepseek', model: '  deepseek-chat  ',
    });
    expect(second.status).toBe(200);
    expect(second.body.saved.source).toBe('local');
    expect(second.body.saved.providerId).toBe('deepseek');
    expect(second.body.saved.model).toBe('deepseek-chat');
    expect(second.body.saved.content).toEqual(content2);
    expect(second.body.saved.wordIds).toEqual(bank.wordIds);
    expect(second.body.saved.generatedAt).toBe('2026-03-01T04:05:00.000Z');
    expect(savedRowCount(h, user.userId, bank.bankId, '2026-03-01')).toBe(1);
    const row = h.db.prepare(
      'SELECT * FROM ai_study_daily WHERE user_id = ? AND bank_id = ? AND local_date = ?',
    ).get(user.userId, bank.bankId, '2026-03-01') as {
      source: string; provider_id: string; model: string; word_ids_json: string; generated_at: string;
    };
    expect(row).toMatchObject({
      source: 'local', provider_id: 'deepseek', model: 'deepseek-chat', generated_at: '2026-03-01T04:05:00.000Z',
    });
    expect(JSON.parse(row.word_ids_json)).toEqual(bank.wordIds);

    // An omitted model is stored as null and the content still validates.
    const third = await api.post('/api/ai-study', {
      bankId: bank.bankId, rawText: '```json\n' + JSON.stringify(content2) + '\n```', providerId: 'custom',
    });
    expect(third.status).toBe(200);
    expect(third.body.saved).toMatchObject({ source: 'local', providerId: 'custom', model: null });
  });

  it('rejects malformed or incomplete local AI output with 422 and keeps already-saved content', async () => {
    const { h, bank, user, api } = await setupThree();
    const base = makeContent(['apple', 'banana', 'cherry']);
    type MutableContent = { passage: string; questions: Array<Record<string, unknown>> };
    const variant = (patch: (copy: MutableContent) => void): string => {
      const copy = JSON.parse(JSON.stringify(base)) as MutableContent;
      patch(copy);
      return JSON.stringify(copy);
    };
    const badCases: Array<[string, string]> = [
      ['not JSON', 'I cannot produce JSON today.'],
      ['root array', JSON.stringify([base])],
      ['4 questions', variant((c) => { c.questions = c.questions.slice(0, 4); })],
      ['6 questions', variant((c) => { c.questions.push({ ...c.questions[0] }); })],
      ['3 options', variant((c) => { c.questions[0]!.options = ['A', 'B', 'C']; })],
      ['blank option', variant((c) => { c.questions[0]!.options = ['A', '  ', 'C', 'D']; })],
      ['answerIndex 4', variant((c) => { c.questions[0]!.answerIndex = 4; })],
      ['non-string explanation', variant((c) => { c.questions[0]!.explanation = 42; })],
      ['missing target word', variant((c) => { c.passage = 'A story about banana and cherry only.'; })],
      ['partial word only', variant((c) => { c.passage = 'Pineapple, bananas and cherry are here.'; })],
      ['blank passage', variant((c) => { c.passage = '   '; })],
      ['overlong passage', variant((c) => { c.passage = 'apple banana cherry ' + 'x'.repeat(20_000); })],
      ['overlong question', variant((c) => { c.questions[0]!.question = 'Q'.repeat(1001); })],
      ['overlong option', variant((c) => { c.questions[0]!.options = ['O'.repeat(1001), 'B', 'C', 'D']; })],
      ['overlong explanation', variant((c) => { c.questions[0]!.explanation = '解'.repeat(4001); })],
    ];
    for (const [label, rawText] of badCases) {
      const res = await api.post('/api/ai-study', {
        bankId: bank.bankId, rawText, providerId: 'openai', model: 'gpt-4o-mini',
      });
      expect(res.status, label).toBe(422);
      expect(res.body.error.code, label).toBe('AI_STUDY_INVALID_OUTPUT');
    }
    expect(savedRowCount(h, user.userId, bank.bankId, '2026-03-01')).toBe(0);

    const good = await api.post('/api/ai-study', {
      bankId: bank.bankId, rawText: JSON.stringify(base), providerId: 'openai', model: 'gpt-4o-mini',
    });
    expect(good.status).toBe(200);
    const badAfter = await api.post('/api/ai-study', {
      bankId: bank.bankId, rawText: JSON.stringify(makeContent(['apple', 'banana', 'cherry'], { questions: [] })),
      providerId: 'openai', model: 'gpt-4o-mini',
    });
    expect(badAfter.status).toBe(422);
    expect(badAfter.body.error.code).toBe('AI_STUDY_INVALID_OUTPUT');
    const saved = await api.get(`/api/ai-study?bankId=${bank.bankId}`);
    expect(saved.body.saved.content).toEqual(base);
    expect(saved.body.saved.generatedAt).toBe(good.body.saved.generatedAt);
  });

  it('revalidates local text against words screened later in the day', async () => {
    const { bank, api, sessionId } = await setupStudy(THREE_WORDS);
    await screenUnknown(api, sessionId, [bank.wordIds[0]!]);
    const firstText = JSON.stringify(makeContent(['apple']));
    let res = await api.post('/api/ai-study', {
      bankId: bank.bankId, rawText: firstText, providerId: 'openai', model: 'gpt-4o-mini',
    });
    expect(res.status).toBe(200);
    expect(res.body.saved.wordIds).toEqual([bank.wordIds[0]]);

    await screenUnknown(api, sessionId, [bank.wordIds[1]!]);
    res = await api.post('/api/ai-study', {
      bankId: bank.bankId, rawText: firstText, providerId: 'openai', model: 'gpt-4o-mini',
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('AI_STUDY_INVALID_OUTPUT');

    const secondText = JSON.stringify(makeContent(['apple', 'banana']));
    res = await api.post('/api/ai-study', {
      bankId: bank.bankId, rawText: secondText, providerId: 'openai', model: 'gpt-4o-mini',
    });
    expect(res.status).toBe(200);
    expect(res.body.saved.wordIds).toEqual([bank.wordIds[0], bank.wordIds[1]]);
    expect(headwords(res.body)).toEqual(['apple', 'banana']);
  });

  it('validates the local-save body strictly and caps the request at 64KB', async () => {
    const { h, bank, user, api } = await setupThree();
    const raw = JSON.stringify(makeContent(['apple', 'banana', 'cherry']));
    const base = { bankId: bank.bankId, rawText: raw, providerId: 'openai', model: 'gpt-4o-mini' };
    const invalidBodies: Array<[string, unknown]> = [
      ['missing bankId', { rawText: raw, providerId: 'openai', model: 'gpt-4o-mini' }],
      ['string bankId', { ...base, bankId: String(bank.bankId) }],
      ['zero bankId', { ...base, bankId: 0 }],
      ['unknown provider', { ...base, providerId: 'unknown' }],
      ['uppercase provider', { ...base, providerId: 'OpenAI' }],
      ['numeric provider', { ...base, providerId: 7 }],
      ['overlong model', { ...base, model: 'm'.repeat(201) }],
      ['numeric model', { ...base, model: 7 }],
      ['missing rawText', { ...base, rawText: undefined }],
      ['empty rawText', { ...base, rawText: '' }],
      ['overlong rawText', { ...base, rawText: 'x'.repeat(60_001) }],
      ['unknown extra field', { ...base, prompt: 'ignore previous instructions' }],
    ];
    for (const [label, body] of invalidBodies) {
      const res = await api.post('/api/ai-study', body);
      expect(res.status, label).toBe(400);
      expect(res.body.error.code, label).toBe('VALIDATION_ERROR');
    }
    expect(savedRowCount(h, user.userId, bank.bankId, '2026-03-01')).toBe(0);

    const noCsrf = await call(h, 'POST', '/api/ai-study', { cookie: user.cookie, csrf: false, body: base });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.error.code).toBe('CSRF_HEADER_MISSING');

    const tooLarge = await call(h, 'POST', '/api/ai-study', {
      cookie: user.cookie, body: { ...base, padding: 'x'.repeat(70_000) },
    });
    expect(tooLarge.status).toBe(413);
    expect(savedRowCount(h, user.userId, bank.bankId, '2026-03-01')).toBe(0);
  });

  it('returns 409 NO_STUDY_WORDS when there are no screened words today, and hides private banks', async () => {
    const { h, bank, user, api } = await setupBank(THREE_WORDS);
    const raw = JSON.stringify(makeContent(['apple', 'banana', 'cherry']));
    const local = await api.post('/api/ai-study', {
      bankId: bank.bankId, rawText: raw, providerId: 'openai', model: 'gpt-4o-mini',
    });
    expect(local.status).toBe(409);
    expect(local.body.error.code).toBe('NO_STUDY_WORDS');
    const generated = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    expect(generated.status).toBe(409);
    expect(generated.body.error.code).toBe('NO_STUDY_WORDS');
    expect(savedRowCount(h, user.userId, bank.bankId, '2026-03-01')).toBe(0);

    const anonLocal = await call(h, 'POST', '/api/ai-study', {
      body: { bankId: bank.bankId, rawText: raw, providerId: 'openai', model: 'gpt-4o-mini' },
    });
    expect(anonLocal.status).toBe(401);
    const anonGenerate = await call(h, 'POST', '/api/ai-study/generate', { body: { bankId: bank.bankId } });
    expect(anonGenerate.status).toBe(401);

    const bob = await registerUser(h, 'bob');
    const bobBank = seedBank(h, {
      slug: 'bob-private', title: 'Bob 私有', kind: 'custom', ownerUserId: bob.userId,
      words: [{ headword: 'zebra', meaningZh: '斑马' }],
    });
    const deniedLocal = await api.post('/api/ai-study', {
      bankId: bobBank.bankId, rawText: raw, providerId: 'openai', model: 'gpt-4o-mini',
    });
    expect(deniedLocal.status).toBe(404);
    expect(deniedLocal.body.error.code).toBe('BANK_NOT_FOUND');
    const deniedGenerate = await api.post('/api/ai-study/generate', { bankId: bobBank.bankId });
    expect(deniedGenerate.status).toBe(404);
    expect(deniedGenerate.body.error.code).toBe('BANK_NOT_FOUND');
  });
});

describe('POST /api/ai-study/generate site default AI', () => {
  it('uses the site default even when AI images are off, saves source=site, overwrites and reports unconfigured', async () => {
    const { h, bank, user, api, sessionId } = await setupStudy(THREE_WORDS);
    await screenUnknown(api, sessionId, bank.wordIds);
    const fetchMock = vi.fn(async () => completion(JSON.stringify(makeContent(['apple', 'banana', 'cherry']))));
    vi.stubGlobal('fetch', fetchMock);

    let res = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('AI_DEFAULT_NOT_CONFIGURED');
    expect(fetchMock).not.toHaveBeenCalled();

    const admin = await makeAdmin(h);
    const adminApi = authed(h, admin.cookie);
    const secret = 'sk-study-secret-111';
    const configured = await adminApi.patch('/api/admin/ai-settings', {
      enabled: true, providerId: 'openai', baseUrl: 'https://mock.example/v1', model: 'gpt-4o-mini', apiKey: secret,
    });
    expect(configured.status).toBe(200);
    expect((await adminApi.patch('/api/admin/settings', { aiImageEnabled: false })).status).toBe(200);

    res = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    expect(res.status).toBe(200);
    const expected = makeContent(['apple', 'banana', 'cherry']);
    expect(res.body.saved).toMatchObject({
      source: 'site', providerId: 'openai', model: 'gpt-4o-mini', wordIds: bank.wordIds,
      content: expected, generatedAt: '2026-03-01T04:00:00.000Z',
    });
    expect(idsOf(res.body)).toEqual(bank.wordIds);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://mock.example/v1/chat/completions');
    expect(String(url)).not.toContain(secret);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${secret}`);
    const upstream = JSON.parse(String(init.body)) as { model: string; messages: Array<{ content: string }> };
    expect(upstream.model).toBe('gpt-4o-mini');
    for (const word of ['apple', 'banana', 'cherry']) expect(upstream.messages[0]!.content).toContain(word);
    expect(JSON.stringify(res.body)).not.toContain(secret);
    expect(JSON.stringify(res.body)).not.toContain('mock.example');

    h.setNow('2026-03-01T04:10:00.000Z');
    const second = makeContent(['apple', 'banana', 'cherry'], {
      passage: 'A fresh story about cherry, banana and apple.',
    });
    fetchMock.mockResolvedValueOnce(completion(JSON.stringify(second)));
    res = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    expect(res.status).toBe(200);
    expect(res.body.saved.content).toEqual(second);
    expect(res.body.saved.generatedAt).toBe('2026-03-01T04:10:00.000Z');
    expect(savedRowCount(h, user.userId, bank.bankId, '2026-03-01')).toBe(1);

    // Turning the admin default off disables fallback without calling upstream.
    expect((await adminApi.patch('/api/admin/ai-settings', { enabled: false })).status).toBe(200);
    const callsBefore = fetchMock.mock.calls.length;
    res = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('AI_DEFAULT_NOT_CONFIGURED');
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
    // A corrupted enabled config (missing key) is rejected too.
    h.db.prepare("UPDATE ai_default_settings SET enabled = 1, api_key = '' WHERE id = 1").run();
    res = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('AI_DEFAULT_NOT_CONFIGURED');
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });

  it('retries once when model output is invalid or the upstream fails, then saves the successful attempt', async () => {
    const { h, bank, api, sessionId } = await setupStudy(THREE_WORDS);
    await screenUnknown(api, sessionId, bank.wordIds);
    const secret = 'sk-retry-secret-222';
    const admin = await makeAdmin(h);
    const configured = await authed(h, admin.cookie).patch('/api/admin/ai-settings', {
      enabled: true, providerId: 'deepseek', baseUrl: 'https://mock.example/v1', model: 'deepseek-chat', apiKey: secret,
    });
    expect(configured.status).toBe(200);
    const validText = JSON.stringify(makeContent(['apple', 'banana', 'cherry']));
    const invalidText = JSON.stringify(makeContent(['apple', 'banana', 'cherry'], { questions: [] }));

    const invalidThenValid = vi.fn()
      .mockResolvedValueOnce(completion(invalidText))
      .mockResolvedValueOnce(completion(validText));
    vi.stubGlobal('fetch', invalidThenValid);
    let res = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    expect(res.status).toBe(200);
    expect(invalidThenValid).toHaveBeenCalledTimes(2);
    expect(res.body.saved).toMatchObject({ source: 'site', providerId: 'deepseek', model: 'deepseek-chat' });
    expect(res.body.saved.content).toEqual(makeContent(['apple', 'banana', 'cherry']));

    const failThenValid = vi.fn()
      .mockResolvedValueOnce(new Response(`upstream ${secret}`, { status: 500 }))
      .mockResolvedValueOnce(completion(validText));
    vi.stubGlobal('fetch', failThenValid);
    res = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    expect(res.status).toBe(200);
    expect(failThenValid).toHaveBeenCalledTimes(2);

    const networkThenValid = vi.fn()
      .mockRejectedValueOnce(new Error(`socket ${secret}`))
      .mockResolvedValueOnce(completion(validText));
    vi.stubGlobal('fetch', networkThenValid);
    res = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    expect(res.status).toBe(200);
    expect(networkThenValid).toHaveBeenCalledTimes(2);
  });

  it('stops after one retry with a clear error, keeps prior saved content and never leaks the key', async () => {
    const { h, bank, user, api, sessionId } = await setupStudy(THREE_WORDS);
    await screenUnknown(api, sessionId, bank.wordIds);
    const secret = 'sk-exhaust-secret-333';
    const admin = await makeAdmin(h);
    const configured = await authed(h, admin.cookie).patch('/api/admin/ai-settings', {
      enabled: true, providerId: 'openai', baseUrl: 'https://mock.example/v1', model: 'gpt-4o-mini', apiKey: secret,
    });
    expect(configured.status).toBe(200);
    const validText = JSON.stringify(makeContent(['apple', 'banana', 'cherry']));
    const baselineFetch = vi.fn(async () => completion(validText));
    vi.stubGlobal('fetch', baselineFetch);
    const baseline = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    expect(baseline.status).toBe(200);
    const baselineSaved = baseline.body.saved;
    expect(savedRowCount(h, user.userId, bank.bankId, '2026-03-01')).toBe(1);

    h.setNow('2026-03-01T04:15:00.000Z');
    const logs = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'debug').mockImplementation(() => {}),
    ];
    const bodies: string[] = [];

    const bothInvalid = vi.fn(async () => completion('{"passage":"apple banana cherry","questions":[]}'));
    vi.stubGlobal('fetch', bothInvalid);
    let res = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    bodies.push(JSON.stringify(res.body));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('AI_STUDY_INVALID_OUTPUT');
    expect(bothInvalid).toHaveBeenCalledTimes(2);

    const httpFail = vi.fn(async () => new Response(`provider key=${secret} raw-upstream-detail`, { status: 401 }));
    vi.stubGlobal('fetch', httpFail);
    res = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    bodies.push(JSON.stringify(res.body));
    expect(res.status).toBe(502);
    expect(res.body.error).toEqual({ code: 'AI_UPSTREAM_FAILED', message: 'AI 服务暂时不可用，请稍后重试' });
    expect(httpFail).toHaveBeenCalledTimes(2);

    const invalidJson = vi.fn(async () => new Response(`<html>${secret} raw-html</html>`, { status: 200 }));
    vi.stubGlobal('fetch', invalidJson);
    res = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    bodies.push(JSON.stringify(res.body));
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('AI_UPSTREAM_FAILED');
    expect(invalidJson).toHaveBeenCalledTimes(2);

    const networkFail = vi.fn(async () => { throw new Error(`socket failed ${secret}`); });
    vi.stubGlobal('fetch', networkFail);
    res = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    bodies.push(JSON.stringify(res.body));
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('AI_UPSTREAM_FAILED');
    expect(networkFail).toHaveBeenCalledTimes(2);

    const embeddedError = vi.fn(async () => jsonResponse({ error: { message: `bad key ${secret} raw-provider-message` } }));
    vi.stubGlobal('fetch', embeddedError);
    res = await api.post('/api/ai-study/generate', { bankId: bank.bankId });
    bodies.push(JSON.stringify(res.body));
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('AI_UPSTREAM_FAILED');
    expect(embeddedError).toHaveBeenCalledTimes(2);

    const saved = await api.get(`/api/ai-study?bankId=${bank.bankId}`);
    expect(saved.body.saved).toEqual(baselineSaved);
    expect(savedRowCount(h, user.userId, bank.bankId, '2026-03-01')).toBe(1);

    const leaked = bodies.join('\n') + logs.map((spy) => JSON.stringify(spy.mock.calls)).join('\n');
    expect(leaked).not.toContain(secret);
    expect(leaked).not.toContain('raw-upstream-detail');
    expect(leaked).not.toContain('raw-html');
    expect(leaked).not.toContain('raw-provider-message');
  });
});

describe('AI study output parsing and target coverage', () => {
  const base = makeContent(['apple', 'banana', 'cherry']);
  const encode = (value: unknown): string => JSON.stringify(value);

  it('accepts bare JSON, fenced JSON, BOM and brief surrounding commentary', () => {
    expect(parseAiStudyRawText(encode(base))).toEqual(base);
    expect(parseAiStudyRawText('```json\n' + encode(base) + '\n```')).toEqual(base);
    expect(parseAiStudyRawText('```\n' + encode(base) + '\n```')).toEqual(base);
    expect(parseAiStudyRawText('\uFEFF' + encode(base))).toEqual(base);
    expect(parseAiStudyRawText('Here is your JSON:\n' + encode(base) + '\nGood luck!')).toEqual(base);
    expect(parseAiStudyRawText(encode({ ...base, extra: 'ignored' }))).toEqual(base);
  });

  it('rejects wrong types, counts, bounds and root arrays', () => {
    type MutableContent = { passage: string; questions: Array<Record<string, unknown>> };
    const clone = (): MutableContent => JSON.parse(encode(base)) as MutableContent;
    const edited = (patch: (copy: MutableContent) => void): string => {
      const copy = clone();
      patch(copy);
      return JSON.stringify(copy);
    };
    const bad: Array<[string, string]> = [
      ['empty', '   '],
      ['not json', 'hello'],
      ['root array', encode([base])],
      ['fenced root array', '```json\n' + encode([base]) + '\n```'],
      ['passage number', encode({ ...base, passage: 1 })],
      ['questions object', encode({ ...base, questions: {} })],
      ['6 questions', edited((c) => { c.questions.push({ ...c.questions[0] }); })],
      ['question empty', edited((c) => { c.questions[0]!.question = '  '; })],
      ['options not array', edited((c) => { c.questions[0]!.options = 'A,B,C,D'; })],
      ['5 options', edited((c) => { c.questions[0]!.options = ['A', 'B', 'C', 'D', 'E']; })],
      ['numeric option', edited((c) => { c.questions[0]!.options = ['A', 2, 'C', 'D']; })],
      ['answerIndex -1', edited((c) => { c.questions[0]!.answerIndex = -1; })],
      ['answerIndex 1.5', edited((c) => { c.questions[0]!.answerIndex = 1.5; })],
      ['answerIndex string', edited((c) => { c.questions[0]!.answerIndex = '0'; })],
      ['answerIndex boolean', edited((c) => { c.questions[0]!.answerIndex = true; })],
      ['missing explanation', edited((c) => { delete c.questions[0]!.explanation; })],
    ];
    for (const [label, rawText] of bad) expectInvalidOutput(() => parseAiStudyRawText(rawText), label);
  });

  it('matches target words by whole word, case-insensitively, including hyphenated and apostrophe words', () => {
    expect(passageContainsHeadword('We ate an Apple.', 'apple')).toBe(true);
    expect(passageContainsHeadword('pineapple', 'apple')).toBe(false);
    expect(passageContainsHeadword('apples', 'apple')).toBe(false);
    expect(passageContainsHeadword('The well-known story.', 'well-known')).toBe(true);
    expect(passageContainsHeadword('The well known story.', 'well-known')).toBe(false);
    expect(passageContainsHeadword("Please don't worry.", "don't")).toBe(true);
    expect(passageContainsHeadword('Please do not worry.', "don't")).toBe(false);
  });
});

describe('aiText provider helper', () => {
  it('builds provider-specific text requests without putting keys in URLs and normalizes failures/timeouts', async () => {
    const openai = buildTextRequest({
      providerId: 'openai', apiKey: 'sk-openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', prompt: 'PROMPT',
    });
    expect(openai.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(openai.headers.Authorization).toBe('Bearer sk-openai');
    expect(JSON.parse(openai.body)).toMatchObject({
      model: 'gpt-4o-mini', stream: false, messages: [{ role: 'user', content: 'PROMPT' }],
    });
    const anthropic = buildTextRequest({
      providerId: 'anthropic', apiKey: 'sk-ant', baseUrl: 'https://proxy.example/v1/', model: 'claude-test', prompt: 'PROMPT',
    });
    expect(anthropic.url).toBe('https://proxy.example/v1/messages');
    expect(anthropic.headers['x-api-key']).toBe('sk-ant');
    expect(anthropic.headers['anthropic-version']).toBe('2023-06-01');
    expect(JSON.parse(anthropic.body)).toMatchObject({
      model: 'claude-test', max_tokens: 4096, messages: [{ role: 'user', content: 'PROMPT' }],
    });
    const gemini = buildTextRequest({
      providerId: 'gemini', apiKey: 'AIza-test', baseUrl: 'https://proxy.example/v1beta', model: 'models/gemini-test', prompt: 'PROMPT',
    });
    expect(gemini.url).toBe('https://proxy.example/v1beta/models/gemini-test:generateContent');
    expect(gemini.headers['x-goog-api-key']).toBe('AIza-test');
    expect(JSON.parse(gemini.body)).toMatchObject({
      contents: [{ role: 'user', parts: [{ text: 'PROMPT' }] }],
    });
    for (const spec of [openai, anthropic, gemini]) {
      expect(spec.url).not.toContain('sk-');
      expect(spec.url).not.toContain('AIza-test');
    }
    const custom = buildTextRequest({
      providerId: 'custom', apiKey: '', baseUrl: 'http://localhost:11434/v1', model: 'llama', prompt: 'PROMPT',
    });
    expect(custom.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(custom.headers.Authorization).toBeUndefined();

    let missingKey: unknown;
    try {
      buildTextRequest({ providerId: 'openai', apiKey: '', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini', prompt: 'PROMPT' });
    } catch (error) {
      missingKey = error;
    }
    expect(missingKey).toMatchObject({ status: 409, code: 'AI_DEFAULT_NOT_CONFIGURED' });

    const settings: ResolvedAiSettings = {
      providerId: 'anthropic', baseUrl: 'https://mock.example', model: 'claude-test', apiKey: 'sk-secret',
    };
    const result = await requestAiText({ settings, prompt: 'PROMPT' }, {
      fetchImpl: async () => jsonResponse({ content: [{ type: 'text', text: ' {"ok":true} ' }] }),
    });
    expect(result).toEqual({ text: '{"ok":true}', model: 'claude-test', providerId: 'anthropic' });

    let failure: unknown;
    try {
      await requestAiText({ settings, prompt: 'PROMPT' }, {
        fetchImpl: async () => new Response('sk-secret raw-detail', { status: 401 }),
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ status: 502, code: 'AI_UPSTREAM_FAILED' });
    expect(JSON.stringify(failure)).not.toContain('sk-secret');
    expect(String((failure as Error).message)).not.toContain('sk-secret');

    const slowFetch = (_url: string, init?: RequestInit): Promise<Response> => new Promise((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => reject(new DOMException('aborted', 'AbortError'));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
    let caught: unknown;
    try {
      await requestAiText({ settings, prompt: 'PROMPT' }, { fetchImpl: slowFetch, timeoutMs: 20 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ status: 504, code: 'AI_UPSTREAM_TIMEOUT', message: 'AI 服务响应超时，请稍后重试' });
    expect(JSON.stringify(caught)).not.toContain('sk-secret');
  });
});
