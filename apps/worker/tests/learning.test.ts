import { beforeEach, describe, expect, it, vi } from 'vitest';

// Heavy HTTP flows plus parallel test files can exceed the 20s default; keep them deterministic.
vi.setConfig({ testTimeout: 60_000 });
import { addDays, antiOccurrencePlan, localDateOf } from '@easily/shared';
import { openPrimaryDb } from '../src/db.ts';
import { hashSessionToken } from '../src/auth/session.ts';
import {
  answerWord, completeSession, createSession, markHeard, readSession, screenWord, startRecognize, startTest, undoLastScreenStep,
} from '../src/services/sessions.ts';
import { getAntiToday } from '../src/services/anti.ts';
import type { UserRow } from '../src/types.ts';
import { registerUser, request, resetDatabase, testBindings } from './helpers.ts';

const env = testBindings;

beforeEach(async () => {
  await resetDatabase();
});

function todayShanghai(): string {
  return localDateOf(new Date(), 'Asia/Shanghai');
}

function makeWords(count: number, prefix = 'w') {
  return Array.from({ length: count }, (_, index) => ({
    headword: `${prefix}${String(index + 1).padStart(3, '0')}`,
    meaningZh: `${prefix}${index + 1} 的释义`,
  }));
}

interface SeedBankSpec {
  slug: string;
  title?: string;
  kind?: 'official' | 'custom';
  ownerUserId?: number | null;
  words: Array<{ headword: string; meaningZh?: string; rank?: number }>;
}

