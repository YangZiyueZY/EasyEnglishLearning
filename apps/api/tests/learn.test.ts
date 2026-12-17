import { afterEach, describe, expect, it } from 'vitest';
import { authed, call, makeHarness, makeWords, registerUser, seedBank, type Harness } from './helpers.ts';

let harness: Harness | null = null;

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

const DUE_OFFSETS = [1, 2, 4, 7, 15, 21];

async function screenAll(api: ReturnType<typeof authed>, sessionId: number, wordIds: number[], decision: 'known' | 'unknown') {
  for (const wordId of wordIds) {
    const res = await api.post(`/api/sessions/${sessionId}/screen`, { wordId, decision });
    expect(res.status).toBe(200);
  }
}

describe('learning test completion and 21-day schedule', () => {
  it('runs screening -> recognizing -> testing -> completion with answer idempotency and six occurrences per word', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', title: '核心词库', words: makeWords(8) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const created = await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
    expect(created.status).toBe(200);
    const sessionId: number = created.body.sessionId;
    expect(created.body.created).toBe(true);

    // Answering during screening is not allowed.
    const earlyAnswer = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[0], result: 'known' });
    expect(earlyAnswer.status).toBe(409);
    expect(earlyAnswer.body.error.code).toBe('INVALID_PHASE');
    const earlyComplete = await api.post(`/api/sessions/${sessionId}/complete`, {});
    expect(earlyComplete.status).toBe(409);
    expect(earlyComplete.body.error.code).toBe('INVALID_PHASE');

    await screenAll(api, sessionId, bank.wordIds, 'unknown');
    const started = await api.post(`/api/sessions/${sessionId}/start-recognize`, {});
    expect(started.body.phase).toBe('recognizing');
    for (const wordId of bank.wordIds) {
      const res = await api.post(`/api/sessions/${sessionId}/heard`, { wordId });
      expect(res.status).toBe(200);
      expect(res.body.learnedOn).toBe('2026-03-01');
    }
    const testing = await api.post(`/api/sessions/${sessionId}/start-test`, {});
    expect(testing.body.phase).toBe('testing');

    // First write wins for answers.
    const first = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[0], result: 'known' });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      accepted: true,
      item: { wordId: bank.wordIds[0], result: 'known', answeredAt: '2026-03-01T04:00:00.000Z' },
      stats: { total: 8, answered: 1, known: 1, forgotten: 0 },
    });
    const duplicate = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[0], result: 'forgot' });
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.accepted).toBe(false);
    expect(duplicate.body.item).toEqual({ wordId: bank.wordIds[0], result: 'known', answeredAt: '2026-03-01T04:00:00.000Z' });
    expect(duplicate.body.stats).toEqual({ total: 8, answered: 1, known: 1, forgotten: 0 });
    // Another word id that is not part of the session.
    const otherBank = seedBank(h, { slug: 'other', words: makeWords(1, 'x') });
    const notInSession = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: otherBank.wordIds[0], result: 'known' });
    expect(notInSession.status).toBe(404);
    expect(notInSession.body.error.code).toBe('WORD_NOT_IN_SESSION');

    // Too few answers -> 422 and NO partial writes.
    const incomplete = await api.post(`/api/sessions/${sessionId}/complete`, {});
    expect(incomplete.status).toBe(422);
    expect(incomplete.body.error.code).toBe('NOT_ALL_ANSWERED');
    expect(incomplete.body.error.details.missingWordIds).toEqual(bank.wordIds.slice(1));
    const stillLearning = h.db.prepare("SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND bank_id = ? AND status = 'learning'").get(user.userId, bank.bankId) as { c: number };
    expect(stillLearning.c).toBe(8);
    const noCycles = h.db.prepare('SELECT COUNT(*) AS c FROM anti_cycles WHERE user_id = ?').get(user.userId) as { c: number };
    expect(noCycles.c).toBe(0);
    const stillActive = await api.get(`/api/sessions/${sessionId}`);
    expect(stillActive.body.status).toBe('active');
    expect(stillActive.body.phase).toBe('testing');

    // Answer the remaining seven: first five known, last three forgot.
    for (let i = 1; i < 8; i += 1) {
      const result = i < 5 ? 'known' : 'forgot';
      const res = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[i], result });
      expect(res.status).toBe(200);
      expect(res.body.accepted).toBe(true);
    }
    const lastState = await api.get(`/api/sessions/${sessionId}`);
    expect(lastState.body.stats).toEqual({ total: 8, answered: 8, known: 5, forgotten: 3 });

    const completed = await api.post(`/api/sessions/${sessionId}/complete`, {});
    expect(completed.status).toBe(200);
    const report = completed.body.report;
    expect(report).toEqual({
      kind: 'learn_test',
      total: 8,
      known: 5,
      forgotten: 3,
      accuracy: null,
      forgottenWords: bank.wordIds.slice(5).map((wordId, index) => ({ id: wordId, headword: `w00${6 + index}`, meaningZh: `w${6 + index} 的释义` })),
      sessionTotal: null,
      sessionKnown: null,
      remainingDue: null,
      completedAt: '2026-03-01T04:00:00.000Z',
    });

    // All words, including forgotten ones, become learned and get a 6-occurrence anti cycle.
    const learnedRows = h.db.prepare("SELECT word_id, status, learned_on, learned_at FROM user_words WHERE user_id = ? AND bank_id = ? ORDER BY word_id").all(user.userId, bank.bankId) as Array<{ word_id: number; status: string; learned_on: string; learned_at: string | null }>;
    expect(learnedRows).toHaveLength(8);
    for (const row of learnedRows) {
      expect(row.status).toBe('learned');
      expect(row.learned_on).toBe('2026-03-01');
      expect(row.learned_at).toBe('2026-03-01T04:00:00.000Z');
    }
    const cycles = h.db.prepare('SELECT id, word_id, base_on, completed_at FROM anti_cycles WHERE user_id = ? ORDER BY word_id').all(user.userId) as Array<{ id: number; word_id: number; base_on: string; completed_at: string | null }>;
    expect(cycles).toHaveLength(8);
    expect(cycles.map((c) => c.word_id)).toEqual(bank.wordIds);
    for (const cycle of cycles) {
      expect(cycle.base_on).toBe('2026-03-01');
      expect(cycle.completed_at).toBeNull();
      const occ = h.db.prepare('SELECT day_index, due_on, status FROM anti_occurrences WHERE cycle_id = ? ORDER BY day_index').all(cycle.id) as Array<{ day_index: number; due_on: string; status: string }>;
      const expectedDates = DUE_OFFSETS.map((offset) => {
        const d = new Date(Date.UTC(2026, 2, 1));
        d.setUTCDate(d.getUTCDate() + offset);
        return d.toISOString().slice(0, 10);
      });
      expect(occ.map((o) => [o.day_index, o.due_on, o.status])).toEqual([
        [1, expectedDates[0], 'pending'],
        [2, expectedDates[1], 'pending'],
        [3, expectedDates[2], 'pending'],
        [4, expectedDates[3], 'pending'],
        [5, expectedDates[4], 'pending'],
        [6, expectedDates[5], 'pending'],
      ]);
    }
    const totalOcc = h.db.prepare('SELECT COUNT(*) AS c FROM anti_occurrences WHERE user_id = ?').get(user.userId) as { c: number };
    expect(totalOcc.c).toBe(48);

    // Completed session snapshot carries the same report.
    const doneSnap = await api.get(`/api/sessions/${sessionId}`);
    expect(doneSnap.status).toBe(200);
    expect(doneSnap.body.status).toBe('completed');
    expect(doneSnap.body.phase).toBe('completed');
    expect(doneSnap.body.groups).toEqual([]);
    expect(doneSnap.body.report).toEqual(report);
    expect(doneSnap.body.stats).toEqual({ total: 8, answered: 8, known: 5, forgotten: 3 });
    expect(doneSnap.body.words.every((w: { answer: string | null }) => w.answer !== null)).toBe(true);

    // Replay is idempotent, even on a later day.
    h.advanceDays(3);
    const replay = await api.post(`/api/sessions/${sessionId}/complete`, {});
    expect(replay.status).toBe(200);
    expect(replay.body.report).toEqual(report);
    const noNewOcc = h.db.prepare('SELECT COUNT(*) AS c FROM anti_occurrences WHERE user_id = ?').get(user.userId) as { c: number };
    expect(noNewOcc.c).toBe(48);
    // Answering a completed session is rejected.
    const lateAnswer = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[0], result: 'forgot' });
    expect(lateAnswer.status).toBe(409);
    expect(lateAnswer.body.error.code).toBe('INVALID_PHASE');

    // Nothing is due on the learning day itself; tomorrow all 8 words are due.
    const day3 = await api.get(`/api/anti/today?bankId=${bank.bankId}`);
    // Day 4 (2026-03-04): due dates 03-02, 03-03 (overdue) and 03-05 (future) -> all 8 words due/overdue.
    expect(day3.status).toBe(200);
    expect(day3.body.localDate).toBe('2026-03-04');
    expect(day3.body.dueCount).toBe(8);
    expect(day3.body.overdueCount).toBe(8);
  });

  it('uses learned_on (first heard day) rather than test completion day as the schedule base', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(3) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const created = await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
    const sessionId: number = created.body.sessionId;
    await screenAll(api, sessionId, bank.wordIds, 'unknown');
    await api.post(`/api/sessions/${sessionId}/start-recognize`, {});
    // Hear only word 0 on day 1; hear the rest and submit the test on day 2.
    await api.post(`/api/sessions/${sessionId}/heard`, { wordId: bank.wordIds[0] });
    h.advanceDays(1);
    await api.post(`/api/sessions/${sessionId}/heard`, { wordId: bank.wordIds[1] });
    await api.post(`/api/sessions/${sessionId}/heard`, { wordId: bank.wordIds[2] });
    await api.post(`/api/sessions/${sessionId}/start-test`, {});
    for (const wordId of bank.wordIds) await api.post(`/api/sessions/${sessionId}/answer`, { wordId, result: 'known' });
    const completed = await api.post(`/api/sessions/${sessionId}/complete`, {});
    expect(completed.status).toBe(200);
    expect(completed.body.report.completedAt).toBe('2026-03-02T04:00:00.000Z');

    const getCycle = (wordId: number) => h.db.prepare('SELECT id, base_on FROM anti_cycles WHERE user_id = ? AND word_id = ?').get(user.userId, wordId) as { id: number; base_on: string };
    const cycle0 = getCycle(bank.wordIds[0]!);
    const cycle1 = getCycle(bank.wordIds[1]!);
    expect(cycle0.base_on).toBe('2026-03-01');
    expect(cycle1.base_on).toBe('2026-03-02');
    const occ0 = h.db.prepare('SELECT due_on FROM anti_occurrences WHERE cycle_id = ? ORDER BY day_index').all(cycle0.id) as Array<{ due_on: string }>;
    expect(occ0.map((o) => o.due_on)).toEqual(['2026-03-02', '2026-03-03', '2026-03-05', '2026-03-08', '2026-03-16', '2026-03-22']);

    // On 2026-03-02 only word 0 is due (its D0+1); words heard on day 2 start on 03-03.
    const today = await api.get(`/api/anti/today?bankId=${bank.bankId}`);
    expect(today.body.localDate).toBe('2026-03-02');
    expect(today.body.dueCount).toBe(1);
    expect(today.body.overdueCount).toBe(0);
    expect(today.body.status).toBe('available');

    // Completed session keeps its creation-day localDate.
    const snap = await api.get(`/api/sessions/${sessionId}`);
    expect(snap.body.localDate).toBe('2026-03-01');
  });

  it('computes natural days in the account timezone (Asia/Shanghai) around UTC midnight', async () => {
    // 2026-03-01T16:30:00Z is 2026-03-02 00:30 in Asia/Shanghai.
    const h = await makeHarness('2026-03-01T16:30:00.000Z');
    harness = h;
    const bank = seedBank(h, { slug: 'core', words: makeWords(1) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const created = await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
    const sessionId: number = created.body.sessionId;
    const snap = await api.get(`/api/sessions/${sessionId}`);
    expect(snap.body.localDate).toBe('2026-03-02');
    await screenAll(api, sessionId, bank.wordIds, 'unknown');
    await api.post(`/api/sessions/${sessionId}/start-recognize`, {});
    const heard = await api.post(`/api/sessions/${sessionId}/heard`, { wordId: bank.wordIds[0] });
    expect(heard.body.learnedOn).toBe('2026-03-02');
    await api.post(`/api/sessions/${sessionId}/start-test`, {});
    await api.post(`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[0], result: 'known' });
    await api.post(`/api/sessions/${sessionId}/complete`, {});
    const cycle = h.db.prepare('SELECT base_on FROM anti_cycles WHERE user_id = ?').get(user.userId) as { base_on: string };
    expect(cycle.base_on).toBe('2026-03-02');
    const firstDue = h.db.prepare('SELECT MIN(due_on) AS d FROM anti_occurrences WHERE user_id = ?').get(user.userId) as { d: string };
    expect(firstDue.d).toBe('2026-03-03');
    // Same UTC instant one day later is 2026-03-03 00:30 in Shanghai -> the learned word is due.
    h.setNow('2026-03-02T16:30:00.000Z');
    const today = await api.get(`/api/anti/today?bankId=${bank.bankId}`);
    expect(today.body.localDate).toBe('2026-03-03');
    expect(today.body.dueCount).toBe(1);
  });

  it('isolates sessions across users and validates answer payloads', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(2) });
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bob');
    const aliceApi = authed(h, alice.cookie);
    const bobApi = authed(h, bob.cookie);
    const created = await aliceApi.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
    const sessionId: number = created.body.sessionId;
    await screenAll(aliceApi, sessionId, bank.wordIds, 'unknown');
    await aliceApi.post(`/api/sessions/${sessionId}/start-recognize`, {});

    for (const [method, path, body] of [
      ['POST', `/api/sessions/${sessionId}/heard`, { wordId: bank.wordIds[0] }],
      ['POST', `/api/sessions/${sessionId}/start-test`, {}],
      ['POST', `/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[0], result: 'known' }],
      ['POST', `/api/sessions/${sessionId}/complete`, {}],
    ] as const) {
      const res = await (bobApi as unknown as { post: (url: string, body: unknown) => Promise<{ status: number }> }).post(path, body);
      expect(res.status).toBe(404);
    }
    const badBody = await aliceApi.post(`/api/sessions/${sessionId}/answer`, { wordId: bank.wordIds[0], result: 'maybe' });
    expect(badBody.status).toBe(400);
    expect(badBody.body.error.code).toBe('VALIDATION_ERROR');
    const bobHome = await bobApi.get(`/api/banks/${bank.bankId}/home`);
    expect(bobHome.status).toBe(200);
    expect(bobHome.body.stats.known).toBe(0);
    expect(bobHome.body.activeSessions.learn).toBeNull();
  });
});

