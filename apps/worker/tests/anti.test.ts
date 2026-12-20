import { beforeEach, describe, expect, it, vi } from 'vitest';

// Heavy HTTP flows plus parallel test files can exceed the 20s default; keep them deterministic.
vi.setConfig({ testTimeout: 60_000 });
import { addDays, antiOccurrencePlan, localDateOf } from '@easily/shared';
import { openPrimaryDb } from '../src/db.ts';
import { hashSessionToken } from '../src/auth/session.ts';
import { answerWord, completeSession, createSession, readSession } from '../src/services/sessions.ts';
import { getAntiToday } from '../src/services/anti.ts';
import { getHomeData } from '../src/services/home.ts';
import type { UserRow } from '../src/types.ts';
import { request, resetDatabase, testBindings } from './helpers.ts';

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

async function seedBank(words: ReturnType<typeof makeWords>): Promise<{ bankId: number; wordIds: number[] }> {
  const createdAt = '2026-01-01T00:00:00.000Z';
  const info = await env.DB.prepare(
    "INSERT INTO banks (slug, title, description, sort_order, kind, owner_user_id, version, created_at) VALUES (?, ?, '', 0, 'official', NULL, NULL, ?)",
  ).bind(`bank-${Math.random().toString(36).slice(2)}`, '核心词库', createdAt).run();
  const bankId = Number(info.meta.last_row_id);
  if (words.length === 0) return { bankId, wordIds: [] };
  const db = openPrimaryDb(env.DB);
  const results = await db.batch(words.map((word, index) => ({
    sql: `INSERT INTO words (bank_id, rank, headword, normalized, phonetic_us, phonetic_uk, meaning_zh, pos, definitions_json, examples_json, created_at)
          VALUES (?, ?, ?, ?, NULL, NULL, ?, 'n.', '[]', '[]', ?)`,
    params: [bankId, index + 1, word.headword, word.headword.trim().toLowerCase(), word.meaningZh, createdAt],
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

async function seedUserWord(args: { userId: number; bankId: number; wordId: number; status: 'known' | 'to_learn' | 'learning' | 'learned'; learnedOn?: string | null }): Promise<void> {
  const nowIso = new Date().toISOString();
  const firstHeardAt = args.status === 'learning' || args.status === 'learned' ? nowIso : null;
  const learnedAt = args.status === 'learned' ? nowIso : null;
  await env.DB.prepare(
    `INSERT INTO user_words (user_id, word_id, bank_id, status, first_queued_at, first_heard_at, learned_on, learned_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
  ).bind(args.userId, args.wordId, args.bankId, args.status, firstHeardAt, args.learnedOn ?? null, learnedAt, nowIso, nowIso).run();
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

async function seedCalendarOccurrence(args: {
  userId: number; bankId: number; wordId: number; dueOn: string; status: 'pending' | 'done';
  resolvedOn?: string | null; result?: 'known' | 'forgot';
}): Promise<void> {
  const nowIso = new Date().toISOString();
  const info = await env.DB.prepare('INSERT INTO anti_cycles (user_id, bank_id, word_id, base_on, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(args.userId, args.bankId, args.wordId, args.dueOn, nowIso).run();
  const cycleId = Number(info.meta.last_row_id);
  const resolvedOn = args.status === 'done' ? (args.resolvedOn ?? args.dueOn) : null;
  await env.DB.prepare(
    `INSERT INTO anti_occurrences (cycle_id, user_id, bank_id, word_id, day_index, due_on, status, result, resolved_at, resolved_on, resolved_session_id)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, NULL)`,
  ).bind(
    cycleId, args.userId, args.bankId, args.wordId, args.dueOn, args.status,
    args.status === 'done' ? (args.result ?? 'known') : null,
    args.status === 'done' ? `${resolvedOn}T04:00:00.000Z` : null,
    resolvedOn,
  ).run();
}

async function seedDayAnswer(args: { userId: number; bankId: number; wordId: number; localDate: string; result?: 'known' | 'forgot' }): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO anti_day_answers (user_id, bank_id, local_date, word_id, result, first_session_id, answered_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
  ).bind(args.userId, args.bankId, args.localDate, args.wordId, args.result ?? 'known', `${args.localDate}T04:00:00.000Z`).run();
}

async function userRow(userId: number): Promise<UserRow> {
  const row = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<UserRow>();
  if (!row) throw new Error('user missing');
  return row;
}

describe('anti-forgetting queue, closure and report (HTTP)', () => {
  it('deduplicates due words, closes overdue occurrences in one answer and reports daily metrics', async () => {
    const bank = await seedBank(makeWords(6));
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const ids = bank.wordIds;
    const today = todayShanghai();
    // a: 4 overdue + 2 future occurrences; b: due today only; c: all 6 overdue; d: nothing due yet.
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[0]!, learnedOn: addDays(today, -10) });
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[1]!, learnedOn: addDays(today, -1) });
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[2]!, learnedOn: addDays(today, -22) });
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[3]!, learnedOn: today });
    // e: still learning (not tested) even though an occurrence is due -> excluded.
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[4]!, status: 'learning', learnedOn: addDays(today, -1) });
    await seedAntiCycle({ userId: alice.userId, bankId: bank.bankId, wordId: ids[4]!, learnedOn: addDays(today, -1) });

    const todayRes = await api.get(`/api/anti/today?bankId=${bank.bankId}`);
    expect(todayRes.status).toBe(200);
    expect(todayRes.headers.get('cache-control')).toBe('no-store');
    const todayBody = await bodyOf(todayRes);
    expect(todayBody).toEqual({
      localDate: today, status: 'available', dueCount: 3, overdueCount: 2, activeSessionId: null, todayReport: null,
    });
    const home = await bodyOf(await api.get(`/api/banks/${bank.bankId}/home`));
    expect(home.anti).toEqual(todayBody);

    const created = await bodyOf(await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId }));
    expect(created.created).toBe(true);
    const sid = created.sessionId as number;
    const resume = await bodyOf(await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId }));
    expect(resume).toEqual({ sessionId: sid, created: false });

    const snapRes = await api.get(`/api/sessions/${sid}`);
    expect(snapRes.status).toBe(200);
    expect(snapRes.headers.get('cache-control')).toBe('no-store');
    const snap = await bodyOf(snapRes);
    expect(snap).toMatchObject({ id: sid, bankId: bank.bankId, kind: 'anti', phase: 'anti_answering', status: 'active', localDate: today });
    expect((snap.words as Array<{ id: number }>).map((word) => word.id)).toEqual([ids[0], ids[1], ids[2]]);
    expect((snap.words as Array<{ source: string; weight: number | null }>).every((word) => word.source === 'due' && word.weight === null)).toBe(true);
    expect(snap.stats).toEqual({ total: 3, answered: 0, known: 0, forgotten: 0 });
    const inProgress = await bodyOf(await api.get(`/api/anti/today?bankId=${bank.bankId}`));
    expect(inProgress).toMatchObject({ status: 'in_progress', dueCount: 3, overdueCount: 2, activeSessionId: sid, todayReport: null });

    const cAns = await bodyOf(await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[2], result: 'forgot' }));
    expect(cAns).toMatchObject({
      accepted: true, item: { wordId: ids[2], result: 'forgot' }, stats: { total: 3, answered: 1, known: 0, forgotten: 1 },
    });
    const occC = await env.DB.prepare('SELECT status, result, resolved_on, resolved_at, resolved_session_id FROM anti_occurrences WHERE user_id = ? AND word_id = ? ORDER BY day_index').bind(alice.userId, ids[2]).all<{ status: string; result: string; resolved_on: string; resolved_at: string; resolved_session_id: number }>();
    expect(occC.results).toHaveLength(6);
    for (const occ of occC.results) {
      expect(occ).toEqual({ status: 'done', result: 'forgot', resolved_on: today, resolved_at: cAns.item.answeredAt, resolved_session_id: sid });
    }
    const cycleC = await env.DB.prepare('SELECT completed_at FROM anti_cycles WHERE user_id = ? AND word_id = ?').bind(alice.userId, ids[2]).first<{ completed_at: string | null }>();
    expect(cycleC?.completed_at).toBe(cAns.item.answeredAt);

    const aAns = await bodyOf(await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[0], result: 'known' }));
    expect(aAns.accepted).toBe(true);
    expect(aAns.stats).toEqual({ total: 3, answered: 2, known: 1, forgotten: 1 });
    const occA = await env.DB.prepare('SELECT day_index, status, result, resolved_on FROM anti_occurrences WHERE user_id = ? AND word_id = ? ORDER BY day_index').bind(alice.userId, ids[0]).all<{ day_index: number; status: string; result: string | null; resolved_on: string | null }>();
    expect(occA.results.map((occ) => [occ.day_index, occ.status, occ.result, occ.resolved_on])).toEqual([
      [1, 'done', 'known', today], [2, 'done', 'known', today], [3, 'done', 'known', today], [4, 'done', 'known', today],
      [5, 'pending', null, null], [6, 'pending', null, null],
    ]);
    const cycleA = await env.DB.prepare('SELECT completed_at FROM anti_cycles WHERE user_id = ? AND word_id = ?').bind(alice.userId, ids[0]).first<{ completed_at: string | null }>();
    expect(cycleA?.completed_at).toBeNull();

    const dup = await bodyOf(await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[0], result: 'forgot' }));
    expect(dup.accepted).toBe(false);
    expect(dup.item).toEqual({ wordId: ids[0], result: 'known', answeredAt: aAns.item.answeredAt });
    expect(dup.stats).toEqual({ total: 3, answered: 2, known: 1, forgotten: 1 });
    const dayA = await env.DB.prepare('SELECT result, first_session_id FROM anti_day_answers WHERE user_id = ? AND bank_id = ? AND local_date = ? AND word_id = ?').bind(alice.userId, bank.bankId, today, ids[0]).first<{ result: string; first_session_id: number }>();
    expect(dayA).toEqual({ result: 'known', first_session_id: sid });

    const incomplete = await api.post(`/api/sessions/${sid}/complete`);
    expect(incomplete.status).toBe(422);
    const incompleteBody = await bodyOf(incomplete);
    expect(incompleteBody.error.code).toBe('NOT_ALL_ANSWERED');
    expect(incompleteBody.error.details).toEqual({ missingWordIds: [ids[1]] });
    expect((await bodyOf(await api.get(`/api/sessions/${sid}`))).status).toBe('active');

    const bAns = await bodyOf(await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[1], result: 'known' }));
    expect(bAns.accepted).toBe(true);
    expect(bAns.stats).toEqual({ total: 3, answered: 3, known: 2, forgotten: 1 });
    const completedRes = await api.post(`/api/sessions/${sid}/complete`);
    expect(completedRes.status).toBe(200);
    const report = (await bodyOf(completedRes)).report;
    expect(report).toMatchObject({
      kind: 'anti', total: 3, known: 2, forgotten: 1, accuracy: 2 / 3,
      forgottenWords: [{ id: ids[2], headword: 'w003', meaningZh: 'w3 的释义' }],
      sessionTotal: 3, sessionKnown: 2, remainingDue: 0,
    });
    expect(typeof report.completedAt).toBe('string');
    const sessionRow = await env.DB.prepare('SELECT completed_at, summary_json FROM study_sessions WHERE id = ?').bind(sid).first<{ completed_at: string; summary_json: string }>();
    expect(report.completedAt).toBe(sessionRow?.completed_at);

    const doneSnap = await bodyOf(await api.get(`/api/sessions/${sid}`));
    expect(doneSnap.status).toBe('completed');
    expect(doneSnap.phase).toBe('completed');
    expect(doneSnap.report).toEqual(report);
    expect(doneSnap.stats).toEqual({ total: 3, answered: 3, known: 2, forgotten: 1 });
    const after = await bodyOf(await api.get(`/api/anti/today?bankId=${bank.bankId}`));
    expect(after).toMatchObject({ localDate: today, status: 'done', dueCount: 0, overdueCount: 0, activeSessionId: null });
    expect(after.todayReport).toMatchObject({
      kind: 'anti', total: 3, known: 2, forgotten: 1, accuracy: 2 / 3,
      forgottenWords: [{ id: ids[2], headword: 'w003', meaningZh: 'w3 的释义' }],
      sessionTotal: null, sessionKnown: null, remainingDue: 0,
    });
    expect(after.todayReport.completedAt).toBe(bAns.item.answeredAt);
    const noMore = await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    expect(noMore.status).toBe(409);
    expect((await bodyOf(noMore)).error.code).toBe('NO_DUE_WORDS');
    const replay = await bodyOf(await api.post(`/api/sessions/${sid}/complete`));
    expect(replay.report).toEqual(report);
    const dayAnswerCount = await env.DB.prepare('SELECT COUNT(*) AS c FROM anti_day_answers WHERE user_id = ? AND bank_id = ? AND local_date = ?').bind(alice.userId, bank.bankId, today).first<{ c: number }>();
    expect(dayAnswerCount?.c).toBe(3);
  });

  it('freezes the queue per session and reports day-cumulative accuracy across same-day sessions', async () => {
    const bank = await seedBank(makeWords(3));
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const ids = bank.wordIds;
    const today = todayShanghai();
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[0]!, learnedOn: addDays(today, -1) });
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[1]!, learnedOn: addDays(today, -1) });
    const first = await bodyOf(await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId }));
    const sid1 = first.sessionId as number;
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[2]!, learnedOn: addDays(today, -1) });
    const frozen = await bodyOf(await api.get(`/api/sessions/${sid1}`));
    expect((frozen.words as Array<{ id: number }>).map((word) => word.id)).toEqual([ids[0], ids[1]]);
    await api.post(`/api/sessions/${sid1}/answer`, { wordId: ids[0], result: 'known' });
    await api.post(`/api/sessions/${sid1}/answer`, { wordId: ids[1], result: 'forgot' });
    const done1 = await bodyOf(await api.post(`/api/sessions/${sid1}/complete`));
    const report1 = done1.report;
    expect(report1).toMatchObject({
      kind: 'anti', total: 2, known: 1, forgotten: 1, accuracy: 0.5,
      forgottenWords: [{ id: ids[1], headword: 'w002', meaningZh: 'w2 的释义' }],
      sessionTotal: 2, sessionKnown: 1, remainingDue: 1,
    });
    const midday = await bodyOf(await api.get(`/api/anti/today?bankId=${bank.bankId}`));
    expect(midday).toMatchObject({ localDate: today, status: 'available', dueCount: 1, overdueCount: 0, activeSessionId: null });
    expect(midday.todayReport).toMatchObject({
      kind: 'anti', total: 2, known: 1, forgotten: 1, accuracy: 0.5,
      forgottenWords: [{ id: ids[1], headword: 'w002', meaningZh: 'w2 的释义' }],
      sessionTotal: null, sessionKnown: null, remainingDue: 1,
    });
    const second = await bodyOf(await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId }));
    expect(second.created).toBe(true);
    const sid2 = second.sessionId as number;
    const snap2 = await bodyOf(await api.get(`/api/sessions/${sid2}`));
    expect((snap2.words as Array<{ id: number }>).map((word) => word.id)).toEqual([ids[2]]);
    await api.post(`/api/sessions/${sid2}/answer`, { wordId: ids[2], result: 'known' });
    const done2 = await bodyOf(await api.post(`/api/sessions/${sid2}/complete`));
    const report2 = done2.report;
    expect(report2).toMatchObject({
      kind: 'anti', total: 3, known: 2, forgotten: 1, accuracy: 2 / 3,
      forgottenWords: [{ id: ids[1], headword: 'w002', meaningZh: 'w2 的释义' }],
      sessionTotal: 1, sessionKnown: 1, remainingDue: 0,
    });
    expect((await bodyOf(await api.get(`/api/sessions/${sid1}`))).report).toEqual(report1);
    expect((await bodyOf(await api.get(`/api/sessions/${sid2}`))).report).toEqual(report2);
    const end = await bodyOf(await api.get(`/api/anti/today?bankId=${bank.bankId}`));
    expect(end).toMatchObject({ localDate: today, status: 'done', dueCount: 0, overdueCount: 0, activeSessionId: null });
    expect(end.todayReport).toMatchObject({
      kind: 'anti', total: 3, known: 2, forgotten: 1, accuracy: 2 / 3,
      forgottenWords: [{ id: ids[1], headword: 'w002', meaningZh: 'w2 的释义' }],
      sessionTotal: null, sessionKnown: null, remainingDue: 0,
    });
    const noMore = await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    expect(noMore.status).toBe(409);
    expect((await bodyOf(noMore)).error.code).toBe('NO_DUE_WORDS');
  });

  it('rejects anti operations for other users and validates query parameters', async () => {
    const bank = await seedBank(makeWords(2));
    const alice = await seedUser('alice');
    const bob = await seedUser('bob');
    const aliceApi = authed(alice.cookie);
    const bobApi = authed(bob.cookie);
    const today = todayShanghai();
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, learnedOn: addDays(today, -1) });
    const sid = (await bodyOf(await aliceApi.post('/api/sessions', { kind: 'anti', bankId: bank.bankId }))).sessionId as number;
    expect((await bobApi.get(`/api/sessions/${sid}`)).status).toBe(404);
    expect((await bobApi.post(`/api/sessions/${sid}/answer`, { wordId: bank.wordIds[0], result: 'known' })).status).toBe(404);
    expect((await bobApi.post(`/api/sessions/${sid}/complete`)).status).toBe(404);
    const bobToday = await bodyOf(await bobApi.get(`/api/anti/today?bankId=${bank.bankId}`));
    expect(bobToday).toEqual({ localDate: today, status: 'none', dueCount: 0, overdueCount: 0, activeSessionId: null, todayReport: null });
    const bobCreate = await bobApi.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    expect(bobCreate.status).toBe(409);
    expect((await bodyOf(bobCreate)).error.code).toBe('NO_DUE_WORDS');
    expect((await request(`/api/anti/today?bankId=${bank.bankId}`)).status).toBe(401);
    expect((await aliceApi.get('/api/anti/today')).status).toBe(400);
    expect((await aliceApi.get('/api/anti/today?bankId=abc')).status).toBe(400);
    expect((await aliceApi.get('/api/anti/today?bankId=99999')).status).toBe(404);
  });
});

describe('anti calendar (HTTP)', () => {
  it('returns every day in range with due/done/pending/answered/late counts and states', async () => {
    const bank = await seedBank(makeWords(20));
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const today = todayShanghai();
    const ids = bank.wordIds;
    let next = 0;
    const nextId = () => ids[next++]!;
    const occ = (dueOn: string, status: 'pending' | 'done', resolvedOn?: string) =>
      seedCalendarOccurrence({ userId: alice.userId, bankId: bank.bankId, wordId: nextId(), dueOn, status, resolvedOn });
    const answer = (localDate: string, result: 'known' | 'forgot' = 'known') =>
      seedDayAnswer({ userId: alice.userId, bankId: bank.bankId, wordId: nextId(), localDate, result });
    const t = (offset: number) => addDays(today, offset);
    // T-5: two due, both done on time, two answers -> done
    await occ(t(-5), 'done', t(-5));
    await occ(t(-5), 'done', t(-5));
    await answer(t(-5));
    await answer(t(-5), 'forgot');
    // T-4: two due, one on time, one made up on T-3 -> makeup; one answer
    await occ(t(-4), 'done', t(-4));
    await occ(t(-4), 'done', t(-3));
    await answer(t(-4));
    // T-3: no due, one answer (make-up) -> done
    await answer(t(-3));
    // T-2: two due, still pending -> overdue
    await occ(t(-2), 'pending');
    await occ(t(-2), 'pending');
    // T (today): three due, one done, two pending, one answer -> today
    await occ(today, 'done', today);
    await occ(today, 'pending');
    await occ(today, 'pending');
    await answer(today);
    // T+2 (future): one due pending -> planned
    await occ(t(2), 'pending');

    const res = await api.get(`/api/anti/calendar?bankId=${bank.bankId}&from=${t(-5)}&to=${t(3)}`);
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.today).toBe(today);
    expect(body.from).toBe(t(-5));
    expect(body.to).toBe(t(3));
    const days = body.days as Array<{ date: string; dueCount: number; doneCount: number; pendingCount: number; answeredCount: number; lateCount: number; state: string }>;
    expect(days.map((day) => day.date)).toEqual([t(-5), t(-4), t(-3), t(-2), t(-1), today, t(1), t(2), t(3)]);
    expect(days[0]).toEqual({ date: t(-5), dueCount: 2, doneCount: 2, pendingCount: 0, answeredCount: 2, lateCount: 0, state: 'done' });
    expect(days[1]).toEqual({ date: t(-4), dueCount: 2, doneCount: 2, pendingCount: 0, answeredCount: 1, lateCount: 1, state: 'makeup' });
    expect(days[2]).toEqual({ date: t(-3), dueCount: 0, doneCount: 0, pendingCount: 0, answeredCount: 1, lateCount: 0, state: 'done' });
    expect(days[3]).toEqual({ date: t(-2), dueCount: 2, doneCount: 0, pendingCount: 2, answeredCount: 0, lateCount: 0, state: 'overdue' });
    expect(days[4]).toEqual({ date: t(-1), dueCount: 0, doneCount: 0, pendingCount: 0, answeredCount: 0, lateCount: 0, state: 'none' });
    expect(days[5]).toEqual({ date: today, dueCount: 3, doneCount: 1, pendingCount: 2, answeredCount: 1, lateCount: 0, state: 'today' });
    expect(days[6]).toEqual({ date: t(1), dueCount: 0, doneCount: 0, pendingCount: 0, answeredCount: 0, lateCount: 0, state: 'none' });
    expect(days[7]).toEqual({ date: t(2), dueCount: 1, doneCount: 0, pendingCount: 1, answeredCount: 0, lateCount: 0, state: 'planned' });
    expect(days[8]).toEqual({ date: t(3), dueCount: 0, doneCount: 0, pendingCount: 0, answeredCount: 0, lateCount: 0, state: 'none' });

    const bob = await seedUser('bob');
    const bobCal = await bodyOf(await authed(bob.cookie).get(`/api/anti/calendar?bankId=${bank.bankId}&from=${t(-5)}&to=${t(3)}`));
    expect((bobCal.days as Array<{ state: string; dueCount: number; answeredCount: number }>).every((day) => day.state === 'none' && day.dueCount === 0 && day.answeredCount === 0)).toBe(true);
  });

  it('validates calendar range (max 62 days), dates and auth', async () => {
    const bank = await seedBank(makeWords(2));
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const today = todayShanghai();
    const exact62 = await api.get(`/api/anti/calendar?bankId=${bank.bankId}&from=${addDays(today, -61)}&to=${today}`);
    expect(exact62.status).toBe(200);
    expect((await bodyOf(exact62)).days).toHaveLength(62);
    const tooLong = await api.get(`/api/anti/calendar?bankId=${bank.bankId}&from=${addDays(today, -62)}&to=${today}`);
    expect(tooLong.status).toBe(400);
    expect((await bodyOf(tooLong)).error.code).toBe('VALIDATION_ERROR');
    const reversed = await api.get(`/api/anti/calendar?bankId=${bank.bankId}&from=${addDays(today, 1)}&to=${today}`);
    expect(reversed.status).toBe(400);
    const badDate = await api.get(`/api/anti/calendar?bankId=${bank.bankId}&from=2026-02-30&to=2026-03-04`);
    expect(badDate.status).toBe(400);
    const badFormat = await api.get(`/api/anti/calendar?bankId=${bank.bankId}&from=2026-3-1&to=2026-03-04`);
    expect(badFormat.status).toBe(400);
    const missingBank = await api.get('/api/anti/calendar?from=2026-03-01&to=2026-03-04');
    expect(missingBank.status).toBe(400);
    const unknownBank = await api.get('/api/anti/calendar?bankId=99999&from=2026-03-01&to=2026-03-04');
    expect(unknownBank.status).toBe(404);
    const anon = await request(`/api/anti/calendar?bankId=${bank.bankId}&from=2026-03-01&to=2026-03-04`);
    expect(anon.status).toBe(401);
  });
});

describe('anti concurrency (HTTP)', () => {
  it('accepts only the first concurrent answer and closes occurrences once', async () => {
    const bank = await seedBank(makeWords(2));
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const today = todayShanghai();
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, learnedOn: addDays(today, -1) });
    const sid = (await bodyOf(await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId }))).sessionId as number;
    const wordId = bank.wordIds[0]!;
    const results = await Promise.all([
      api.post(`/api/sessions/${sid}/answer`, { wordId, result: 'known' }),
      api.post(`/api/sessions/${sid}/answer`, { wordId, result: 'forgot' }),
      api.post(`/api/sessions/${sid}/answer`, { wordId, result: 'known' }),
      api.post(`/api/sessions/${sid}/answer`, { wordId, result: 'forgot' }),
    ]);
    const bodies = await Promise.all(results.map((res) => bodyOf(res)));
    expect(bodies.filter((body) => body.accepted === true)).toHaveLength(1);
    const accepted = bodies.find((body) => body.accepted === true)!;
    for (const body of bodies) {
      expect(body.item.result).toBe(accepted.item.result);
      expect(body.item.answeredAt).toBe(accepted.item.answeredAt);
    }
    const dayAnswers = await env.DB.prepare('SELECT COUNT(*) AS c FROM anti_day_answers WHERE user_id = ? AND bank_id = ? AND local_date = ?').bind(alice.userId, bank.bankId, today).first<{ c: number }>();
    expect(dayAnswers?.c).toBe(1);
    const closed = await env.DB.prepare("SELECT result, resolved_on FROM anti_occurrences WHERE user_id = ? AND word_id = ? AND status = 'done'").bind(alice.userId, wordId).all<{ result: string; resolved_on: string }>();
    expect(closed.results).toEqual([{ result: accepted.item.result, resolved_on: today }]);
  });

  it('creates only one active anti session for concurrent requests', async () => {
    const bank = await seedBank(makeWords(1));
    const alice = await seedUser('alice');
    const api = authed(alice.cookie);
    const today = todayShanghai();
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, learnedOn: addDays(today, -1) });
    const results = await Promise.all([
      api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId }),
      api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId }),
      api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId }),
    ]);
    const bodies = await Promise.all(results.map((res) => bodyOf(res)));
    for (const res of results) expect(res.status).toBe(200);
    const sessionIds = new Set(bodies.map((body) => body.sessionId));
    expect(sessionIds.size).toBe(1);
    expect(bodies.filter((body) => body.created === true)).toHaveLength(1);
    const active = await env.DB.prepare("SELECT COUNT(*) AS c FROM study_sessions WHERE user_id = ? AND bank_id = ? AND kind = 'anti' AND status = 'active'").bind(alice.userId, bank.bankId).first<{ c: number }>();
    expect(active?.c).toBe(1);
  });
});

describe('anti day rollover and six occurrences (service-level fixed clock)', () => {
  it('expires unfinished anti sessions on day rollover, keeps answers, carries pending words and allows a new session', async () => {
    const bank = await seedBank(makeWords(4));
    const alice = await seedUser('alice');
    const db = openPrimaryDb(env.DB);
    const user = await userRow(alice.userId);
    const ids = bank.wordIds;
    const day1 = new Date('2026-03-01T04:00:00.000Z');
    const day2 = new Date('2026-03-02T04:00:00.000Z');
    const day3 = new Date('2026-03-03T04:00:00.000Z');
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[0]!, learnedOn: '2026-02-28' });
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[1]!, learnedOn: '2026-02-27' });

    const day1Session = await createSession(db, user, bank.bankId, 'anti', day1);
    const sid1 = day1Session.sessionId;
    const ans = await answerWord(db, user, sid1, ids[0]!, 'known', day1);
    expect(ans.accepted).toBe(true);

    // Day 2: the old session is expired on first read and marked abandoned; no report is frozen.
    await expect(readSession(db, user, sid1, day2)).rejects.toMatchObject({ status: 409, code: 'SESSION_EXPIRED' });
    const oldRow = await db.first<{ status: string; summary_json: string | null; completed_at: string | null }>('SELECT status, summary_json, completed_at FROM study_sessions WHERE id = ?', [sid1]);
    expect(oldRow).toEqual({ status: 'abandoned', summary_json: null, completed_at: null });
    await expect(readSession(db, user, sid1, day2)).rejects.toMatchObject({ status: 409, code: 'SESSION_EXPIRED' });
    const day1Answers = await db.first<{ c: number }>('SELECT COUNT(*) AS c FROM anti_day_answers WHERE user_id = ? AND local_date = ?', [alice.userId, '2026-03-01']);
    expect(day1Answers?.c).toBe(1);
    const day1Closed = await db.first<{ c: number }>("SELECT COUNT(*) AS c FROM anti_occurrences WHERE user_id = ? AND word_id = ? AND status = 'done'", [alice.userId, ids[0]]);
    expect(day1Closed?.c).toBe(1);

    const today2 = await getAntiToday(db, alice.userId, bank.bankId, '2026-03-02', day2.toISOString());
    expect(today2).toEqual({ localDate: '2026-03-02', status: 'available', dueCount: 2, overdueCount: 1, activeSessionId: null, todayReport: null });
    const day2Session = await createSession(db, user, bank.bankId, 'anti', day2);
    expect(day2Session.created).toBe(true);
    const sid2 = day2Session.sessionId;
    expect(sid2).not.toBe(sid1);
    const snap2 = await readSession(db, user, sid2, day2);
    expect(snap2.words.map((word) => word.id)).toEqual([ids[0], ids[1]]);

    // Day 3: an answer to the day-2 session is rejected as expired and marks it abandoned; complete behaves the same.
    await expect(answerWord(db, user, sid2, ids[0]!, 'known', day3)).rejects.toMatchObject({ status: 409, code: 'SESSION_EXPIRED' });
    const row2 = await db.first<{ status: string; summary_json: string | null }>('SELECT status, summary_json FROM study_sessions WHERE id = ?', [sid2]);
    expect(row2).toEqual({ status: 'abandoned', summary_json: null });
    await expect(completeSession(db, user, sid2, day3)).rejects.toMatchObject({ status: 409, code: 'SESSION_EXPIRED' });

    const today3 = await getAntiToday(db, alice.userId, bank.bankId, '2026-03-03', day3.toISOString());
    expect(today3).toMatchObject({ localDate: '2026-03-03', status: 'available', dueCount: 2, activeSessionId: null });
    const day3Session = await createSession(db, user, bank.bankId, 'anti', day3);
    expect(day3Session.created).toBe(true);
    const snap3 = await readSession(db, user, day3Session.sessionId, day3);
    expect(snap3.words).toHaveLength(2);
  });

  it('closes each of the six occurrences on its due date and completes the cycle only after the last one', async () => {
    const bank = await seedBank(makeWords(1));
    const alice = await seedUser('alice');
    const db = openPrimaryDb(env.DB);
    const user = await userRow(alice.userId);
    const wordId = bank.wordIds[0]!;
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId, learnedOn: '2026-03-01' });
    const dueDates = ['2026-03-02', '2026-03-03', '2026-03-05', '2026-03-08', '2026-03-16', '2026-03-22'];
    for (let index = 0; index < dueDates.length; index += 1) {
      const due = dueDates[index]!;
      const now = new Date(`${due}T04:00:00.000Z`);
      const today = await getAntiToday(db, alice.userId, bank.bankId, due, now.toISOString());
      expect(today.dueCount).toBe(1);
      expect(today.overdueCount).toBe(0);
      expect(today.status).toBe('available');
      const created = await createSession(db, user, bank.bankId, 'anti', now);
      expect(created.created).toBe(true);
      const answered = await answerWord(db, user, created.sessionId, wordId, 'known', now);
      expect(answered.accepted).toBe(true);
      const completed = await completeSession(db, user, created.sessionId, now);
      expect(completed.report.kind).toBe('anti');
      expect(completed.report.sessionTotal).toBe(1);
      const cycle = await db.first<{ completed_at: string | null }>('SELECT completed_at FROM anti_cycles WHERE user_id = ? AND word_id = ?', [alice.userId, wordId]);
      if (index < dueDates.length - 1) {
        expect(cycle?.completed_at).toBeNull();
      } else {
        expect(cycle?.completed_at).toBe(now.toISOString());
      }
      const done = await db.first<{ c: number }>("SELECT COUNT(*) AS c FROM anti_occurrences WHERE user_id = ? AND word_id = ? AND status = 'done'", [alice.userId, wordId]);
      expect(done?.c).toBe(index + 1);
      const answers = await db.first<{ c: number }>('SELECT COUNT(*) AS c FROM anti_day_answers WHERE user_id = ? AND bank_id = ?', [alice.userId, bank.bankId]);
      expect(answers?.c).toBe(index + 1);
    }
    const nextDay = await getAntiToday(db, alice.userId, bank.bankId, '2026-03-23', '2026-03-23T04:00:00.000Z');
    expect(nextDay).toEqual({ localDate: '2026-03-23', status: 'none', dueCount: 0, overdueCount: 0, activeSessionId: null, todayReport: null });
  });

  it('expires stale anti sessions from anti/today and the home dashboard', async () => {
    const bank = await seedBank(makeWords(2));
    const alice = await seedUser('alice');
    const db = openPrimaryDb(env.DB);
    const user = await userRow(alice.userId);
    const day1 = new Date('2026-03-01T04:00:00.000Z');
    const day2 = new Date('2026-03-02T04:00:00.000Z');
    await seedLearnedWord({ userId: alice.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, learnedOn: '2026-02-28' });
    const created = await createSession(db, user, bank.bankId, 'anti', day1);
    const home = await getHomeData(db, user, bank.bankId, day2);
    expect(home.activeSessions.anti).toBeNull();
    expect(home.anti.status).toBe('available');
    const row = await db.first<{ status: string }>('SELECT status FROM study_sessions WHERE id = ?', [created.sessionId]);
    expect(row?.status).toBe('abandoned');

    // A fresh stale session is also cleaned by getAntiToday itself.
    await db.run("UPDATE study_sessions SET status = 'active', local_date = '2026-03-01' WHERE id = ?", [created.sessionId]);
    const today = await getAntiToday(db, alice.userId, bank.bankId, '2026-03-02', day2.toISOString());
    expect(today.activeSessionId).toBeNull();
    const row2 = await db.first<{ status: string }>('SELECT status FROM study_sessions WHERE id = ?', [created.sessionId]);
    expect(row2?.status).toBe('abandoned');
  });
});