async function seedBank(spec: SeedBankSpec): Promise<{ bankId: number; wordIds: number[] }> {
  const createdAt = '2026-01-01T00:00:00.000Z';
  const info = await env.DB.prepare(
    'INSERT INTO banks (slug, title, description, sort_order, kind, owner_user_id, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(spec.slug, spec.title ?? spec.slug, '', 0, spec.kind ?? 'official', spec.ownerUserId ?? null, null, createdAt).run();
  const bankId = Number(info.meta.last_row_id);
  if (spec.words.length === 0) return { bankId, wordIds: [] };
  const db = openPrimaryDb(env.DB);
  const results = await db.batch(spec.words.map((word, index) => ({
    sql: `INSERT INTO words (bank_id, rank, headword, normalized, phonetic_us, phonetic_uk, meaning_zh, pos, definitions_json, examples_json, created_at)
          VALUES (?, ?, ?, ?, NULL, NULL, ?, 'n.', '[]', '[]', ?)`,
    params: [bankId, word.rank ?? index + 1, word.headword, word.headword.trim().toLowerCase(), word.meaningZh ?? `${word.headword} 的中文释义`, createdAt],
  })));
  return { bankId, wordIds: results.map((result) => Number(result.meta.last_row_id)) };
}

async function seedUser(username: string): Promise<{ userId: number; cookie: string }> {
  const nowIso = new Date().toISOString();
  const info = await env.DB.prepare(
    "INSERT INTO users (username, password_hash, timezone, role, created_at) VALUES (?, 'x', 'Asia/Shanghai', 'user', ?)",
  ).bind(username, nowIso).run();
  const userId = Number(info.meta.last_row_id);
  const token = `tok-${username}-${Math.random().toString(36).slice(2)}`;
  const expires = new Date(Date.now() + 7 * 86_400_000).toISOString();
  await env.DB.prepare('INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .bind(hashSessionToken(token), userId, nowIso, expires).run();
  return { userId, cookie: `ee_session=${token}` };
}

function authed(cookie: string) {
  return {
    get: (path: string) => request(path, { cookie }),
    post: (path: string, body: unknown = {}) => request(path, { cookie, body }),
  };
}

async function bodyOf(response: Response): Promise<any> {
  return await response.json();
}

async function seedUserWord(args: {
  userId: number; bankId: number; wordId: number; status: 'known' | 'to_learn' | 'learning' | 'learned';
  learnedOn?: string | null; firstQueuedAt?: string | null; firstHeardAt?: string | null; learnedAt?: string | null;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  const firstHeardAt = args.firstHeardAt !== undefined ? args.firstHeardAt : (args.status === 'learning' || args.status === 'learned' ? nowIso : null);
  const learnedAt = args.learnedAt !== undefined ? args.learnedAt : (args.status === 'learned' ? nowIso : null);
  await env.DB.prepare(
    `INSERT INTO user_words (user_id, word_id, bank_id, status, first_queued_at, first_heard_at, learned_on, learned_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(args.userId, args.wordId, args.bankId, args.status, args.firstQueuedAt ?? null, firstHeardAt, args.learnedOn ?? null, learnedAt, nowIso, nowIso).run();
}

async function seedAntiCycle(args: { userId: number; bankId: number; wordId: number; learnedOn: string }): Promise<number> {
  const nowIso = new Date().toISOString();
  const info = await env.DB.prepare('INSERT INTO anti_cycles (user_id, bank_id, word_id, base_on, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(args.userId, args.bankId, args.wordId, args.learnedOn, nowIso).run();
  const cycleId = Number(info.meta.last_row_id);
  const db = openPrimaryDb(env.DB);
  await db.batch(antiOccurrencePlan(args.learnedOn).map((plan) => ({
    sql: "INSERT INTO anti_occurrences (cycle_id, user_id, bank_id, word_id, day_index, due_on, status) VALUES (?, ?, ?, ?, ?, ?, 'pending')",
    params: [cycleId, args.userId, args.bankId, args.wordId, plan.dayIndex, plan.dueOn],
  })));
  return cycleId;
}

async function seedLearnedWord(args: { userId: number; bankId: number; wordId: number; learnedOn: string }): Promise<number> {
  await seedUserWord({ ...args, status: 'learned' });
  return await seedAntiCycle(args);
}

async function runLearnFlow(api: ReturnType<typeof authed>, bankId: number, wordIds: number[], answer: 'known' | 'forgot' = 'known'): Promise<number> {
  const created = await api.post('/api/sessions', { kind: 'learn', bankId });
  expect(created.status).toBe(200);
  const sessionId = (await bodyOf(created)).sessionId as number;
  for (const wordId of wordIds) {
    const res = await api.post(`/api/sessions/${sessionId}/screen`, { wordId, decision: 'unknown' });
    expect(res.status).toBe(200);
  }
  const recognizing = await api.post(`/api/sessions/${sessionId}/start-recognize`);
  expect(recognizing.status).toBe(200);
  for (const wordId of wordIds) {
    const res = await api.post(`/api/sessions/${sessionId}/heard`, { wordId });
    expect(res.status).toBe(200);
  }
  const testing = await api.post(`/api/sessions/${sessionId}/start-test`);
  expect(testing.status).toBe(200);
  for (const wordId of wordIds) {
    const res = await api.post(`/api/sessions/${sessionId}/answer`, { wordId, result: answer });
    expect(res.status).toBe(200);
  }
  const completed = await api.post(`/api/sessions/${sessionId}/complete`);
  expect(completed.status).toBe(200);
  return sessionId;
}

describe('home and registration', () => {
  it('returns the home dashboard after registration and enforces access', async () => {
    const bank = await seedBank({ slug: 'core', title: '核心词库', words: makeWords(3) });
    const reg = await registerUser('alice');
    const api = authed(reg.cookie);
    const res = await api.get(`/api/banks/${bank.bankId}/home`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await bodyOf(res);
    expect(body.bank).toEqual({
      id: bank.bankId, slug: 'core', title: '核心词库', description: '', wordCount: 3,
      kind: 'official', ownerUserId: null, version: null,
    });
    expect(body.stats).toEqual({
      total: 3, known: 0, toLearn: 0, learning: 0, learned: 0, unseen: 3,
      inLearning: 0, learnedTotal: 0, remaining: 3, todayLearned: 0,
    });
    expect(body.activeSessions).toEqual({ learn: null, review: null, anti: null });
    expect(body.reviewPool).toEqual({ mCount: 0, pCount: 0, total: 0 });
    expect(body.today).toBe(todayShanghai());
    expect(body.anti).toEqual({
      localDate: todayShanghai(), status: 'none', dueCount: 0, overdueCount: 0, activeSessionId: null, todayReport: null,
    });

    const anon = await request(`/api/banks/${bank.bankId}/home`);
    expect(anon.status).toBe(401);
    expect((await bodyOf(anon)).error.code).toBe('UNAUTHENTICATED');
    const missing = await api.get('/api/banks/99999/home');
    expect(missing.status).toBe(404);
    expect((await bodyOf(missing)).error.code).toBe('BANK_NOT_FOUND');
    const bob = await registerUser('bob');
    const custom = await seedBank({ slug: 'bob-custom', kind: 'custom', ownerUserId: bob.body.user.id, words: makeWords(1, 'c') });
    const denied = await api.get(`/api/banks/${custom.bankId}/home`);
    expect(denied.status).toBe(404);
  });

  it('computes status buckets and review pool summaries for the current user only', async () => {
    const bank = await seedBank({ slug: 'core', title: '核心词库', words: makeWords(12) });
    const alice = await seedUser('alice');
    const bob = await seedUser('bob');
    const api = authed(alice.cookie);
    const created = await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
    const sessionId = (await bodyOf(created)).sessionId as number;
    for (const wordId of bank.wordIds.slice(0, 2)) {
      expect((await api.post(`/api/sessions/${sessionId}/screen`, { wordId, decision: 'known' })).status).toBe(200);
    }
    for (const wordId of bank.wordIds.slice(2, 7)) {
      expect((await api.post(`/api/sessions/${sessionId}/screen`, { wordId, decision: 'unknown' })).status).toBe(200);
    }
    expect((await api.post(`/api/sessions/${sessionId}/start-recognize`)).status).toBe(200);
    for (const wordId of bank.wordIds.slice(2, 5)) {
      expect((await api.post(`/api/sessions/${sessionId}/heard`, { wordId })).status).toBe(200);
    }
    const home = await api.get(`/api/banks/${bank.bankId}/home`);
    const body = await bodyOf(home);
    expect(body.stats).toEqual({
      total: 12, known: 2, toLearn: 2, learning: 3, learned: 0, unseen: 5,
      inLearning: 3, learnedTotal: 5, remaining: 7, todayLearned: 3,
    });
    expect(body.activeSessions.learn).toEqual({ id: sessionId, phase: 'recognizing' });
    expect(body.activeSessions.review).toBeNull();
    expect(body.activeSessions.anti).toBeNull();

    const bobHome = await authed(bob.cookie).get(`/api/banks/${bank.bankId}/home`);
    const bobBody = await bodyOf(bobHome);
    expect(bobBody.stats).toEqual({
      total: 12, known: 0, toLearn: 0, learning: 0, learned: 0, unseen: 12,
      inLearning: 0, learnedTotal: 0, remaining: 12, todayLearned: 0,
    });
    expect(bobBody.activeSessions).toEqual({ learn: null, review: null, anti: null });

    for (const wordId of bank.wordIds.slice(5, 7)) {
      expect((await api.post(`/api/sessions/${sessionId}/heard`, { wordId })).status).toBe(200);
    }
    expect((await api.post(`/api/sessions/${sessionId}/start-test`)).status).toBe(200);
    for (const wordId of bank.wordIds.slice(2, 7)) {
      expect((await api.post(`/api/sessions/${sessionId}/answer`, { wordId, result: 'known' })).status).toBe(200);
    }
    expect((await api.post(`/api/sessions/${sessionId}/complete`)).status).toBe(200);
    const home2 = await api.get(`/api/banks/${bank.bankId}/home`);
    const body2 = await bodyOf(home2);
    expect(body2.stats).toEqual({
      total: 12, known: 2, toLearn: 0, learning: 0, learned: 5, unseen: 5,
      inLearning: 5, learnedTotal: 7, remaining: 5, todayLearned: 5,
    });
    expect(body2.activeSessions.learn).toBeNull();
    expect(body2.reviewPool).toEqual({ mCount: 5, pCount: 0, total: 5 });
  });
});

describe('learn screening', () => {
  it('creates a learn session, resumes it idempotently and returns the screening snapshot', async () => {
    const bank = await seedBank({ slug: 'core', title: '核心词库', words: makeWords(60) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const created = await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
    expect(created.status).toBe(200);
    const createdBody = await bodyOf(created);
    expect(createdBody.created).toBe(true);
    const sessionId = createdBody.sessionId as number;
    const again = await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
    expect(await bodyOf(again)).toEqual({ sessionId, created: false });

    const snapRes = await api.get(`/api/sessions/${sessionId}`);
    expect(snapRes.status).toBe(200);
    expect(snapRes.headers.get('cache-control')).toBe('no-store');
    const snap = await bodyOf(snapRes);
    expect(snap).toMatchObject({
      id: sessionId, bankId: bank.bankId, bankTitle: '核心词库', kind: 'learn', phase: 'screening', status: 'active',
      localDate: todayShanghai(), revision: 1, words: [], groups: [], stats: null, report: null,
    });
    expect(snap.screening.items).toHaveLength(60);
    expect(snap.screening.items[0]).toEqual({
      id: bank.wordIds[0], headword: 'w001', phoneticUs: null, phoneticUk: null, meaningZh: 'w1 的释义', pos: 'n.', decision: null,
    });
    expect(snap.screening.items.map((item: { id: number }) => item.id)).toEqual(bank.wordIds);
    expect(snap.screening.stats).toEqual({
      known: 0, unknown: 0, limit: 45, remainingUnseen: 60, canUndo: false, lastStepNo: null,
    });

    const bob = await seedUser('bob');
    expect((await authed(bob.cookie).get(`/api/sessions/${sessionId}`)).status).toBe(404);
    const anon = await request(`/api/sessions/${sessionId}`);
    expect(anon.status).toBe(401);
    expect((await bodyOf(anon)).error.code).toBe('UNAUTHENTICATED');
  });

  it('rejects creating a learn session when there are no unseen words', async () => {
    const empty = await seedBank({ slug: 'empty', title: '空词库', words: [] });
    const bank = await seedBank({ slug: 'full', title: '已学完', words: makeWords(2) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const noWords = await api.post('/api/sessions', { kind: 'learn', bankId: empty.bankId });
    expect(noWords.status).toBe(409);
    expect((await bodyOf(noWords)).error.code).toBe('NO_UNSEEN_WORDS');
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, status: 'known' });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: bank.wordIds[1]!, status: 'learned', learnedOn: todayShanghai() });
    const exhausted = await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
    expect(exhausted.status).toBe(409);
    expect((await bodyOf(exhausted)).error.code).toBe('NO_UNSEEN_WORDS');
    const missingBank = await api.post('/api/sessions', { kind: 'learn', bankId: 9999 });
    expect(missingBank.status).toBe(404);
    const invalidKind = await api.post('/api/sessions', { kind: 'unknown', bankId: bank.bankId });
    expect(invalidKind.status).toBe(400);
    expect((await bodyOf(invalidKind)).error.code).toBe('VALIDATION_ERROR');
  });

  it('locks new decisions at 45 unknown words and unlocks after undo', async () => {
    const bank = await seedBank({ slug: 'core', title: '核心词库', words: makeWords(60) });
    const other = await seedBank({ slug: 'other', title: '其它词库', words: makeWords(2, 'x') });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const sessionId = (await bodyOf(await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId }))).sessionId as number;
    for (let i = 0; i < 45; i += 1) {
      const res = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[i], decision: 'unknown' });
      expect(res.status).toBe(200);
      const body = await bodyOf(res);
      expect(body.step).toEqual({ stepNo: i + 1, wordId: bank.wordIds[i], decision: 'unknown' });
      expect(body.stats).toEqual({
        known: 0, unknown: i + 1, limit: 45, remainingUnseen: 60 - (i + 1), canUndo: true, lastStepNo: i + 1,
      });
    }
    const blockedUnknown = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[45], decision: 'unknown' });
    expect(blockedUnknown.status).toBe(422);
    expect((await bodyOf(blockedUnknown)).error.code).toBe('SCREENING_FULL');
    const blockedKnown = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[45], decision: 'known' });
    expect(blockedKnown.status).toBe(422);
    expect((await bodyOf(blockedKnown)).error.code).toBe('SCREENING_FULL');
    const decided = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[0], decision: 'known' });
    expect(decided.status).toBe(409);
    expect((await bodyOf(decided)).error.code).toBe('ALREADY_DECIDED');

    const undone = await api.post(`/api/sessions/${sessionId}/screen/undo`);
    expect(undone.status).toBe(200);
    const undoneBody = await bodyOf(undone);
    expect(undoneBody.undoneStep).toEqual({ stepNo: 45, wordId: bank.wordIds[44], decision: 'unknown' });
    expect(undoneBody.stats).toEqual({ known: 0, unknown: 44, limit: 45, remainingUnseen: 16, canUndo: true, lastStepNo: 44 });
    const removed = await env.DB.prepare('SELECT * FROM user_words WHERE user_id = ? AND word_id = ?').bind(alice.userId, bank.wordIds[44]).first();
    expect(removed).toBeNull();

    const known = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[45], decision: 'known' });
    expect(known.status).toBe(200);
    const knownBody = await bodyOf(known);
    expect(knownBody.step).toEqual({ stepNo: 46, wordId: bank.wordIds[45], decision: 'known' });
    expect(knownBody.stats).toEqual({ known: 1, unknown: 44, limit: 45, remainingUnseen: 15, canUndo: true, lastStepNo: 46 });
    const unknownRow = await env.DB.prepare('SELECT status, first_queued_at, learned_on FROM user_words WHERE user_id = ? AND word_id = ?').bind(alice.userId, bank.wordIds[0]).first<{ status: string; first_queued_at: string | null; learned_on: string | null }>();
    expect(unknownRow?.status).toBe('to_learn');
    expect(unknownRow?.first_queued_at).not.toBeNull();
    expect(unknownRow?.learned_on).toBeNull();
    const knownRow = await env.DB.prepare('SELECT status, first_queued_at FROM user_words WHERE user_id = ? AND word_id = ?').bind(alice.userId, bank.wordIds[45]).first<{ status: string; first_queued_at: string | null }>();
    expect(knownRow?.status).toBe('known');
    expect(knownRow?.first_queued_at).toBeNull();

    const snap = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    expect(snap.revision).toBe(48);
    const items = snap.screening.items as Array<{ id: number; decision: string | null }>;
    expect(items).toHaveLength(60);
    expect(items.find((item) => item.id === bank.wordIds[44])?.decision).toBeNull();
    expect(items.find((item) => item.id === bank.wordIds[0])?.decision).toBe('unknown');
    expect(items.find((item) => item.id === bank.wordIds[45])?.decision).toBe('known');
    expect(snap.screening.stats).toEqual({ known: 1, unknown: 44, limit: 45, remainingUnseen: 15, canUndo: true, lastStepNo: 46 });

    const foreignWord = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: other.wordIds[0], decision: 'known' });
    expect(foreignWord.status).toBe(404);
    expect((await bodyOf(foreignWord)).error.code).toBe('WORD_NOT_FOUND');
    const invalidBody = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[46], decision: 'maybe' });
    expect(invalidBody.status).toBe(400);
    expect((await bodyOf(invalidBody)).error.code).toBe('VALIDATION_ERROR');
  });

  it('undoes steps strictly from latest to earliest and reports NOTHING_TO_UNDO when empty', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(5) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const sessionId = (await bodyOf(await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId }))).sessionId as number;
    await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[0], decision: 'known' });
    await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[1], decision: 'unknown' });
    const first = await bodyOf(await api.post(`/api/sessions/${sessionId}/screen/undo`));
    expect(first.undoneStep).toEqual({ stepNo: 2, wordId: bank.wordIds[1], decision: 'unknown' });
    expect(first.stats).toEqual({ known: 1, unknown: 0, limit: 45, remainingUnseen: 4, canUndo: true, lastStepNo: 1 });
    const second = await bodyOf(await api.post(`/api/sessions/${sessionId}/screen/undo`));
    expect(second.undoneStep).toEqual({ stepNo: 1, wordId: bank.wordIds[0], decision: 'known' });
    expect(second.stats).toEqual({ known: 0, unknown: 0, limit: 45, remainingUnseen: 5, canUndo: false, lastStepNo: null });
    const empty = await api.post(`/api/sessions/${sessionId}/screen/undo`);
    expect(empty.status).toBe(409);
    expect((await bodyOf(empty)).error.code).toBe('NOTHING_TO_UNDO');
    const remaining = await env.DB.prepare('SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND bank_id = ?').bind(alice.userId, bank.bankId).first<{ c: number }>();
    expect(remaining?.c).toBe(0);
  });
});

describe('recognize, heard gate and test start', () => {
  it('groups unknown words by five, gates the test on heard and records learned_on once', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(60) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const sessionId = (await bodyOf(await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId }))).sessionId as number;
    const knownIds = [bank.wordIds[0]!, bank.wordIds[1]!];
    for (const wordId of knownIds) {
      expect((await api.post(`/api/sessions/${sessionId}/screen`, { wordId, decision: 'known' })).status).toBe(200);
    }
    const unknownIds = bank.wordIds.slice(2, 14);
    for (const wordId of unknownIds) {
      expect((await api.post(`/api/sessions/${sessionId}/screen`, { wordId, decision: 'unknown' })).status).toBe(200);
    }
    const startedRes = await api.post(`/api/sessions/${sessionId}/start-recognize`);
    expect(startedRes.status).toBe(200);
    const started = await bodyOf(startedRes);
    expect(started.phase).toBe('recognizing');
    expect(started.screening).toBeNull();
    expect(started.words).toHaveLength(12);
    expect(started.groups).toEqual([
      { groupNo: 0, wordIds: unknownIds.slice(0, 5) },
      { groupNo: 1, wordIds: unknownIds.slice(5, 10) },
      { groupNo: 2, wordIds: unknownIds.slice(10, 12) },
    ]);
    expect(started.words.map((word: { id: number }) => word.id)).toEqual(unknownIds);
    expect(started.words.slice(0, 5).map((word: { position: number }) => word.position)).toEqual([0, 1, 2, 3, 4]);
    expect(started.words.slice(5, 10).map((word: { groupNo: number; position: number }) => [word.groupNo, word.position])).toEqual([[1, 0], [1, 1], [1, 2], [1, 3], [1, 4]]);
    expect(started.words.slice(10).map((word: { groupNo: number; position: number }) => [word.groupNo, word.position])).toEqual([[2, 0], [2, 1]]);
    expect(started.words[0]).toMatchObject({
      headword: 'w003', meaningZh: 'w3 的释义', heard: false, answer: null, answeredAt: null, source: 'screened_unknown', weight: null,
    });
    expect(started.stats).toEqual({ total: 12, answered: 0, known: 0, forgotten: 0 });
    const firstRevision = started.revision;

    const again = await bodyOf(await api.post(`/api/sessions/${sessionId}/start-recognize`));
    expect(again.revision).toBe(firstRevision);
    expect(again.groups).toEqual(started.groups);
    const swCount = await env.DB.prepare('SELECT COUNT(*) AS c FROM session_words WHERE session_id = ?').bind(sessionId).first<{ c: number }>();
    expect(swCount?.c).toBe(12);

    const lateScreen = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[20], decision: 'unknown' });
    expect(lateScreen.status).toBe(409);
    expect((await bodyOf(lateScreen)).error.code).toBe('INVALID_PHASE');
    const lateUndo = await api.post(`/api/sessions/${sessionId}/screen/undo`);
    expect(lateUndo.status).toBe(409);
    expect((await bodyOf(lateUndo)).error.code).toBe('INVALID_PHASE');

    const blockedTest = await api.post(`/api/sessions/${sessionId}/start-test`);
    expect(blockedTest.status).toBe(422);
    const blockedBody = await bodyOf(blockedTest);
    expect(blockedBody.error.code).toBe('NOT_ALL_HEARD');
    expect(blockedBody.error.details).toEqual({ missingWordIds: unknownIds });

    const notInSession = await api.post(`/api/sessions/${sessionId}/heard`, { wordId: knownIds[0] });
    expect(notInSession.status).toBe(404);
    expect((await bodyOf(notInSession)).error.code).toBe('WORD_NOT_IN_SESSION');

    const heardRes = await api.post(`/api/sessions/${sessionId}/heard`, { wordId: unknownIds[0] });
    expect(heardRes.status).toBe(200);
    expect(await bodyOf(heardRes)).toEqual({ wordId: unknownIds[0], heard: true, learnedOn: todayShanghai() });
    const uw = await env.DB.prepare('SELECT status, first_heard_at, learned_on, learned_at FROM user_words WHERE user_id = ? AND word_id = ?').bind(alice.userId, unknownIds[0]).first<{ status: string; first_heard_at: string | null; learned_on: string | null; learned_at: string | null }>();
    expect(uw?.status).toBe('learning');
    expect(uw?.first_heard_at).not.toBeNull();
    expect(uw?.learned_on).toBe(todayShanghai());
    expect(uw?.learned_at).toBeNull();

    const revisionBeforeRepeat = (await bodyOf(await api.get(`/api/sessions/${sessionId}`))).revision;
    const repeated = await bodyOf(await api.post(`/api/sessions/${sessionId}/heard`, { wordId: unknownIds[0] }));
    expect(repeated).toEqual({ wordId: unknownIds[0], heard: true, learnedOn: todayShanghai() });
    expect((await bodyOf(await api.get(`/api/sessions/${sessionId}`))).revision).toBe(revisionBeforeRepeat);

    for (const wordId of unknownIds.slice(1)) {
      const res = await bodyOf(await api.post(`/api/sessions/${sessionId}/heard`, { wordId }));
      expect(res.learnedOn).toBe(todayShanghai());
    }
    const snap = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    expect(snap.words.every((word: { heard: boolean }) => word.heard)).toBe(true);

    const testingRes = await api.post(`/api/sessions/${sessionId}/start-test`);
    expect(testingRes.status).toBe(200);
    const testing = await bodyOf(testingRes);
    expect(testing.phase).toBe('testing');
    expect(testing.groups).toEqual([]);
    expect(testing.words).toHaveLength(12);
    const testRevision = testing.revision;
    const againTest = await bodyOf(await api.post(`/api/sessions/${sessionId}/start-test`));
    expect(againTest.revision).toBe(testRevision);
    const lateHeard = await api.post(`/api/sessions/${sessionId}/heard`, { wordId: unknownIds[0] });
    expect(lateHeard.status).toBe(409);
    expect((await bodyOf(lateHeard)).error.code).toBe('INVALID_PHASE');
  });

  it('requires at least one unknown word to start recognizing', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(5) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const sessionId = (await bodyOf(await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId }))).sessionId as number;
    await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[0], decision: 'known' });
    const none = await api.post(`/api/sessions/${sessionId}/start-recognize`);
    expect(none.status).toBe(409);
    expect((await bodyOf(none)).error.code).toBe('NOTHING_TO_LEARN');
    expect((await bodyOf(await api.get(`/api/sessions/${sessionId}`))).phase).toBe('screening');
  });
});

describe('learning test completion and 21-day schedule', () => {
  it('runs screening -> recognizing -> testing -> completion with answer idempotency and six occurrences per word', async () => {
    const bank = await seedBank({ slug: 'core', title: '核心词库', words: makeWords(8) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const created = await bodyOf(await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId }));
    const sessionId = created.sessionId as number;
    const earlyAnswer = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[0], result: 'known' });
    expect(earlyAnswer.status).toBe(409);
    expect((await bodyOf(earlyAnswer)).error.code).toBe('INVALID_PHASE');
    const earlyComplete = await api.post(`/api/sessions/${sessionId}/complete`);
    expect(earlyComplete.status).toBe(409);
    expect((await bodyOf(earlyComplete)).error.code).toBe('INVALID_PHASE');

    for (const wordId of bank.wordIds) {
      expect((await api.post(`/api/sessions/${sessionId}/screen`, { wordId, decision: 'unknown' })).status).toBe(200);
    }
    expect((await api.post(`/api/sessions/${sessionId}/start-recognize`)).status).toBe(200);
    for (const wordId of bank.wordIds) {
      const heard = await bodyOf(await api.post(`/api/sessions/${sessionId}/heard`, { wordId }));
      expect(heard.learnedOn).toBe(todayShanghai());
    }
    expect((await api.post(`/api/sessions/${sessionId}/start-test`)).status).toBe(200);

    const first = await bodyOf(await api.post(`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[0], result: 'known' }));
    expect(first).toEqual({
      accepted: true,
      item: { wordId: bank.wordIds[0], result: 'known', answeredAt: first.item.answeredAt },
      stats: { total: 8, answered: 1, known: 1, forgotten: 0 },
    });
    const duplicate = await bodyOf(await api.post(`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[0], result: 'forgot' }));
    expect(duplicate.accepted).toBe(false);
    expect(duplicate.item).toEqual({ wordId: bank.wordIds[0], result: 'known', answeredAt: first.item.answeredAt });
    expect(duplicate.stats).toEqual({ total: 8, answered: 1, known: 1, forgotten: 0 });
    const otherBank = await seedBank({ slug: 'other', words: makeWords(1, 'x') });
    const notInSession = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: otherBank.wordIds[0], result: 'known' });
    expect(notInSession.status).toBe(404);
    expect((await bodyOf(notInSession)).error.code).toBe('WORD_NOT_IN_SESSION');

    const incomplete = await api.post(`/api/sessions/${sessionId}/complete`);
    expect(incomplete.status).toBe(422);
    const incompleteBody = await bodyOf(incomplete);
    expect(incompleteBody.error.code).toBe('NOT_ALL_ANSWERED');
    expect(incompleteBody.error.details.missingWordIds).toEqual(bank.wordIds.slice(1));
    const stillLearning = await env.DB.prepare("SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND bank_id = ? AND status = 'learning'").bind(alice.userId, bank.bankId).first<{ c: number }>();
    expect(stillLearning?.c).toBe(8);
    const noCycles = await env.DB.prepare('SELECT COUNT(*) AS c FROM anti_cycles WHERE user_id = ?').bind(alice.userId).first<{ c: number }>();
    expect(noCycles?.c).toBe(0);
    const stillActive = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    expect(stillActive.status).toBe('active');
    expect(stillActive.phase).toBe('testing');

    for (let i = 1; i < 8; i += 1) {
      const result = i < 5 ? 'known' : 'forgot';
      const res = await bodyOf(await api.post(`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[i], result }));
      expect(res.accepted).toBe(true);
    }
    expect((await bodyOf(await api.get(`/api/sessions/${sessionId}`))).stats).toEqual({ total: 8, answered: 8, known: 5, forgotten: 3 });
    const completedRes = await api.post(`/api/sessions/${sessionId}/complete`);
    expect(completedRes.status).toBe(200);
    const report = (await bodyOf(completedRes)).report;
    expect(report).toMatchObject({
      kind: 'learn_test', total: 8, known: 5, forgotten: 3, accuracy: null,
      forgottenWords: bank.wordIds.slice(5).map((wordId, index) => ({ id: wordId, headword: `w00${6 + index}`, meaningZh: `w${6 + index} 的释义` })),
      sessionTotal: null, sessionKnown: null, remainingDue: null,
    });
    expect(typeof report.completedAt).toBe('string');

    const learnedRows = await env.DB.prepare("SELECT word_id, status, learned_on, learned_at FROM user_words WHERE user_id = ? AND bank_id = ? ORDER BY word_id").bind(alice.userId, bank.bankId).all<{ word_id: number; status: string; learned_on: string; learned_at: string | null }>();
    expect(learnedRows.results).toHaveLength(8);
    for (const row of learnedRows.results) {
      expect(row.status).toBe('learned');
      expect(row.learned_on).toBe(todayShanghai());
      expect(row.learned_at).not.toBeNull();
    }
    const cycles = await env.DB.prepare('SELECT id, word_id, base_on, completed_at FROM anti_cycles WHERE user_id = ? ORDER BY word_id').bind(alice.userId).all<{ id: number; word_id: number; base_on: string; completed_at: string | null }>();
    expect(cycles.results).toHaveLength(8);
    expect(cycles.results.map((cycle) => cycle.word_id)).toEqual(bank.wordIds);
    const today = todayShanghai();
    const expectedDates = [1, 2, 4, 7, 15, 21].map((offset) => addDays(today, offset));
    for (const cycle of cycles.results) {
      expect(cycle.base_on).toBe(today);
      expect(cycle.completed_at).toBeNull();
      const occ = await env.DB.prepare('SELECT day_index, due_on, status FROM anti_occurrences WHERE cycle_id = ? ORDER BY day_index').bind(cycle.id).all<{ day_index: number; due_on: string; status: string }>();
      expect(occ.results.map((row) => [row.day_index, row.due_on, row.status])).toEqual(expectedDates.map((dueOn, index) => [index + 1, dueOn, 'pending']));
    }
    const totalOcc = await env.DB.prepare('SELECT COUNT(*) AS c FROM anti_occurrences WHERE user_id = ?').bind(alice.userId).first<{ c: number }>();
    expect(totalOcc?.c).toBe(48);

    const doneSnap = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    expect(doneSnap.status).toBe('completed');
    expect(doneSnap.phase).toBe('completed');
    expect(doneSnap.groups).toEqual([]);
    expect(doneSnap.report).toEqual(report);
    expect(doneSnap.stats).toEqual({ total: 8, answered: 8, known: 5, forgotten: 3 });

    const replay = await bodyOf(await api.post(`/api/sessions/${sessionId}/complete`));
    expect(replay.report).toEqual(report);
    const noNewOcc = await env.DB.prepare('SELECT COUNT(*) AS c FROM anti_occurrences WHERE user_id = ?').bind(alice.userId).first<{ c: number }>();
    expect(noNewOcc?.c).toBe(48);
    const lateAnswer = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[0], result: 'forgot' });
    expect(lateAnswer.status).toBe(409);
    expect((await bodyOf(lateAnswer)).error.code).toBe('INVALID_PHASE');

    const anti = await bodyOf(await api.get(`/api/anti/today?bankId=${bank.bankId}`));
    expect(anti.localDate).toBe(today);
    expect(anti.dueCount).toBe(0);
    expect(anti.overdueCount).toBe(0);
    expect(anti.status).toBe('none');
  });

  it('validates answer payloads and isolates sessions across users', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(2) });
    const alice = await seedUser('alice');
    const bob = await seedUser('bob');
    const aliceApi = authed(alice.cookie);
    const bobApi = authed(bob.cookie);
    const sessionId = (await bodyOf(await aliceApi.post('/api/sessions', { kind: 'learn', bankId: bank.bankId }))).sessionId as number;
    for (const wordId of bank.wordIds) {
      await aliceApi.post(`/api/sessions/${sessionId}/screen`, { wordId, decision: 'unknown' });
    }
    await aliceApi.post(`/api/sessions/${sessionId}/start-recognize`);
    for (const [path, body] of [
      [`/api/sessions/${sessionId}/heard`, { wordId: bank.wordIds[0] }],
      [`/api/sessions/${sessionId}/start-test`, {}],
      [`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[0], result: 'known' }],
      [`/api/sessions/${sessionId}/complete`, {}],
    ] as const) {
      expect((await bobApi.post(path, body)).status).toBe(404);
    }
    const badBody = await aliceApi.post(`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[0], result: 'maybe' });
    expect(badBody.status).toBe(400);
    expect((await bodyOf(badBody)).error.code).toBe('VALIDATION_ERROR');
  });
});

