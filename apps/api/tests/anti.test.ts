import { afterEach, describe, expect, it } from 'vitest';
import { authed, call, makeHarness, makeWords, newLearnedOn, registerUser, seedAntiCycle, seedBank, seedLearnedWord, seedUserWord, type Harness } from './helpers.ts';

let harness: Harness | null = null;
const TODAY = '2026-03-01';

async function setup(startIso?: string): Promise<Harness> {
  harness = await makeHarness(startIso);
  return harness;
}

afterEach(async () => {
  if (harness) {
    await harness.close();
    harness = null;
  }
});

describe('anti-forgetting queue, closure and report', () => {
  it('deduplicates due words, accumulates overdue work, closes all overdue occurrences in one answer and reports daily metrics', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', title: '核心词库', words: makeWords(6) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const ids = bank.wordIds;
    // a: learned 10 days ago -> 4 overdue occurrences (D-9, D-8, D-6, D-3) and 2 future ones.
    seedLearnedWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[0]!, learnedOn: newLearnedOn(TODAY, 10) });
    // b: learned yesterday -> due today only.
    seedLearnedWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[1]!, learnedOn: newLearnedOn(TODAY, 1) });
    // c: learned 22 days ago -> all 6 occurrences overdue.
    seedLearnedWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[2]!, learnedOn: newLearnedOn(TODAY, 22) });
    // d: learned today -> nothing due until tomorrow.
    seedLearnedWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[3]!, learnedOn: TODAY });
    // e: still learning (not yet tested) even though an occurrence would be due: excluded from the queue.
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[4]!, status: 'learning', learnedOn: newLearnedOn(TODAY, 1) });
    seedAntiCycle(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[4]!, learnedOn: newLearnedOn(TODAY, 1) });
    // ids[5] unseen.

    const today = await api.get(`/api/anti/today?bankId=${bank.bankId}`);
    expect(today.status).toBe(200);
    expect(today.body).toEqual({
      localDate: TODAY, status: 'available', dueCount: 3, overdueCount: 2, activeSessionId: null, todayReport: null,
    });
    const home = await api.get(`/api/banks/${bank.bankId}/home`);
    expect(home.body.anti).toEqual(today.body);

    const created = await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    expect(created.status).toBe(200);
    expect(created.body.created).toBe(true);
    const sid: number = created.body.sessionId;
    const resume = await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    expect(resume.body).toEqual({ sessionId: sid, created: false });

    const snap = await api.get(`/api/sessions/${sid}`);
    expect(snap.status).toBe(200);
    expect(String(snap.res.headers['cache-control'])).toBe('no-store');
    expect(snap.body).toMatchObject({ id: sid, bankId: bank.bankId, kind: 'anti', phase: 'anti_answering', status: 'active', localDate: TODAY });
    expect((snap.body.words as Array<{ id: number; source: string; weight: number | null }>).map((w) => w.id)).toEqual([ids[0], ids[1], ids[2]]);
    expect((snap.body.words as Array<{ source: string; weight: number | null }>).every((w) => w.source === 'due' && w.weight === null)).toBe(true);
    expect(snap.body.stats).toEqual({ total: 3, answered: 0, known: 0, forgotten: 0 });
    const inProgress = await api.get(`/api/anti/today?bankId=${bank.bankId}`);
    expect(inProgress.body).toMatchObject({ status: 'in_progress', dueCount: 3, overdueCount: 2, activeSessionId: sid, todayReport: null });

    // Answer c (all 6 occurrences overdue) as forgot: everything closes at once.
    const cAns = await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[2], result: 'forgot' });
    expect(cAns.status).toBe(200);
    expect(cAns.body).toEqual({
      accepted: true, item: { wordId: ids[2], result: 'forgot', answeredAt: '2026-03-01T04:00:00.000Z' },
      stats: { total: 3, answered: 1, known: 0, forgotten: 1 },
    });
    const occC = h.db.prepare('SELECT status, result, resolved_on, resolved_at, resolved_session_id FROM anti_occurrences WHERE user_id = ? AND word_id = ? ORDER BY day_index').all(user.userId, ids[2]!) as Array<{ status: string; result: string; resolved_on: string; resolved_at: string; resolved_session_id: number }>;
    expect(occC).toHaveLength(6);
    for (const occ of occC) {
      expect(occ).toEqual({ status: 'done', result: 'forgot', resolved_on: TODAY, resolved_at: '2026-03-01T04:00:00.000Z', resolved_session_id: sid });
    }
    const cycleC = h.db.prepare('SELECT completed_at FROM anti_cycles WHERE user_id = ? AND word_id = ?').get(user.userId, ids[2]!) as { completed_at: string | null };
    expect(cycleC.completed_at).toBe('2026-03-01T04:00:00.000Z');

    // Answer a (4 overdue + 2 future): only due_on <= session.local_date close; the future two stay pending.
    const aAns = await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[0], result: 'known' });
    expect(aAns.body.accepted).toBe(true);
    expect(aAns.body.stats).toEqual({ total: 3, answered: 2, known: 1, forgotten: 1 });
    const occA = h.db.prepare('SELECT day_index, due_on, status, result, resolved_on FROM anti_occurrences WHERE user_id = ? AND word_id = ? ORDER BY day_index').all(user.userId, ids[0]!) as Array<{ day_index: number; due_on: string; status: string; result: string | null; resolved_on: string | null }>;
    expect(occA.map((o) => [o.day_index, o.status, o.result, o.resolved_on])).toEqual([
      [1, 'done', 'known', TODAY],
      [2, 'done', 'known', TODAY],
      [3, 'done', 'known', TODAY],
      [4, 'done', 'known', TODAY],
      [5, 'pending', null, null],
      [6, 'pending', null, null],
    ]);
    const cycleA = h.db.prepare('SELECT completed_at FROM anti_cycles WHERE user_id = ? AND word_id = ?').get(user.userId, ids[0]!) as { completed_at: string | null };
    expect(cycleA.completed_at).toBeNull();

    // Changing an anti answer before completion is accepted and re-syncs this session's
    // settled occurrences plus the day's answer row.
    const changed = await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[0], result: 'forgot' });
    expect(changed.status).toBe(200);
    expect(changed.body).toEqual({
      accepted: true, item: { wordId: ids[0], result: 'forgot', answeredAt: '2026-03-01T04:00:00.000Z' },
      stats: { total: 3, answered: 2, known: 0, forgotten: 2 },
    });
    const occAChanged = h.db.prepare('SELECT day_index, status, result, resolved_on, resolved_session_id FROM anti_occurrences WHERE user_id = ? AND word_id = ? ORDER BY day_index').all(user.userId, ids[0]!) as Array<{ day_index: number; status: string; result: string | null; resolved_on: string | null; resolved_session_id: number | null }>;
    expect(occAChanged.map((o) => [o.day_index, o.status, o.result, o.resolved_on, o.resolved_session_id])).toEqual([
      [1, 'done', 'forgot', TODAY, sid],
      [2, 'done', 'forgot', TODAY, sid],
      [3, 'done', 'forgot', TODAY, sid],
      [4, 'done', 'forgot', TODAY, sid],
      [5, 'pending', null, null, null],
      [6, 'pending', null, null, null],
    ]);
    const dayAChanged = h.db.prepare('SELECT result, first_session_id FROM anti_day_answers WHERE user_id = ? AND bank_id = ? AND local_date = ? AND word_id = ?').get(user.userId, bank.bankId, TODAY, ids[0]!) as { result: string; first_session_id: number };
    expect(dayAChanged).toEqual({ result: 'forgot', first_session_id: sid });
    // Repeating the same choice is idempotent.
    const same = await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[0], result: 'forgot' });
    expect(same.status).toBe(200);
    expect(same.body.accepted).toBe(true);
    expect(same.body.item.result).toBe('forgot');
    expect(same.body.stats).toEqual({ total: 3, answered: 2, known: 0, forgotten: 2 });
    // Change it back to known so the rest of the scenario keeps its planned report.
    const restored = await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[0], result: 'known' });
    expect(restored.status).toBe(200);
    expect(restored.body.accepted).toBe(true);
    expect(restored.body.item.result).toBe('known');
    expect(restored.body.stats).toEqual({ total: 3, answered: 2, known: 1, forgotten: 1 });
    const dayA = h.db.prepare('SELECT result, first_session_id FROM anti_day_answers WHERE user_id = ? AND bank_id = ? AND local_date = ? AND word_id = ?').get(user.userId, bank.bankId, TODAY, ids[0]!) as { result: string; first_session_id: number };
    expect(dayA).toEqual({ result: 'known', first_session_id: sid });
    const occAKnown = h.db.prepare("SELECT status, result FROM anti_occurrences WHERE user_id = ? AND word_id = ? AND status = 'done'").all(user.userId, ids[0]!) as Array<{ status: string; result: string }>;
    expect(occAKnown.every((o) => o.result === 'known')).toBe(true);

    // Incomplete completion: 422, no partial writes.
    const incomplete = await api.post(`/api/sessions/${sid}/complete`, {});
    expect(incomplete.status).toBe(422);
    expect(incomplete.body.error.code).toBe('NOT_ALL_ANSWERED');
    expect(incomplete.body.error.details).toEqual({ missingWordIds: [ids[1]] });
    expect((await api.get(`/api/sessions/${sid}`)).body.status).toBe('active');

    // Answer b, then complete.
    const bAns = await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[1], result: 'known' });
    expect(bAns.body.accepted).toBe(true);
    expect(bAns.body.stats).toEqual({ total: 3, answered: 3, known: 2, forgotten: 1 });
    const completed = await api.post(`/api/sessions/${sid}/complete`, {});
    expect(completed.status).toBe(200);
    const report = completed.body.report;
    expect(report).toEqual({
      kind: 'anti', total: 3, known: 2, forgotten: 1, accuracy: 2 / 3,
      forgottenWords: [{ id: ids[2], headword: 'w003', meaningZh: 'w3 的释义' }],
      sessionTotal: 3, sessionKnown: 2, remainingDue: 0, finalReview: null, completedAt: '2026-03-01T04:00:00.000Z',
    });

    // Completed snapshot, replay idempotency, and today's cumulative report.
    const doneSnap = await api.get(`/api/sessions/${sid}`);
    expect(doneSnap.body.status).toBe('completed');
    expect(doneSnap.body.phase).toBe('completed');
    expect(doneSnap.body.report).toEqual(report);
    expect(doneSnap.body.stats).toEqual({ total: 3, answered: 3, known: 2, forgotten: 1 });
    const after = await api.get(`/api/anti/today?bankId=${bank.bankId}`);
    expect(after.body).toEqual({
      localDate: TODAY, status: 'done', dueCount: 0, overdueCount: 0, activeSessionId: null,
      todayReport: {
        kind: 'anti', total: 3, known: 2, forgotten: 1, accuracy: 2 / 3,
        forgottenWords: [{ id: ids[2], headword: 'w003', meaningZh: 'w3 的释义' }],
        sessionTotal: null, sessionKnown: null, remainingDue: 0, finalReview: null, completedAt: '2026-03-01T04:00:00.000Z',
      },
    });
    const noMore = await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    expect(noMore.status).toBe(409);
    expect(noMore.body.error.code).toBe('NO_DUE_WORDS');
    const replay = await api.post(`/api/sessions/${sid}/complete`, {});
    expect(replay.status).toBe(200);
    expect(replay.body.report).toEqual(report);
    const dayAnswerCount = h.db.prepare('SELECT COUNT(*) AS c FROM anti_day_answers WHERE user_id = ? AND bank_id = ? AND local_date = ?').get(user.userId, bank.bankId, TODAY) as { c: number };
    expect(dayAnswerCount.c).toBe(3);

    // Next day: b (its second occurrence, D0+2) and d (D0+1) are due; a's next occurrence is later.
    h.advanceDays(1);
    const nextDay = await api.get(`/api/anti/today?bankId=${bank.bankId}`);
    expect(nextDay.body.localDate).toBe('2026-03-02');
    expect(nextDay.body.dueCount).toBe(2);
    expect(nextDay.body.overdueCount).toBe(0);
    expect(nextDay.body.status).toBe('available');
    expect(nextDay.body.todayReport).toBeNull();
  });

  it('keeps the report in sync when an answer is changed before completion and locks it afterwards', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(2) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const ids = bank.wordIds;
    seedLearnedWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[0]!, learnedOn: newLearnedOn(TODAY, 1) });
    seedLearnedWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[1]!, learnedOn: newLearnedOn(TODAY, 1) });
    const created = await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    const sid: number = created.body.sessionId;

    const first = await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[0], result: 'known' });
    expect(first.body.accepted).toBe(true);
    h.advanceHours(1);
    const changed = await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[0], result: 'forgot' });
    expect(changed.body).toEqual({
      accepted: true,
      item: { wordId: ids[0], result: 'forgot', answeredAt: '2026-03-01T05:00:00.000Z' },
      stats: { total: 2, answered: 1, known: 0, forgotten: 1 },
    });
    const occ = h.db.prepare('SELECT status, result, resolved_on, resolved_at, resolved_session_id FROM anti_occurrences WHERE user_id = ? AND word_id = ? AND day_index = 1').get(user.userId, ids[0]!) as { status: string; result: string; resolved_on: string; resolved_at: string; resolved_session_id: number };
    expect(occ).toEqual({ status: 'done', result: 'forgot', resolved_on: TODAY, resolved_at: '2026-03-01T04:00:00.000Z', resolved_session_id: sid });
    const day = h.db.prepare('SELECT result, first_session_id, answered_at FROM anti_day_answers WHERE user_id = ? AND bank_id = ? AND local_date = ? AND word_id = ?').get(user.userId, bank.bankId, TODAY, ids[0]!) as { result: string; first_session_id: number; answered_at: string };
    expect(day).toEqual({ result: 'forgot', first_session_id: sid, answered_at: '2026-03-01T05:00:00.000Z' });
    const future = h.db.prepare("SELECT COUNT(*) AS c FROM anti_occurrences WHERE user_id = ? AND word_id = ? AND status = 'pending'").get(user.userId, ids[0]!) as { c: number };
    expect(future.c).toBe(5);

    await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[1], result: 'known' });
    const done = await api.post(`/api/sessions/${sid}/complete`, {});
    expect(done.status).toBe(200);
    expect(done.body.report).toEqual({
      kind: 'anti', total: 2, known: 1, forgotten: 1, accuracy: 0.5,
      forgottenWords: [{ id: ids[0], headword: 'w001', meaningZh: 'w1 的释义' }],
      sessionTotal: 2, sessionKnown: 1, remainingDue: 0, finalReview: null, completedAt: '2026-03-01T05:00:00.000Z',
    });
    expect(done.body.snapshot.status).toBe('completed');
    const late = await api.post(`/api/sessions/${sid}/answer`, { wordId: ids[0], result: 'known' });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('INVALID_PHASE');
  });

  it('expires unfinished anti sessions on day rollover, keeps answers, carries pending words and allows a new session', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(4) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const ids = bank.wordIds;
    seedLearnedWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[0]!, learnedOn: newLearnedOn(TODAY, 1) });
    seedLearnedWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[1]!, learnedOn: newLearnedOn(TODAY, 2) });

    const day1 = await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    const sid1: number = day1.body.sessionId;
    const ans = await api.post(`/api/sessions/${sid1}/answer`, { wordId: ids[0], result: 'known' });
    expect(ans.body.accepted).toBe(true);

    // Day 2: the old session is expired on first read and marked abandoned; no report is frozen.
    h.advanceDays(1);
    const expired = await api.get(`/api/sessions/${sid1}`);
    expect(expired.status).toBe(409);
    expect(expired.body.error.code).toBe('SESSION_EXPIRED');
    const oldRow = h.db.prepare('SELECT status, summary_json, completed_at FROM study_sessions WHERE id = ?').get(sid1) as { status: string; summary_json: string | null; completed_at: string | null };
    expect(oldRow).toEqual({ status: 'abandoned', summary_json: null, completed_at: null });
    const expiredAgain = await api.get(`/api/sessions/${sid1}`);
    expect(expiredAgain.status).toBe(409);
    expect(expiredAgain.body.error.code).toBe('SESSION_EXPIRED');
    // Already-given answers remain effective for day 1.
    const day1Answers = h.db.prepare('SELECT COUNT(*) AS c FROM anti_day_answers WHERE user_id = ? AND local_date = ?').get(user.userId, TODAY) as { c: number };
    expect(day1Answers.c).toBe(1);
    const day1Closed = h.db.prepare('SELECT COUNT(*) AS c FROM anti_occurrences WHERE user_id = ? AND word_id = ? AND status = ?').get(user.userId, ids[0]!, 'done') as { c: number };
    expect(day1Closed.c).toBe(1);

    // Today (2026-03-02): a is due again (second occurrence) and b's two missed occurrences remain pending -> two distinct words.
    const today2 = await api.get(`/api/anti/today?bankId=${bank.bankId}`);
    expect(today2.body).toEqual({
      localDate: '2026-03-02', status: 'available', dueCount: 2, overdueCount: 1, activeSessionId: null, todayReport: null,
    });
    const day2 = await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    expect(day2.status).toBe(200);
    expect(day2.body.created).toBe(true);
    const sid2: number = day2.body.sessionId;
    expect(sid2).not.toBe(sid1);
    const snap2 = await api.get(`/api/sessions/${sid2}`);
    expect((snap2.body.words as Array<{ id: number }>).map((w) => w.id)).toEqual([ids[0], ids[1]]);

    // Day 3: an answer to the day-2 session is rejected as expired and marks it abandoned; complete behaves the same.
    h.advanceDays(1);
    const lateAnswer = await api.post(`/api/sessions/${sid2}/answer`, { wordId: ids[0], result: 'known' });
    expect(lateAnswer.status).toBe(409);
    expect(lateAnswer.body.error.code).toBe('SESSION_EXPIRED');
    const row2 = h.db.prepare('SELECT status, summary_json FROM study_sessions WHERE id = ?').get(sid2) as { status: string; summary_json: string | null };
    expect(row2).toEqual({ status: 'abandoned', summary_json: null });
    const lateComplete = await api.post(`/api/sessions/${sid2}/complete`, {});
    expect(lateComplete.status).toBe(409);
    expect(lateComplete.body.error.code).toBe('SESSION_EXPIRED');

    // Day 3 queue is recomputed from pending occurrences; a fresh session can start despite the expired ones.
    const today3 = await api.get(`/api/anti/today?bankId=${bank.bankId}`);
    expect(today3.body.localDate).toBe('2026-03-03');
    expect(today3.body.status).toBe('available');
    expect(today3.body.dueCount).toBe(2);
    expect(today3.body.activeSessionId).toBeNull();
    const day3 = await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    expect(day3.status).toBe(200);
    expect(day3.body.created).toBe(true);
    const sid3: number = day3.body.sessionId;
    expect((await api.get(`/api/sessions/${sid3}`)).body.words).toHaveLength(2);
  });

  it('freezes the queue per session, allows a second same-day session for newly overdue words and reports day-cumulative accuracy', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(3) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const ids = bank.wordIds;
    seedLearnedWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[0]!, learnedOn: newLearnedOn(TODAY, 1) });
    seedLearnedWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[1]!, learnedOn: newLearnedOn(TODAY, 1) });

    const first = await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    const sid1: number = first.body.sessionId;
    // A new overdue word appears while session 1 is already active.
    seedLearnedWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[2]!, learnedOn: newLearnedOn(TODAY, 1) });
    const frozen = await api.get(`/api/sessions/${sid1}`);
    expect((frozen.body.words as Array<{ id: number }>).map((w) => w.id)).toEqual([ids[0], ids[1]]);

    await api.post(`/api/sessions/${sid1}/answer`, { wordId: ids[0], result: 'known' });
    await api.post(`/api/sessions/${sid1}/answer`, { wordId: ids[1], result: 'forgot' });
    const done1 = await api.post(`/api/sessions/${sid1}/complete`, {});
    expect(done1.status).toBe(200);
    const report1 = done1.body.report;
    expect(report1).toEqual({
      kind: 'anti', total: 2, known: 1, forgotten: 1, accuracy: 0.5,
      forgottenWords: [{ id: ids[1], headword: 'w002', meaningZh: 'w2 的释义' }],
      sessionTotal: 2, sessionKnown: 1, remainingDue: 1, finalReview: null, completedAt: '2026-03-01T04:00:00.000Z',
    });

    // Still one overdue word left today -> available again with a cumulative todayReport from the first session.
    const midday = await api.get(`/api/anti/today?bankId=${bank.bankId}`);
    expect(midday.body).toEqual({
      localDate: TODAY, status: 'available', dueCount: 1, overdueCount: 0, activeSessionId: null,
      todayReport: {
        kind: 'anti', total: 2, known: 1, forgotten: 1, accuracy: 0.5,
        forgottenWords: [{ id: ids[1], headword: 'w002', meaningZh: 'w2 的释义' }],
        sessionTotal: null, sessionKnown: null, remainingDue: 1, finalReview: null, completedAt: '2026-03-01T04:00:00.000Z',
      },
    });

    const second = await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    expect(second.status).toBe(200);
    expect(second.body.created).toBe(true);
    const sid2: number = second.body.sessionId;
    const snap2 = await api.get(`/api/sessions/${sid2}`);
    expect((snap2.body.words as Array<{ id: number }>).map((w) => w.id)).toEqual([ids[2]]);
    await api.post(`/api/sessions/${sid2}/answer`, { wordId: ids[2], result: 'known' });
    const done2 = await api.post(`/api/sessions/${sid2}/complete`, {});
    expect(done2.status).toBe(200);
    const report2 = done2.body.report;
    expect(report2).toEqual({
      kind: 'anti', total: 3, known: 2, forgotten: 1, accuracy: 2 / 3,
      forgottenWords: [{ id: ids[1], headword: 'w002', meaningZh: 'w2 的释义' }],
      sessionTotal: 1, sessionKnown: 1, remainingDue: 0, finalReview: null, completedAt: '2026-03-01T04:00:00.000Z',
    });

    // The first session's frozen report stays as archived; today's live report is cumulative.
    expect((await api.get(`/api/sessions/${sid1}`)).body.report).toEqual(report1);
    expect((await api.get(`/api/sessions/${sid2}`)).body.report).toEqual(report2);
    const end = await api.get(`/api/anti/today?bankId=${bank.bankId}`);
    expect(end.body).toEqual({
      localDate: TODAY, status: 'done', dueCount: 0, overdueCount: 0, activeSessionId: null,
      todayReport: {
        kind: 'anti', total: 3, known: 2, forgotten: 1, accuracy: 2 / 3,
        forgottenWords: [{ id: ids[1], headword: 'w002', meaningZh: 'w2 的释义' }],
        sessionTotal: null, sessionKnown: null, remainingDue: 0, finalReview: null, completedAt: '2026-03-01T04:00:00.000Z',
      },
    });
    const noMore = await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    expect(noMore.status).toBe(409);
    expect(noMore.body.error.code).toBe('NO_DUE_WORDS');
  });

  it('rejects anti operations for other users and validates query parameters', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(2) });
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bob');
    const aliceApi = authed(h, alice.cookie);
    const bobApi = authed(h, bob.cookie);
    seedLearnedWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, learnedOn: newLearnedOn(TODAY, 1) });
    const created = await aliceApi.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    const sid: number = created.body.sessionId;
    expect((await bobApi.get(`/api/sessions/${sid}`)).status).toBe(404);
    expect((await bobApi.post(`/api/sessions/${sid}/answer`, { wordId: bank.wordIds[0], result: 'known' })).status).toBe(404);
    expect((await bobApi.post(`/api/sessions/${sid}/complete`, {})).status).toBe(404);

    const bobToday = await bobApi.get(`/api/anti/today?bankId=${bank.bankId}`);
    expect(bobToday.body).toEqual({
      localDate: TODAY, status: 'none', dueCount: 0, overdueCount: 0, activeSessionId: null, todayReport: null,
    });
    const bobCreate = await bobApi.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    expect(bobCreate.status).toBe(409);
    expect(bobCreate.body.error.code).toBe('NO_DUE_WORDS');

    expect((await call(h, 'GET', `/api/anti/today?bankId=${bank.bankId}`)).status).toBe(401);
    expect((await aliceApi.get('/api/anti/today')).status).toBe(400);
    expect((await aliceApi.get('/api/anti/today?bankId=abc')).status).toBe(400);
    expect((await aliceApi.get('/api/anti/today?bankId=99999')).status).toBe(404);
  });
});