describe('home statistics', () => {
  it('computes status buckets and review pool summaries for the current user only', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', title: '核心词库', words: makeWords(12) });
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bob');
    const api = authed(h, alice.cookie);
    const created = await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
    const sessionId: number = created.body.sessionId;
    // 2 known, then 5 unknown; hear 3 of the 5.
    await screenAll(api, sessionId, bank.wordIds.slice(0, 2), 'known');
    await screenAll(api, sessionId, bank.wordIds.slice(2, 7), 'unknown');
    await api.post(`/api/sessions/${sessionId}/start-recognize`, {});
    for (const wordId of bank.wordIds.slice(2, 5)) await api.post(`/api/sessions/${sessionId}/heard`, { wordId });

    const home = await api.get(`/api/banks/${bank.bankId}/home`);
    expect(home.status).toBe(200);
    expect(home.body.bank).toEqual({
      id: bank.bankId, slug: 'core', title: '核心词库', description: '', wordCount: 12,
      kind: 'official', ownerUserId: null, version: null,
    });
    expect(home.body.today).toBe('2026-03-01');
    expect(home.body.stats).toEqual({
      total: 12, known: 2, toLearn: 2, learning: 3, learned: 0, unseen: 5,
      inLearning: 3, learnedTotal: 5, remaining: 7, todayLearned: 3,
    });
    expect(home.body.activeSessions.learn).toEqual({ id: sessionId, phase: 'recognizing' });
    expect(home.body.activeSessions.review).toBeNull();
    expect(home.body.activeSessions.anti).toBeNull();
    expect(home.body.reviewPool).toEqual({ mCount: 0, pCount: 0, total: 0 });
    expect(home.body.anti).toEqual({
      localDate: '2026-03-01', status: 'none', dueCount: 0, overdueCount: 0, activeSessionId: null, todayReport: null,
    });

    // Bob's home is untouched by Alice's progress.
    const bobHome = await authed(h, bob.cookie).get(`/api/banks/${bank.bankId}/home`);
    expect(bobHome.status).toBe(200);
    expect(bobHome.body.stats).toEqual({
      total: 12, known: 0, toLearn: 0, learning: 0, learned: 0, unseen: 12,
      inLearning: 0, learnedTotal: 0, remaining: 12, todayLearned: 0,
    });
    expect(bobHome.body.activeSessions).toEqual({ learn: null, review: null, anti: null });

    const missing = await api.get('/api/banks/99999/home');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('BANK_NOT_FOUND');
    const anon = await call(h, 'GET', `/api/banks/${bank.bankId}/home`);
    expect(anon.status).toBe(401);

    // Finish the learning flow: 5 learned on top of 2 known -> derived totals update.
    for (const wordId of bank.wordIds.slice(5, 7)) await api.post(`/api/sessions/${sessionId}/heard`, { wordId });
    await api.post(`/api/sessions/${sessionId}/start-test`, {});
    for (const wordId of bank.wordIds.slice(2, 7)) await api.post(`/api/sessions/${sessionId}/answer`, { wordId, result: 'known' });
    const done = await api.post(`/api/sessions/${sessionId}/complete`, {});
    expect(done.status).toBe(200);
    const home2 = await api.get(`/api/banks/${bank.bankId}/home`);
    expect(home2.body.stats).toEqual({
      total: 12, known: 2, toLearn: 0, learning: 0, learned: 5, unseen: 5,
      inLearning: 5, learnedTotal: 7, remaining: 5, todayLearned: 5,
    });
    expect(home2.body.activeSessions.learn).toBeNull();
    expect(home2.body.reviewPool).toEqual({ mCount: 5, pCount: 0, total: 5 });
  });
});