describe('review sessions', () => {
  it('includes all M words and all P words when the pool is under 120, with weighted ages', async () => {
    const bank = await seedBank({ slug: 'core', title: '核心词库', words: makeWords(12) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const ids = bank.wordIds;
    const today = todayShanghai();
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[0]!, status: 'learned', learnedOn: today });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[1]!, status: 'learned', learnedOn: today });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[2]!, status: 'learning', learnedOn: today });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[3]!, status: 'learning', learnedOn: addDays(today, -2) });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[4]!, status: 'learned', learnedOn: addDays(today, -1) });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[5]!, status: 'learned', learnedOn: addDays(today, -120) });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[6]!, status: 'learned', learnedOn: addDays(today, -500) });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[7]!, status: 'known' });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[8]!, status: 'to_learn' });

    const home = await bodyOf(await api.get(`/api/banks/${bank.bankId}/home`));
    expect(home.reviewPool).toEqual({ mCount: 2, pCount: 4, total: 6 });
    const created = await bodyOf(await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId }));
    expect(created.created).toBe(true);
    const sessionId = created.sessionId as number;
    const snap = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    expect(snap).toMatchObject({ id: sessionId, kind: 'review', phase: 'reviewing', status: 'active', localDate: today, screening: null, groups: [], report: null });
    const words = snap.words as Array<{ id: number; source: string; weight: number | null; position: number; groupNo: number | null; heard: boolean; answer: string | null; answeredAt: string | null }>;
    expect(words.map((word) => word.id)).toEqual([ids[0], ids[1], ids[3], ids[4], ids[5], ids[6]]);
    expect(words.map((word) => word.source)).toEqual(['today', 'today', 'weighted', 'weighted', 'weighted', 'weighted']);
    expect(words.map((word) => word.weight)).toEqual([null, null, 2, 1, 120, 120]);
    expect(words.map((word) => word.position)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(words.every((word) => !word.heard && word.answer === null && word.answeredAt === null && word.groupNo === null)).toBe(true);
    expect(snap.stats).toEqual({ total: 6, answered: 0, known: 0, forgotten: 0 });

    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[9]!, status: 'learned', learnedOn: today });
    const again = await bodyOf(await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId }));
    expect(again).toEqual({ sessionId, created: false });
    const againSnap = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    const againWords = againSnap.words as Array<{ id: number; source: string }>;
    expect(againWords.map((word) => word.id)).toContain(ids[9]);
    expect(againWords).toHaveLength(7);
    expect(againWords.find((word) => word.id === ids[9])!.source).toBe('today');
  });

  it('samples 120 words with 5 mandatory and 300 candidates', async () => {
    const bank = await seedBank({ slug: 'big', words: makeWords(305) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const ids = bank.wordIds;
    const today = todayShanghai();
    const learnedOnById = new Map<number, string>();
    for (let i = 0; i < 5; i += 1) {
      await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[i]!, status: 'learned', learnedOn: today });
      learnedOnById.set(ids[i]!, today);
    }
    const db = openPrimaryDb(env.DB);
    const statements = [];
    for (let i = 5; i < 305; i += 1) {
      const daysAgo = ((i - 5) % 130) + 1;
      const learnedOn = addDays(today, -daysAgo);
      learnedOnById.set(ids[i]!, learnedOn);
      const nowIso = new Date().toISOString();
      statements.push({
        sql: `INSERT INTO user_words (user_id, word_id, bank_id, status, first_queued_at, first_heard_at, learned_on, learned_at, created_at, updated_at)
              VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        params: [alice.userId, ids[i]!, bank.bankId, i % 2 === 0 ? 'learning' : 'learned', nowIso, learnedOn, i % 2 === 0 ? null : nowIso, nowIso, nowIso],
      });
    }
    await db.batch(statements);
    const home = await bodyOf(await api.get(`/api/banks/${bank.bankId}/home`));
    expect(home.reviewPool).toEqual({ mCount: 5, pCount: 300, total: 305 });
    const created = await bodyOf(await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId }));
    expect(created.created).toBe(true);
    const snap = await bodyOf(await api.get(`/api/sessions/${created.sessionId}`));
    const words = snap.words as Array<{ id: number; source: string; weight: number | null; position: number }>;
    expect(words).toHaveLength(120);
    expect(new Set(words.map((word) => word.id)).size).toBe(120);
    const todayWords = words.filter((word) => word.source === 'today');
    const weighted = words.filter((word) => word.source === 'weighted');
    expect(todayWords.map((word) => word.id)).toEqual(ids.slice(0, 5));
    expect(todayWords.every((word) => word.weight === null)).toBe(true);
    expect(weighted).toHaveLength(115);
    for (const word of weighted) {
      const learnedOn = learnedOnById.get(word.id)!;
      const age = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${learnedOn}T00:00:00Z`)) / 86_400_000);
      expect(word.weight).toBe(Math.min(Math.max(1, age), 120));
    }
    expect(words.map((word) => word.position)).toEqual(Array.from({ length: 120 }, (_, i) => i));
  });

  it('never drops mandatory words and rejects an empty review pool', async () => {
    const big = await seedBank({ slug: 'big', words: makeWords(180) });
    const emptyBank = await seedBank({ slug: 'empty', words: makeWords(6, 'q') });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const today = todayShanghai();
    for (let i = 0; i < 130; i += 1) {
      await seedUserWord({ userId: alice.userId, bankId: big.bankId, wordId: big.wordIds[i]!, status: 'learned', learnedOn: today });
    }
    for (let i = 130; i < 180; i += 1) {
      await seedUserWord({ userId: alice.userId, bankId: big.bankId, wordId: big.wordIds[i]!, status: 'learned', learnedOn: addDays(today, -3) });
    }
    const created = await bodyOf(await api.post('/api/sessions', { kind: 'review', bankId: big.bankId }));
    const snap = await bodyOf(await api.get(`/api/sessions/${created.sessionId}`));
    const words = snap.words as Array<{ id: number; source: string; weight: number | null }>;
    expect(words).toHaveLength(130);
    expect(words.every((word) => word.source === 'today' && word.weight === null)).toBe(true);
    expect(words.map((word) => word.id)).toEqual(big.wordIds.slice(0, 130));

    await seedUserWord({ userId: alice.userId, bankId: emptyBank.bankId, wordId: emptyBank.wordIds[0]!, status: 'known' });
    await seedUserWord({ userId: alice.userId, bankId: emptyBank.bankId, wordId: emptyBank.wordIds[1]!, status: 'to_learn' });
    await seedUserWord({ userId: alice.userId, bankId: emptyBank.bankId, wordId: emptyBank.wordIds[2]!, status: 'learning', learnedOn: today });
    const empty = await api.post('/api/sessions', { kind: 'review', bankId: emptyBank.bankId });
    expect(empty.status).toBe(409);
    expect((await bodyOf(empty)).error.code).toBe('EMPTY_REVIEW_POOL');
    await seedUserWord({ userId: alice.userId, bankId: emptyBank.bankId, wordId: emptyBank.wordIds[3]!, status: 'learning', learnedOn: addDays(today, -1) });
    const ok = await bodyOf(await api.post('/api/sessions', { kind: 'review', bankId: emptyBank.bankId }));
    const okSnap = await bodyOf(await api.get(`/api/sessions/${ok.sessionId}`));
    expect(okSnap.words.map((word: { id: number }) => word.id)).toEqual([emptyBank.wordIds[3]]);
    expect(okSnap.words[0]).toMatchObject({ source: 'weighted', weight: 1 });
  });

  it('blocks review creation while a learn session is active in the same bank only', async () => {
    const bankA = await seedBank({ slug: 'a', title: 'A', words: makeWords(5, 'a') });
    const bankB = await seedBank({ slug: 'b', title: 'B', words: makeWords(5, 'b') });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const today = todayShanghai();
    await seedUserWord({ userId: alice.userId, bankId: bankA.bankId, wordId: bankA.wordIds[0]!, status: 'learned', learnedOn: addDays(today, -2) });
    await seedUserWord({ userId: alice.userId, bankId: bankB.bankId, wordId: bankB.wordIds[0]!, status: 'learned', learnedOn: addDays(today, -2) });
    const learnA = await bodyOf(await api.post('/api/sessions', { kind: 'learn', bankId: bankA.bankId }));
    expect(learnA.created).toBe(true);
    const blocked = await api.post('/api/sessions', { kind: 'review', bankId: bankA.bankId });
    expect(blocked.status).toBe(409);
    expect((await bodyOf(blocked)).error.code).toBe('LEARN_FLOW_INCOMPLETE');
    const reviewB = await bodyOf(await api.post('/api/sessions', { kind: 'review', bankId: bankB.bankId }));
    expect(reviewB.created).toBe(true);
    const learnB = await api.post('/api/sessions', { kind: 'learn', bankId: bankB.bankId });
    expect(learnB.status).toBe(200);
    const blockedAgain = await api.post('/api/sessions', { kind: 'review', bankId: bankB.bankId });
    expect(blockedAgain.status).toBe(409);
    expect((await bodyOf(blockedAgain)).error.code).toBe('LEARN_FLOW_INCOMPLETE');
    expect((await api.get(`/api/sessions/${reviewB.sessionId}`)).status).toBe(200);
  });

  it('tops up newly learned same-day words on GET only, preserving answers and revision', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(6) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const ids = bank.wordIds;
    const today = todayShanghai();
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[0]!, status: 'learned', learnedOn: today });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[1]!, status: 'learned', learnedOn: addDays(today, -1) });
    const sessionId = (await bodyOf(await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId }))).sessionId as number;
    const first = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    expect((first.words as Array<{ id: number }>).map((word) => word.id)).toEqual([ids[0], ids[1]]);
    const ans = await bodyOf(await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[0], result: 'known' }));
    expect(ans.accepted).toBe(true);
    const revAfterAnswer = (await bodyOf(await api.get(`/api/sessions/${sessionId}`))).revision;

    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[2]!, status: 'learned', learnedOn: today });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[3]!, status: 'learned', learnedOn: addDays(today, -2) });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[4]!, status: 'learning', learnedOn: today });
    const topped = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    const words = topped.words as Array<{ id: number; source: string; weight: number | null; position: number; answer: string | null; answeredAt: string | null }>;
    expect(words.map((word) => word.id)).toEqual([ids[0], ids[1], ids[2]]);
    expect(topped.revision).toBe(revAfterAnswer + 1);
    expect(words.find((word) => word.id === ids[2])).toMatchObject({ source: 'today', weight: null, position: 2, answer: null, answeredAt: null });
    expect(words.find((word) => word.id === ids[0])).toMatchObject({ answer: 'known' });
    expect(words.find((word) => word.id === ids[0])!.answeredAt).not.toBeNull();
    expect(words.some((word) => word.id === ids[3] || word.id === ids[4])).toBe(false);
    expect(topped.stats).toEqual({ total: 3, answered: 1, known: 1, forgotten: 0 });
    const again = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    expect(again.revision).toBe(topped.revision);
    expect(again.words).toHaveLength(3);
  });

  it('completes a review, tops up before validation, freezes the report and keeps answers immutable', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(4) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const ids = bank.wordIds;
    const today = todayShanghai();
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[0]!, status: 'learned', learnedOn: today });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[1]!, status: 'learned', learnedOn: addDays(today, -1) });
    const sessionId = (await bodyOf(await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId }))).sessionId as number;
    const noneAnswered = await api.post(`/api/sessions/${sessionId}/complete`);
    expect(noneAnswered.status).toBe(422);
    const noneBody = await bodyOf(noneAnswered);
    expect(noneBody.error.code).toBe('NOT_ALL_ANSWERED');
    expect(noneBody.error.details.missingWordIds).toEqual([ids[0], ids[1]]);
    expect((await bodyOf(await api.get(`/api/sessions/${sessionId}`))).status).toBe('active');

    const a0 = await bodyOf(await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[0], result: 'known' }));
    expect(a0).toMatchObject({ accepted: true, item: { wordId: ids[0], result: 'known' }, stats: { total: 2, answered: 1, known: 1, forgotten: 0 } });
    const a0dup = await bodyOf(await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[0], result: 'forgot' }));
    expect(a0dup.accepted).toBe(false);
    expect(a0dup.item).toEqual({ wordId: ids[0], result: 'known', answeredAt: a0.item.answeredAt });
    const notInSession = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[3], result: 'known' });
    expect(notInSession.status).toBe(404);
    expect((await bodyOf(notInSession)).error.code).toBe('WORD_NOT_IN_SESSION');
    const a1 = await bodyOf(await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[1], result: 'forgot' }));
    expect(a1.stats).toEqual({ total: 2, answered: 2, known: 1, forgotten: 1 });

    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[2]!, status: 'learned', learnedOn: today });
    const failed = await api.post(`/api/sessions/${sessionId}/complete`);
    expect(failed.status).toBe(422);
    const failedBody = await bodyOf(failed);
    expect(failedBody.error.code).toBe('NOT_ALL_ANSWERED');
    expect(failedBody.error.details.missingWordIds).toEqual([ids[2]]);
    const afterFail = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    expect(afterFail.status).toBe('active');
    expect((afterFail.words as Array<{ id: number }>).map((word) => word.id)).toEqual([ids[0], ids[1], ids[2]]);
    const cycles = await env.DB.prepare('SELECT COUNT(*) AS c FROM anti_cycles WHERE user_id = ?').bind(alice.userId).first<{ c: number }>();
    expect(cycles?.c).toBe(0);
    const a2 = await bodyOf(await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[2], result: 'known' }));
    expect(a2.accepted).toBe(true);
    const completed = await bodyOf(await api.post(`/api/sessions/${sessionId}/complete`));
    const report = completed.report;
    expect(report).toMatchObject({
      kind: 'review', total: 3, known: 2, forgotten: 1, accuracy: null,
      forgottenWords: [{ id: ids[1], headword: 'w002', meaningZh: 'w2 的释义' }],
      sessionTotal: null, sessionKnown: null, remainingDue: null,
    });
    const snap = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    expect(snap.status).toBe('completed');
    expect(snap.report).toEqual(report);
    expect(snap.stats).toEqual({ total: 3, answered: 3, known: 2, forgotten: 1 });
    const cyclesAfter = await env.DB.prepare('SELECT COUNT(*) AS c FROM anti_cycles WHERE user_id = ?').bind(alice.userId).first<{ c: number }>();
    expect(cyclesAfter?.c).toBe(0);
    const lateAnswer = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[2], result: 'forgot' });
    expect(lateAnswer.status).toBe(409);
    expect((await bodyOf(lateAnswer)).error.code).toBe('INVALID_PHASE');
    const replay = await bodyOf(await api.post(`/api/sessions/${sessionId}/complete`));
    expect(replay.report).toEqual(report);
  });
});