describe('anti calendar', () => {
  // Fixed today in Asia/Shanghai: 2026-03-10 12:00.
  const CAL_TODAY = '2026-03-10';
  const CAL_START = '2026-03-10T04:00:00.000Z';

  function seedCalendarData(h: Harness, userId: number, bankId: number, wordIds: number[]) {
    const nowIso = '2026-03-10T04:00:00.000Z';
    let nextWord = 0;
    const addOccurrence = (dueOn: string, status: 'pending' | 'done', resolvedOn: string | null = null) => {
      const wordId = wordIds[nextWord]!;
      nextWord += 1;
      const cycle = h.db.prepare('INSERT INTO anti_cycles (user_id, bank_id, word_id, base_on, created_at) VALUES (?, ?, ?, ?, ?)').run(userId, bankId, wordId, dueOn, nowIso);
      const cycleId = Number(cycle.lastInsertRowid);
      h.db.prepare(
        `INSERT INTO anti_occurrences (cycle_id, user_id, bank_id, word_id, day_index, due_on, status, result, resolved_at, resolved_on, resolved_session_id)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        cycleId, userId, bankId, wordId, dueOn, status,
        status === 'done' ? 'known' : null,
        status === 'done' ? `${resolvedOn}T04:00:00.000Z` : null,
        status === 'done' ? resolvedOn : null,
      );
    };
    const addAnswer = (localDate: string, result: 'known' | 'forgot' = 'known') => {
      const wordId = wordIds[nextWord]!;
      nextWord += 1;
      h.db.prepare(
        'INSERT INTO anti_day_answers (user_id, bank_id, local_date, word_id, result, first_session_id, answered_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
      ).run(userId, bankId, localDate, wordId, result, `${localDate}T04:00:00.000Z`);
    };
    // 03-05: two due, both done on time, two answers on that day -> done
    addOccurrence('2026-03-05', 'done', '2026-03-05');
    addOccurrence('2026-03-05', 'done', '2026-03-05');
    addAnswer('2026-03-05');
    addAnswer('2026-03-05', 'forgot');
    // 03-06: two due, one on time, one made up on 03-07 -> makeup; one answer on 03-06
    addOccurrence('2026-03-06', 'done', '2026-03-06');
    addOccurrence('2026-03-06', 'done', '2026-03-07');
    addAnswer('2026-03-06');
    // 03-07: no due, one answer (make-up) -> done (no pending, no late)
    addAnswer('2026-03-07');
    // 03-08: two due, still pending -> overdue
    addOccurrence('2026-03-08', 'pending');
    addOccurrence('2026-03-08', 'pending');
    // 03-10 (today): three due, one done, two pending, one answer -> today
    addOccurrence(CAL_TODAY, 'done', CAL_TODAY);
    addOccurrence(CAL_TODAY, 'pending');
    addOccurrence(CAL_TODAY, 'pending');
    addAnswer(CAL_TODAY);
    // 03-12 (future): one due pending -> planned
    addOccurrence('2026-03-12', 'pending');
  }

  it('returns every day in range with due/done/pending/answered/late counts and states', async () => {
    const h = await setup(CAL_START);
    const bank = seedBank(h, { slug: 'core', words: makeWords(30) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    seedCalendarData(h, user.userId, bank.bankId, bank.wordIds);

    const res = await api.get(`/api/anti/calendar?bankId=${bank.bankId}&from=2026-03-04&to=2026-03-13`);
    expect(res.status).toBe(200);
    expect(res.body.today).toBe(CAL_TODAY);
    expect(res.body.from).toBe('2026-03-04');
    expect(res.body.to).toBe('2026-03-13');
    const days = res.body.days as Array<{ date: string; dueCount: number; doneCount: number; pendingCount: number; answeredCount: number; lateCount: number; state: string }>;
    expect(days.map((d) => d.date)).toEqual([
      '2026-03-04', '2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08',
      '2026-03-09', '2026-03-10', '2026-03-11', '2026-03-12', '2026-03-13',
    ]);
    expect(days[0]).toEqual({ date: '2026-03-04', dueCount: 0, doneCount: 0, pendingCount: 0, answeredCount: 0, lateCount: 0, state: 'none' });
    expect(days[1]).toEqual({ date: '2026-03-05', dueCount: 2, doneCount: 2, pendingCount: 0, answeredCount: 2, lateCount: 0, state: 'done' });
    expect(days[2]).toEqual({ date: '2026-03-06', dueCount: 2, doneCount: 2, pendingCount: 0, answeredCount: 1, lateCount: 1, state: 'makeup' });
    expect(days[3]).toEqual({ date: '2026-03-07', dueCount: 0, doneCount: 0, pendingCount: 0, answeredCount: 1, lateCount: 0, state: 'done' });
    expect(days[4]).toEqual({ date: '2026-03-08', dueCount: 2, doneCount: 0, pendingCount: 2, answeredCount: 0, lateCount: 0, state: 'overdue' });
    expect(days[5]).toEqual({ date: '2026-03-09', dueCount: 0, doneCount: 0, pendingCount: 0, answeredCount: 0, lateCount: 0, state: 'none' });
    expect(days[6]).toEqual({ date: '2026-03-10', dueCount: 3, doneCount: 1, pendingCount: 2, answeredCount: 1, lateCount: 0, state: 'today' });
    expect(days[7]).toEqual({ date: '2026-03-11', dueCount: 0, doneCount: 0, pendingCount: 0, answeredCount: 0, lateCount: 0, state: 'none' });
    expect(days[8]).toEqual({ date: '2026-03-12', dueCount: 1, doneCount: 0, pendingCount: 1, answeredCount: 0, lateCount: 0, state: 'planned' });
    expect(days[9]).toEqual({ date: '2026-03-13', dueCount: 0, doneCount: 0, pendingCount: 0, answeredCount: 0, lateCount: 0, state: 'none' });

    // Other users see an empty calendar.
    const bob = await registerUser(h, 'bob');
    const bobCal = await authed(h, bob.cookie).get(`/api/anti/calendar?bankId=${bank.bankId}&from=2026-03-04&to=2026-03-13`);
    expect(bobCal.status).toBe(200);
    expect((bobCal.body.days as Array<{ state: string; dueCount: number; answeredCount: number }>).every((d) => d.state === 'none' && d.dueCount === 0 && d.answeredCount === 0)).toBe(true);
  });

  it('validates calendar range (max 62 days), dates and auth', async () => {
    const h = await setup(CAL_START);
    const bank = seedBank(h, { slug: 'core', words: makeWords(2) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);

    const exact62 = await api.get(`/api/anti/calendar?bankId=${bank.bankId}&from=2026-01-02&to=2026-03-04`);
    expect(exact62.status).toBe(200);
    expect(exact62.body.days).toHaveLength(62);
    const tooLong = await api.get(`/api/anti/calendar?bankId=${bank.bankId}&from=2026-01-01&to=2026-03-04`);
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.code).toBe('VALIDATION_ERROR');
    const reversed = await api.get(`/api/anti/calendar?bankId=${bank.bankId}&from=2026-03-05&to=2026-03-04`);
    expect(reversed.status).toBe(400);
    expect(reversed.body.error.code).toBe('VALIDATION_ERROR');
    const badDate = await api.get(`/api/anti/calendar?bankId=${bank.bankId}&from=2026-02-30&to=2026-03-04`);
    expect(badDate.status).toBe(400);
    const badFormat = await api.get(`/api/anti/calendar?bankId=${bank.bankId}&from=2026-3-1&to=2026-03-04`);
    expect(badFormat.status).toBe(400);
    const missingBank = await api.get('/api/anti/calendar?from=2026-03-01&to=2026-03-04');
    expect(missingBank.status).toBe(400);
    const unknownBank = await api.get('/api/anti/calendar?bankId=99999&from=2026-03-01&to=2026-03-04');
    expect(unknownBank.status).toBe(404);
    const anon = await call(h, 'GET', `/api/anti/calendar?bankId=${bank.bankId}&from=2026-03-01&to=2026-03-04`);
    expect(anon.status).toBe(401);
  });
});
