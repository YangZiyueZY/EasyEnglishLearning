import { afterEach, describe, expect, it } from 'vitest';
import { authed, call, makeHarness, makeWords, registerUser, seedBank, seedUserWord, type Harness } from './helpers.ts';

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

async function setupLearn(wordCount = 60) {
  const h = await setup();
  const bank = seedBank(h, { slug: 'core', title: '核心词库', words: makeWords(wordCount) });
  const otherBank = seedBank(h, { slug: 'other', title: '其它词库', words: makeWords(2, 'x') });
  const user = await registerUser(h, 'alice');
  const api = authed(h, user.cookie);
  const created = await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
  expect(created.status).toBe(200);
  expect(created.body.created).toBe(true);
  return { h, bank, otherBank, user, api, sessionId: created.body.sessionId as number };
}

describe('learn session creation and screening snapshot', () => {
  it('creates a screening session, resumes it idempotently and returns the full snapshot', async () => {
    const { h, bank, user, api, sessionId } = await setupLearn(60);
    const again = await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ sessionId, created: false });

    const snap = await api.get(`/api/sessions/${sessionId}`);
    expect(snap.status).toBe(200);
    expect(String(snap.res.headers['cache-control'])).toBe('no-store');
    expect(snap.body).toMatchObject({
      id: sessionId, bankId: bank.bankId, bankTitle: '核心词库', kind: 'learn', phase: 'screening', status: 'active',
      localDate: '2026-03-01', revision: 1, words: [], groups: [], stats: null, report: null,
    });
    expect(snap.body.screening.items).toHaveLength(60);
    expect(snap.body.screening.items[0]).toEqual({
      id: bank.wordIds[0], headword: 'w001', phoneticUs: null, phoneticUk: null, meaningZh: 'w1 的释义', pos: 'n.', decision: null,
    });
    expect(snap.body.screening.items.map((i: { id: number }) => i.id)).toEqual(bank.wordIds);
    expect(snap.body.screening.stats).toEqual({
      known: 0, unknown: 0, limit: 45, remainingUnseen: 60, canUndo: false, lastStepNo: null,
    });
    // Other user cannot read the session.
    const bob = await registerUser(h, 'bob');
    const forbidden = await authed(h, bob.cookie).get(`/api/sessions/${sessionId}`);
    expect(forbidden.status).toBe(404);
    // Unauthenticated.
    const anon = await call(h, 'GET', `/api/sessions/${sessionId}`);
    expect(anon.status).toBe(401);
    expect(anon.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('rejects creating a learn session when there are no unseen words', async () => {
    const h = await setup();
    const empty = seedBank(h, { slug: 'empty', title: '空词库', words: [] });
    const bank = seedBank(h, { slug: 'full', title: '已学完', words: makeWords(2) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const noWords = await api.post('/api/sessions', { kind: 'learn', bankId: empty.bankId });
    expect(noWords.status).toBe(409);
    expect(noWords.body.error.code).toBe('NO_UNSEEN_WORDS');
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, status: 'known' });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[1]!, status: 'learned', learnedOn: '2026-02-28' });
    const exhausted = await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
    expect(exhausted.status).toBe(409);
    expect(exhausted.body.error.code).toBe('NO_UNSEEN_WORDS');
    const missingBank = await api.post('/api/sessions', { kind: 'learn', bankId: 9999 });
    expect(missingBank.status).toBe(404);
    const invalidKind = await api.post('/api/sessions', { kind: 'unknown', bankId: bank.bankId });
    expect(invalidKind.status).toBe(400);
    expect(invalidKind.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('screening decisions, 45 lock and undo stack', () => {
  it('locks any new decision at 45 unknown words and unlocks after undo', async () => {
    const { h, bank, user, api, sessionId } = await setupLearn(60);
    for (let i = 0; i < 45; i += 1) {
      const res = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[i], decision: 'unknown' });
      expect(res.status).toBe(200);
      expect(res.body.step).toEqual({ stepNo: i + 1, wordId: bank.wordIds[i], decision: 'unknown' });
      expect(res.body.stats).toEqual({
        known: 0, unknown: i + 1, limit: 45, remainingUnseen: 60 - (i + 1), canUndo: true, lastStepNo: i + 1,
      });
    }
    const blockedUnknown = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[45], decision: 'unknown' });
    expect(blockedUnknown.status).toBe(422);
    expect(blockedUnknown.body.error.code).toBe('SCREENING_FULL');
    // Even a known decision is rejected once 45 unknown words are active.
    const blockedKnown = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[45], decision: 'known' });
    expect(blockedKnown.status).toBe(422);
    expect(blockedKnown.body.error.code).toBe('SCREENING_FULL');
    // Re-deciding an already decided word reports ALREADY_DECIDED.
    const decided = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[0], decision: 'known' });
    expect(decided.status).toBe(409);
    expect(decided.body.error.code).toBe('ALREADY_DECIDED');

    // Undo the latest step (step 45) -> a specific word returns to unseen and screening unlocks.
    const undone = await api.post(`/api/sessions/${sessionId}/screen/undo`);
    expect(undone.status).toBe(200);
    expect(undone.body.undoneStep).toEqual({ stepNo: 45, wordId: bank.wordIds[44], decision: 'unknown' });
    expect(undone.body.stats).toEqual({
      known: 0, unknown: 44, limit: 45, remainingUnseen: 16, canUndo: true, lastStepNo: 44,
    });
    const removed = h.db.prepare('SELECT * FROM user_words WHERE user_id = ? AND word_id = ?').get(user.userId, bank.wordIds[44]);
    expect(removed).toBeUndefined();

    // New decisions continue from step 46; the undone step number is never reused.
    const known = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[45], decision: 'known' });
    expect(known.status).toBe(200);
    expect(known.body.step).toEqual({ stepNo: 46, wordId: bank.wordIds[45], decision: 'known' });
    expect(known.body.stats).toEqual({
      known: 1, unknown: 44, limit: 45, remainingUnseen: 15, canUndo: true, lastStepNo: 46,
    });
    const unknownRow = h.db.prepare('SELECT status, first_queued_at, learned_on FROM user_words WHERE user_id = ? AND word_id = ?').get(user.userId, bank.wordIds[0]) as { status: string; first_queued_at: string | null; learned_on: string | null };
    expect(unknownRow.status).toBe('to_learn');
    expect(unknownRow.first_queued_at).toBe('2026-03-01T04:00:00.000Z');
    expect(unknownRow.learned_on).toBeNull();
    const knownRow = h.db.prepare('SELECT status, first_queued_at FROM user_words WHERE user_id = ? AND word_id = ?').get(user.userId, bank.wordIds[45]) as { status: string; first_queued_at: string | null };
    expect(knownRow.status).toBe('known');
    expect(knownRow.first_queued_at).toBeNull();

    // Snapshot: undone word is unseen again (decision null), active decisions kept, sorted by rank.
    const snap = await api.get(`/api/sessions/${sessionId}`);
    const items = snap.body.screening.items as Array<{ id: number; decision: string | null }>;
    expect(items).toHaveLength(60);
    expect(items.find((i) => i.id === bank.wordIds[44])?.decision).toBeNull();
    expect(items.find((i) => i.id === bank.wordIds[0])?.decision).toBe('unknown');
    expect(items.find((i) => i.id === bank.wordIds[45])?.decision).toBe('known');
    expect(items.map((i) => i.id)).toEqual(bank.wordIds);
    expect(snap.body.screening.stats).toEqual({
      known: 1, unknown: 44, limit: 45, remainingUnseen: 15, canUndo: true, lastStepNo: 46,
    });
  });

  it('undoes steps strictly from the latest to the earliest and reports NOTHING_TO_UNDO when empty', async () => {
    const { h, bank, user, api, sessionId } = await setupLearn(5);
    await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[0], decision: 'known' });
    await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[1], decision: 'unknown' });
    const first = await api.post(`/api/sessions/${sessionId}/screen/undo`);
    expect(first.body.undoneStep).toEqual({ stepNo: 2, wordId: bank.wordIds[1], decision: 'unknown' });
    expect(first.body.stats).toEqual({ known: 1, unknown: 0, limit: 45, remainingUnseen: 4, canUndo: true, lastStepNo: 1 });
    const second = await api.post(`/api/sessions/${sessionId}/screen/undo`);
    expect(second.body.undoneStep).toEqual({ stepNo: 1, wordId: bank.wordIds[0], decision: 'known' });
    expect(second.body.stats).toEqual({ known: 0, unknown: 0, limit: 45, remainingUnseen: 5, canUndo: false, lastStepNo: null });
    const empty = await api.post(`/api/sessions/${sessionId}/screen/undo`);
    expect(empty.status).toBe(409);
    expect(empty.body.error.code).toBe('NOTHING_TO_UNDO');
    const remainingRows = h.db.prepare('SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND bank_id = ?').get(user.userId, bank.bankId) as { c: number };
    expect(remainingRows.c).toBe(0);
  });

  it('rejects screening words outside the bank, cross-user access and invalid bodies', async () => {
    const { h, bank, otherBank, api, sessionId } = await setupLearn(5);
    const foreignWord = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: otherBank.wordIds[0], decision: 'known' });
    expect(foreignWord.status).toBe(404);
    expect(foreignWord.body.error.code).toBe('WORD_NOT_FOUND');
    const missingWord = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: 99999, decision: 'known' });
    expect(missingWord.status).toBe(404);
    const invalidBody = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[0], decision: 'maybe' });
    expect(invalidBody.status).toBe(400);
    expect(invalidBody.body.error.code).toBe('VALIDATION_ERROR');

    const bob = await registerUser(h, 'bob');
    const bobScreen = await authed(h, bob.cookie).post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[0], decision: 'known' });
    expect(bobScreen.status).toBe(404);
    const bobUndo = await authed(h, bob.cookie).post(`/api/sessions/${sessionId}/screen/undo`, {});
    expect(bobUndo.status).toBe(404);
    const bobStart = await authed(h, bob.cookie).post(`/api/sessions/${sessionId}/start-recognize`, {});
    expect(bobStart.status).toBe(404);
  });
});