describe('concurrent writes (D1 batch/CAS)', () => {
  it('accepts only the first of several concurrent answers', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(3) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const sessionId = await runLearnFlow(api, bank.bankId, bank.wordIds);
    // Start a fresh review session over the same learned words.
    const review = await bodyOf(await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId }));
    const reviewId = review.sessionId as number;
    const wordId = bank.wordIds[0]!;
    const results = await Promise.all([
      api.post(`/api/sessions/${reviewId}/answer`, { wordId, result: 'known' }),
      api.post(`/api/sessions/${reviewId}/answer`, { wordId, result: 'forgot' }),
      api.post(`/api/sessions/${reviewId}/answer`, { wordId, result: 'known' }),
      api.post(`/api/sessions/${reviewId}/answer`, { wordId, result: 'forgot' }),
    ]);
    const bodies = await Promise.all(results.map((res) => bodyOf(res)));
    expect(bodies.filter((body) => body.accepted === true)).toHaveLength(1);
    expect(bodies.filter((body) => body.accepted === false)).toHaveLength(3);
    const accepted = bodies.find((body) => body.accepted === true)!;
    for (const body of bodies) {
      expect(body.item.result).toBe(accepted.item.result);
      expect(body.item.answeredAt).toBe(accepted.item.answeredAt);
    }
    const sw = await env.DB.prepare('SELECT result, answered_at FROM session_words WHERE session_id = ? AND word_id = ?').bind(reviewId, wordId).first<{ result: string; answered_at: string }>();
    expect(sw?.result).toBe(accepted.item.result);
    expect(sw?.answered_at).toBe(accepted.item.answeredAt);
    expect(sessionId).toBeGreaterThan(0);
  });

  it('never lets concurrent screening exceed the 45 unknown limit', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(60) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const sessionId = (await bodyOf(await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId }))).sessionId as number;
    const results = await Promise.all(bank.wordIds.slice(0, 50).map((wordId) => api.post(`/api/sessions/${sessionId}/screen`, { wordId, decision: 'unknown' })));
    const statuses = results.map((res) => res.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(45);
    expect(statuses.filter((status) => status === 422)).toHaveLength(5);
    const active = await env.DB.prepare("SELECT COUNT(*) AS c FROM session_filter_steps WHERE session_id = ? AND undone_at IS NULL AND decision = 'unknown'").bind(sessionId).first<{ c: number }>();
    expect(active?.c).toBe(45);
    const snap = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    expect(snap.screening.stats.unknown).toBe(45);
    expect(snap.screening.stats.limit).toBe(45);
  });

  it('completes a learn session exactly once under concurrent completion', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(4) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const sessionId = (await bodyOf(await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId }))).sessionId as number;
    for (const wordId of bank.wordIds) {
      await api.post(`/api/sessions/${sessionId}/screen`, { wordId, decision: 'unknown' });
    }
    await api.post(`/api/sessions/${sessionId}/start-recognize`);
    for (const wordId of bank.wordIds) {
      await api.post(`/api/sessions/${sessionId}/heard`, { wordId });
    }
    await api.post(`/api/sessions/${sessionId}/start-test`);
    for (const wordId of bank.wordIds) {
      await api.post(`/api/sessions/${sessionId}/answer`, { wordId, result: 'known' });
    }
    const results = await Promise.all([
      api.post(`/api/sessions/${sessionId}/complete`),
      api.post(`/api/sessions/${sessionId}/complete`),
      api.post(`/api/sessions/${sessionId}/complete`),
    ]);
    const bodies = await Promise.all(results.map((res) => bodyOf(res)));
    for (const res of results) expect(res.status).toBe(200);
    for (const body of bodies) expect(body.report).toEqual(bodies[0].report);
    const cycles = await env.DB.prepare('SELECT COUNT(*) AS c FROM anti_cycles WHERE user_id = ?').bind(alice.userId).first<{ c: number }>();
    expect(cycles?.c).toBe(4);
    const occ = await env.DB.prepare('SELECT COUNT(*) AS c FROM anti_occurrences WHERE user_id = ?').bind(alice.userId).first<{ c: number }>();
    expect(occ?.c).toBe(24);
    const session = await env.DB.prepare('SELECT status, revision FROM study_sessions WHERE id = ?').bind(sessionId).first<{ status: string; revision: number }>();
    expect(session?.status).toBe('completed');
  });

  it('applies concurrent review top-ups exactly once', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(3) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const today = todayShanghai();
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, status: 'learned', learnedOn: today });
    const sessionId = (await bodyOf(await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId }))).sessionId as number;
    const before = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: bank.wordIds[1]!, status: 'learned', learnedOn: today });
    const snaps = await Promise.all([
      api.get(`/api/sessions/${sessionId}`),
      api.get(`/api/sessions/${sessionId}`),
      api.get(`/api/sessions/${sessionId}`),
    ]);
    const bodies = await Promise.all(snaps.map((res) => bodyOf(res)));
    for (const body of bodies) {
      expect((body.words as Array<{ id: number }>).map((word) => word.id)).toEqual([bank.wordIds[0], bank.wordIds[1]]);
    }
    const finalSnap = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    expect(finalSnap.revision).toBe(before.revision + 1);
    const count = await env.DB.prepare('SELECT COUNT(*) AS c FROM session_words WHERE session_id = ?').bind(sessionId).first<{ c: number }>();
    expect(count?.c).toBe(2);
  });
});

describe('service-level fixed clock', () => {
  it('anchors the anti schedule on the first heard day rather than the completion day', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(3) });
    const alice = await seedUser('alice');
    const db = openPrimaryDb(env.DB);
    const user = (await db.first<UserRow>('SELECT * FROM users WHERE id = ?', [alice.userId]))!;
    const day1 = new Date('2026-03-01T04:00:00.000Z');
    const day2 = new Date('2026-03-02T04:00:00.000Z');
    const created = await createSession(db, user, bank.bankId, 'learn', day1);
    for (const wordId of bank.wordIds) await screenWord(db, user, created.sessionId, wordId, 'unknown', day1);
    await startRecognize(db, user, created.sessionId, day1);
    await markHeard(db, user, created.sessionId, bank.wordIds[0]!, day1);
    await markHeard(db, user, created.sessionId, bank.wordIds[1]!, day2);
    await markHeard(db, user, created.sessionId, bank.wordIds[2]!, day2);
    await startTest(db, user, created.sessionId, day2);
    for (const wordId of bank.wordIds) await answerWord(db, user, created.sessionId, wordId, 'known', day2);
    const { report } = await completeSession(db, user, created.sessionId, day2);
    expect(report.completedAt).toBe('2026-03-02T04:00:00.000Z');
    const cycle0 = await db.first<{ id: number; base_on: string }>('SELECT id, base_on FROM anti_cycles WHERE user_id = ? AND word_id = ?', [alice.userId, bank.wordIds[0]]);
    const cycle1 = await db.first<{ id: number; base_on: string }>('SELECT id, base_on FROM anti_cycles WHERE user_id = ? AND word_id = ?', [alice.userId, bank.wordIds[1]]);
    expect(cycle0?.base_on).toBe('2026-03-01');
    expect(cycle1?.base_on).toBe('2026-03-02');
    const occ0 = await db.all<{ due_on: string }>('SELECT due_on FROM anti_occurrences WHERE cycle_id = ? ORDER BY day_index', [cycle0!.id]);
    expect(occ0.map((row) => row.due_on)).toEqual(['2026-03-02', '2026-03-03', '2026-03-05', '2026-03-08', '2026-03-16', '2026-03-22']);
    const anti = await getAntiToday(db, alice.userId, bank.bankId, '2026-03-02', day2.toISOString());
    expect(anti.dueCount).toBe(1);
    expect(anti.overdueCount).toBe(0);
    expect(anti.status).toBe('available');
    const snap = await readSession(db, user, created.sessionId, day2);
    expect(snap.localDate).toBe('2026-03-01');
  });

  it('computes natural days in the account timezone around UTC midnight', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(1) });
    const alice = await seedUser('alice');
    const db = openPrimaryDb(env.DB);
    const user = (await db.first<UserRow>('SELECT * FROM users WHERE id = ?', [alice.userId]))!;
    const start = new Date('2026-03-01T16:30:00.000Z');
    const created = await createSession(db, user, bank.bankId, 'learn', start);
    const snap = await readSession(db, user, created.sessionId, start);
    expect(snap.localDate).toBe('2026-03-02');
    await screenWord(db, user, created.sessionId, bank.wordIds[0]!, 'unknown', start);
    await startRecognize(db, user, created.sessionId, start);
    const heard = await markHeard(db, user, created.sessionId, bank.wordIds[0]!, start);
    expect(heard.learnedOn).toBe('2026-03-02');
    await startTest(db, user, created.sessionId, start);
    await answerWord(db, user, created.sessionId, bank.wordIds[0]!, 'known', start);
    await completeSession(db, user, created.sessionId, start);
    const cycle = await db.first<{ base_on: string }>('SELECT base_on FROM anti_cycles WHERE user_id = ?', [alice.userId]);
    expect(cycle?.base_on).toBe('2026-03-02');
    const firstDue = await db.first<{ d: string }>('SELECT MIN(due_on) AS d FROM anti_occurrences WHERE user_id = ?', [alice.userId]);
    expect(firstDue?.d).toBe('2026-03-03');
    const next = new Date('2026-03-02T16:30:00.000Z');
    const anti = await getAntiToday(db, alice.userId, bank.bankId, '2026-03-03', next.toISOString());
    expect(anti.dueCount).toBe(1);
  });
});