describe('start-recognize, heard gating and start-test', () => {
  it('requires at least one unknown word to start recognizing', async () => {
    const { bank, api, sessionId } = await setupLearn(5);
    await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[0], decision: 'known' });
    const none = await api.post(`/api/sessions/${sessionId}/start-recognize`, {});
    expect(none.status).toBe(409);
    expect(none.body.error.code).toBe('NOTHING_TO_LEARN');
    const snap = await api.get(`/api/sessions/${sessionId}`);
    expect(snap.body.phase).toBe('screening');
  });

  it('groups unknown words by 5 in step order, gates test on heard and records learned_on once', async () => {
    const { h, bank, user, api, sessionId } = await setupLearn(60);
    // Two known words at the start, twelve unknown words after them.
    const knownIds = [bank.wordIds[0]!, bank.wordIds[1]!];
    for (const wordId of knownIds) {
      const res = await api.post(`/api/sessions/${sessionId}/screen`, { wordId, decision: 'known' });
      expect(res.status).toBe(200);
    }
    const unknownIds = bank.wordIds.slice(2, 14);
    for (const wordId of unknownIds) {
      const res = await api.post(`/api/sessions/${sessionId}/screen`, { wordId, decision: 'unknown' });
      expect(res.status).toBe(200);
    }

    const started = await api.post(`/api/sessions/${sessionId}/start-recognize`, {});
    expect(started.status).toBe(200);
    expect(started.body.phase).toBe('recognizing');
    expect(started.body.screening).toBeNull();
    expect(started.body.words).toHaveLength(12);
    expect(started.body.groups).toEqual([
      { groupNo: 0, wordIds: unknownIds.slice(0, 5) },
      { groupNo: 1, wordIds: unknownIds.slice(5, 10) },
      { groupNo: 2, wordIds: unknownIds.slice(10, 12) },
    ]);
    expect(started.body.words.map((w: { id: number }) => w.id)).toEqual(unknownIds);
    expect(started.body.words.slice(0, 5).map((w: { position: number }) => w.position)).toEqual([0, 1, 2, 3, 4]);
    expect(started.body.words.slice(5, 10).map((w: { groupNo: number; position: number }) => [w.groupNo, w.position])).toEqual([[1, 0], [1, 1], [1, 2], [1, 3], [1, 4]]);
    expect(started.body.words.slice(10).map((w: { groupNo: number; position: number }) => [w.groupNo, w.position])).toEqual([[2, 0], [2, 1]]);
    expect(started.body.words[0]).toMatchObject({
      headword: 'w003', meaningZh: 'w3 的释义', heard: false, answer: null, answeredAt: null, source: 'screened_unknown', weight: null,
    });
    expect(started.body.stats).toEqual({ total: 12, answered: 0, known: 0, forgotten: 0 });
    const firstRevision = started.body.revision;

    // Repeated start-recognize returns the same grouping without changes.
    const again = await api.post(`/api/sessions/${sessionId}/start-recognize`, {});
    expect(again.status).toBe(200);
    expect(again.body.revision).toBe(firstRevision);
    expect(again.body.groups).toEqual(started.body.groups);
    const swCount = h.db.prepare('SELECT COUNT(*) AS c FROM session_words WHERE session_id = ?').get(sessionId) as { c: number };
    expect(swCount.c).toBe(12);

    // Screening and undo are frozen once recognizing started.
    const lateScreen = await api.post(`/api/sessions/${sessionId}/screen`, { wordId: bank.wordIds[20], decision: 'unknown' });
    expect(lateScreen.status).toBe(409);
    expect(lateScreen.body.error.code).toBe('INVALID_PHASE');
    const lateUndo = await api.post(`/api/sessions/${sessionId}/screen/undo`, {});
    expect(lateUndo.status).toBe(409);
    expect(lateUndo.body.error.code).toBe('INVALID_PHASE');

    // Cannot start the test before every word was heard.
    const blockedTest = await api.post(`/api/sessions/${sessionId}/start-test`, {});
    expect(blockedTest.status).toBe(422);
    expect(blockedTest.body.error.code).toBe('NOT_ALL_HEARD');
    expect(blockedTest.body.error.details.missingWordIds).toEqual(unknownIds);

    // A known word is not part of the session.
    const notInSession = await api.post(`/api/sessions/${sessionId}/heard`, { wordId: knownIds[0] });
    expect(notInSession.status).toBe(404);
    expect(notInSession.body.error.code).toBe('WORD_NOT_IN_SESSION');

    // First heard on 2026-03-01 sets learning + learned_on.
    const heard = await api.post(`/api/sessions/${sessionId}/heard`, { wordId: unknownIds[0] });
    expect(heard.status).toBe(200);
    expect(heard.body).toEqual({ wordId: unknownIds[0], heard: true, learnedOn: '2026-03-01' });
    const uw = h.db.prepare('SELECT status, first_heard_at, learned_on, learned_at FROM user_words WHERE user_id = ? AND word_id = ?').get(user.userId, unknownIds[0]) as { status: string; first_heard_at: string | null; learned_on: string | null; learned_at: string | null };
    expect(uw.status).toBe('learning');
    expect(uw.first_heard_at).toBe('2026-03-01T04:00:00.000Z');
    expect(uw.learned_on).toBe('2026-03-01');
    expect(uw.learned_at).toBeNull();

    // Next day: repeating heard is idempotent and must not move learned_on.
    h.advanceDays(1);
    const repeated = await api.post(`/api/sessions/${sessionId}/heard`, { wordId: unknownIds[0] });
    expect(repeated.status).toBe(200);
    expect(repeated.body).toEqual({ wordId: unknownIds[0], heard: true, learnedOn: '2026-03-01' });
    // New words heard on day 2 get day 2 as learned_on.
    for (const wordId of unknownIds.slice(1)) {
      const res = await api.post(`/api/sessions/${sessionId}/heard`, { wordId });
      expect(res.status).toBe(200);
      expect(res.body.learnedOn).toBe('2026-03-02');
    }
    const day2 = h.db.prepare('SELECT learned_on FROM user_words WHERE user_id = ? AND word_id = ?').get(user.userId, unknownIds[0]) as { learned_on: string };
    expect(day2.learned_on).toBe('2026-03-01');

    // Snapshot now reports heard=true for all words.
    const snap = await api.get(`/api/sessions/${sessionId}`);
    expect(snap.body.words.every((w: { heard: boolean }) => w.heard)).toBe(true);
    expect(snap.body.stats).toEqual({ total: 12, answered: 0, known: 0, forgotten: 0 });

    const testing = await api.post(`/api/sessions/${sessionId}/start-test`, {});
    expect(testing.status).toBe(200);
    expect(testing.body.phase).toBe('testing');
    expect(testing.body.groups).toEqual([]);
    expect(testing.body.words).toHaveLength(12);
    expect(testing.body.stats).toEqual({ total: 12, answered: 0, known: 0, forgotten: 0 });
    const testRevision = testing.body.revision;
    const againTest = await api.post(`/api/sessions/${sessionId}/start-test`, {});
    expect(againTest.status).toBe(200);
    expect(againTest.body.revision).toBe(testRevision);

    // heard is no longer allowed once testing started.
    const lateHeard = await api.post(`/api/sessions/${sessionId}/heard`, { wordId: unknownIds[0] });
    expect(lateHeard.status).toBe(409);
    expect(lateHeard.body.error.code).toBe('INVALID_PHASE');
  });

  it('returns NOT_ALL_HEARD with only the actually missing word ids', async () => {
    const { bank, api, sessionId } = await setupLearn(3);
    const unknownIds = bank.wordIds.slice(0, 3);
    for (const wordId of unknownIds) await api.post(`/api/sessions/${sessionId}/screen`, { wordId, decision: 'unknown' });
    await api.post(`/api/sessions/${sessionId}/start-recognize`, {});
    await api.post(`/api/sessions/${sessionId}/heard`, { wordId: unknownIds[0] });
    const blocked = await api.post(`/api/sessions/${sessionId}/start-test`, {});
    expect(blocked.status).toBe(422);
    expect(blocked.body.error.code).toBe('NOT_ALL_HEARD');
    expect(blocked.body.error.details).toEqual({ missingWordIds: unknownIds.slice(1) });
  });
});