describe('route auth, read-your-writes and chunked completion', () => {
  it('requires authentication on all twelve learning, anti and home routes', async () => {
    const routes: Array<[string, string, unknown?]> = [
      ['GET', '/api/banks/1/home'],
      ['GET', '/api/anti/today?bankId=1'],
      ['GET', '/api/anti/calendar?bankId=1&from=2026-01-01&to=2026-01-02'],
      ['POST', '/api/sessions', { kind: 'learn', bankId: 1 }],
      ['GET', '/api/sessions/1'],
      ['POST', '/api/sessions/1/screen', { wordId: 1, decision: 'known' }],
      ['POST', '/api/sessions/1/screen/undo', {}],
      ['POST', '/api/sessions/1/start-recognize', {}],
      ['POST', '/api/sessions/1/heard', { wordId: 1 }],
      ['POST', '/api/sessions/1/start-test', {}],
      ['POST', '/api/sessions/1/answer', { wordId: 1, result: 'known' }],
      ['POST', '/api/sessions/1/complete', {}],
    ];
    for (const [method, path, body] of routes) {
      const res = await request(path, { method, body });
      expect(res.status, `${method} ${path}`).toBe(401);
      expect((await bodyOf(res)).error.code, `${method} ${path}`).toBe('UNAUTHENTICATED');
    }
  });

  it('reads its own writes on side-effect GETs and returns a D1 bookmark', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(3) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const sessionId = (await bodyOf(await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId }))).sessionId as number;
    const screen = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[0], decision: 'unknown' });
    expect(screen.status).toBe(200);
    const snapRes = await api.get(`/api/sessions/${sessionId}`);
    expect(snapRes.headers.get('cache-control')).toBe('no-store');
    expect(snapRes.headers.get('x-ee-d1-bookmark')).toBeTruthy();
    const snap = await bodyOf(snapRes);
    expect(snap.revision).toBe(2);
    expect(snap.screening.stats.unknown).toBe(1);
    expect(snap.screening.items[0].decision).toBe('unknown');
    // Even a stale client bookmark must not hide the write: the side-effect GET uses primary.
    const withStale = await request(`/api/sessions/${sessionId}`, { cookie: alice.cookie, headers: { 'x-ee-d1-bookmark': 'stale-bookmark' } });
    expect(withStale.status).toBe(200);
    expect((await bodyOf(withStale)).screening.stats.unknown).toBe(1);
    const homeRes = await api.get(`/api/banks/${bank.bankId}/home`);
    expect(homeRes.headers.get('cache-control')).toBe('no-store');
    expect((await bodyOf(homeRes)).stats.toLearn).toBe(1);
    const antiRes = await api.get(`/api/anti/today?bankId=${bank.bankId}`);
    expect(antiRes.headers.get('cache-control')).toBe('no-store');
  });

  it('completes a 20-word learn session across multiple artifact chunks', async () => {
    const bank = await seedBank({ slug: 'core', words: makeWords(20) });
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const sessionId = await runLearnFlow(api, bank.bankId, bank.wordIds);
    const cycles = await env.DB.prepare('SELECT COUNT(*) AS c FROM anti_cycles WHERE user_id = ?').bind(alice.userId).first<{ c: number }>();
    expect(cycles?.c).toBe(20);
    const occ = await env.DB.prepare('SELECT COUNT(*) AS c FROM anti_occurrences WHERE user_id = ?').bind(alice.userId).first<{ c: number }>();
    expect(occ?.c).toBe(120);
    const session = await env.DB.prepare('SELECT status, phase FROM study_sessions WHERE id = ?').bind(sessionId).first<{ status: string; phase: string }>();
    expect(session).toEqual({ status: 'completed', phase: 'completed' });
    const snap = await bodyOf(await api.get(`/api/sessions/${sessionId}`));
    expect(snap.report.total).toBe(20);
    expect(snap.report.known).toBe(20);
  });
});
