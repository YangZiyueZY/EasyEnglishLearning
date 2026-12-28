import { afterEach, describe, expect, it } from 'vitest';
import { authed, call, makeHarness, makeWords, newLearnedOn, registerUser, seedAntiCycle, seedBank, seedUserWord, type Harness } from './helpers.ts';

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

interface ReviewWordOut {
  id: number; source: string; weight: number | null; position: number; groupNo: number | null;
  heard: boolean; answer: string | null; answeredAt: string | null; headword: string;
}

async function finishLearnFlow(h: Harness, api: ReturnType<typeof authed>, bankId: number, wordIds: number[], result: 'known' | 'forgot' = 'known') {
  const created = await api.post('/api/sessions', { kind: 'learn', bankId });
  expect(created.status).toBe(200);
  const sid: number = created.body.sessionId;
  for (const wordId of wordIds) {
    const res = await api.post(`/api/sessions/${sid}/screen`, { wordId, decision: 'unknown' });
    expect(res.status).toBe(200);
  }
  await api.post(`/api/sessions/${sid}/start-recognize`, {});
  for (const wordId of wordIds) {
    expect((await api.post(`/api/sessions/${sid}/heard`, { wordId })).status).toBe(200);
  }
  await api.post(`/api/sessions/${sid}/start-test`, {});
  for (const wordId of wordIds) {
    expect((await api.post(`/api/sessions/${sid}/answer`, { wordId, result })).status).toBe(200);
  }
  const completed = await api.post(`/api/sessions/${sid}/complete`, {});
  expect(completed.status).toBe(200);
  return sid;
}

describe('start review sampling', () => {
  it('includes all M words, all P words when the pool is under 120, with weighted ages and exclusions', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', title: '核心词库', words: makeWords(12) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const ids = bank.wordIds;
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[0]!, status: 'learned', learnedOn: TODAY });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[1]!, status: 'learned', learnedOn: TODAY });
    // learned_on today but still learning: not in M (not tested) and not in P (not earlier).
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[2]!, status: 'learning', learnedOn: TODAY });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[3]!, status: 'learning', learnedOn: newLearnedOn(TODAY, 2) });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[4]!, status: 'learned', learnedOn: newLearnedOn(TODAY, 1) });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[5]!, status: 'learned', learnedOn: newLearnedOn(TODAY, 120) });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[6]!, status: 'learned', learnedOn: newLearnedOn(TODAY, 500) });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[7]!, status: 'known' });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[8]!, status: 'to_learn', firstQueuedAt: h.now.toISOString() });
    // ids[9..11] remain unseen.

    const home = await api.get(`/api/banks/${bank.bankId}/home`);
    expect(home.body.reviewPool).toEqual({ mCount: 2, pCount: 4, total: 6 });

    const created = await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId });
    expect(created.status).toBe(200);
    expect(created.body.created).toBe(true);
    const sessionId: number = created.body.sessionId;

    const snap = await api.get(`/api/sessions/${sessionId}`);
    expect(snap.status).toBe(200);
    expect(snap.body).toMatchObject({
      id: sessionId, bankId: bank.bankId, bankTitle: '核心词库', kind: 'review', phase: 'reviewing', status: 'active',
      localDate: TODAY, screening: null, groups: [], report: null,
    });
    const words = snap.body.words as ReviewWordOut[];
    expect(words.map((w) => w.id)).toEqual([ids[0], ids[1], ids[3], ids[4], ids[5], ids[6]]);
    expect(words.map((w) => w.source)).toEqual(['today', 'today', 'weighted', 'weighted', 'weighted', 'weighted']);
    expect(words.map((w) => w.weight)).toEqual([null, null, 2, 1, 120, 120]);
    expect(words.map((w) => w.position)).toEqual([0, 1, 2, 3, 4, 5]);
    for (const word of words) {
      expect(word.heard).toBe(false);
      expect(word.answer).toBeNull();
      expect(word.answeredAt).toBeNull();
      expect(word.groupNo).toBeNull();
    }
    expect(snap.body.stats).toEqual({ total: 6, answered: 0, known: 0, forgotten: 0 });
    expect(words.some((w) => w.id === ids[2])).toBe(false);
    expect(words.some((w) => w.id === ids[7] || w.id === ids[8])).toBe(false);

    // Re-requesting while active resumes the same session without re-sampling.
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[9]!, status: 'learned', learnedOn: TODAY });
    const again = await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ sessionId, created: false });
    const againSnap = await api.get(`/api/sessions/${sessionId}`);
    // Top-up on GET adds the newly learned same-day word (M) only.
    const againWords = againSnap.body.words as ReviewWordOut[];
    expect(againWords.map((w) => w.id)).toContain(ids[9]);
    expect(againWords).toHaveLength(7);
    expect(againWords.find((w) => w.id === ids[9])!.source).toBe('today');
  });

  it('samples 120 with 5 mandatory and 300 candidates: all M plus 115 weighted words', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'big', words: makeWords(305) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const ids = bank.wordIds;
    const learnedOnById = new Map<number, string>();
    for (let i = 0; i < 5; i += 1) {
      seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[i]!, status: 'learned', learnedOn: TODAY });
      learnedOnById.set(ids[i]!, TODAY);
    }
    for (let i = 5; i < 305; i += 1) {
      const daysAgo = ((i - 5) % 130) + 1;
      const learnedOn = newLearnedOn(TODAY, daysAgo);
      seedUserWord(h, {
        userId: user.userId, bankId: bank.bankId, wordId: ids[i]!,
        status: i % 2 === 0 ? 'learning' : 'learned', learnedOn,
      });
      learnedOnById.set(ids[i]!, learnedOn);
    }
    const home = await api.get(`/api/banks/${bank.bankId}/home`);
    expect(home.body.reviewPool).toEqual({ mCount: 5, pCount: 300, total: 305 });

    const created = await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId });
    expect(created.status).toBe(200);
    expect(created.body.created).toBe(true);
    const snap = await api.get(`/api/sessions/${created.body.sessionId}`);
    const words = snap.body.words as ReviewWordOut[];
    expect(words).toHaveLength(120);
    expect(new Set(words.map((w) => w.id)).size).toBe(120);
    const todayWords = words.filter((w) => w.source === 'today');
    const weighted = words.filter((w) => w.source === 'weighted');
    expect(todayWords.map((w) => w.id)).toEqual(ids.slice(0, 5));
    expect(todayWords.every((w) => w.weight === null)).toBe(true);
    expect(weighted).toHaveLength(115);
    for (const word of weighted) {
      const learnedOn = learnedOnById.get(word.id)!;
      expect(learnedOn < TODAY).toBe(true);
      const age = Math.round((Date.parse(TODAY + 'T00:00:00Z') - Date.parse(learnedOn + 'T00:00:00Z')) / 86_400_000);
      expect(word.weight).toBe(Math.min(Math.max(1, age), 120));
      expect(Number.isInteger(word.weight)).toBe(true);
    }
    expect(weighted.some((w) => w.weight === 120)).toBe(true);
    expect(words.map((w) => w.position)).toEqual(Array.from({ length: 120 }, (_, i) => i));
    // Only 115 of the 300 candidates were drawn.
    const candidateIds = new Set(ids.slice(5));
    expect(weighted.every((w) => candidateIds.has(w.id))).toBe(true);
  });

  it('never drops mandatory words: M=130 takes all 130 and samples no P words', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'big', words: makeWords(180) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    for (let i = 0; i < 130; i += 1) {
      seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[i]!, status: 'learned', learnedOn: TODAY });
    }
    for (let i = 130; i < 180; i += 1) {
      seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[i]!, status: 'learned', learnedOn: newLearnedOn(TODAY, 3) });
    }
    const created = await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId });
    expect(created.status).toBe(200);
    const snap = await api.get(`/api/sessions/${created.body.sessionId}`);
    const words = snap.body.words as ReviewWordOut[];
    expect(words).toHaveLength(130);
    expect(words.every((w) => w.source === 'today' && w.weight === null)).toBe(true);
    expect(words.map((w) => w.id)).toEqual(bank.wordIds.slice(0, 130));
  });

  it('samples 120 when M=0 and P=130, and takes all 50 when M=0 and P=50', async () => {
    const h = await setup();
    const bank130 = seedBank(h, { slug: 'p130', words: makeWords(130) });
    const bank50 = seedBank(h, { slug: 'p50', words: makeWords(50, 'q') });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    for (let i = 0; i < 130; i += 1) {
      seedUserWord(h, { userId: user.userId, bankId: bank130.bankId, wordId: bank130.wordIds[i]!, status: i % 3 === 0 ? 'learning' : 'learned', learnedOn: newLearnedOn(TODAY, (i % 20) + 1) });
    }
    for (let i = 0; i < 50; i += 1) {
      seedUserWord(h, { userId: user.userId, bankId: bank50.bankId, wordId: bank50.wordIds[i]!, status: 'learned', learnedOn: newLearnedOn(TODAY, (i % 7) + 1) });
    }
    const big = await api.post('/api/sessions', { kind: 'review', bankId: bank130.bankId });
    expect(big.status).toBe(200);
    const bigSnap = await api.get(`/api/sessions/${big.body.sessionId}`);
    expect(bigSnap.body.words).toHaveLength(120);
    expect((bigSnap.body.words as ReviewWordOut[]).every((w) => w.source === 'weighted' && w.weight !== null)).toBe(true);
    expect(new Set((bigSnap.body.words as ReviewWordOut[]).map((w) => w.id)).size).toBe(120);

    const small = await api.post('/api/sessions', { kind: 'review', bankId: bank50.bankId });
    expect(small.status).toBe(200);
    const smallSnap = await api.get(`/api/sessions/${small.body.sessionId}`);
    expect(smallSnap.body.words).toHaveLength(50);
  });

  it('rejects review creation when the pool is empty', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(6) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    // known, to_learn, still-learning-today, and unseen words do not form a pool.
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, status: 'known' });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[1]!, status: 'to_learn' });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[2]!, status: 'learning', learnedOn: TODAY });
    const empty = await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId });
    expect(empty.status).toBe(409);
    expect(empty.body.error.code).toBe('EMPTY_REVIEW_POOL');
    // Earlier learning-status words count as P.
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[3]!, status: 'learning', learnedOn: newLearnedOn(TODAY, 1) });
    const ok = await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId });
    expect(ok.status).toBe(200);
    const snap = await api.get(`/api/sessions/${ok.body.sessionId}`);
    expect(snap.body.words.map((w: ReviewWordOut) => w.id)).toEqual([bank.wordIds[3]]);
    expect(snap.body.words[0]).toMatchObject({ source: 'weighted', weight: 1 });
  });
});

describe('review guards', () => {
  it('blocks new review sessions while a learn session is active in the same bank, but not elsewhere', async () => {
    const h = await setup();
    const bankA = seedBank(h, { slug: 'a', title: 'A', sortOrder: 1, words: makeWords(5, 'a') });
    const bankB = seedBank(h, { slug: 'b', title: 'B', sortOrder: 2, words: makeWords(5, 'b') });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    // Bank A: one earlier learned word (P) with a due occurrence today, plus unseen words for a learn session.
    seedUserWord(h, { userId: user.userId, bankId: bankA.bankId, wordId: bankA.wordIds[0]!, status: 'learned', learnedOn: newLearnedOn(TODAY, 2) });
    seedAntiCycle(h, { userId: user.userId, bankId: bankA.bankId, wordId: bankA.wordIds[0]!, learnedOn: newLearnedOn(TODAY, 2) });
    // Bank B: one earlier learned word (P).
    seedUserWord(h, { userId: user.userId, bankId: bankB.bankId, wordId: bankB.wordIds[0]!, status: 'learned', learnedOn: newLearnedOn(TODAY, 2) });

    const learnA = await api.post('/api/sessions', { kind: 'learn', bankId: bankA.bankId });
    expect(learnA.status).toBe(200);
    expect(learnA.body.created).toBe(true);

    const blocked = await api.post('/api/sessions', { kind: 'review', bankId: bankA.bankId });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('LEARN_FLOW_INCOMPLETE');

    // Another bank is unaffected by bank A's active learn session.
    const reviewB = await api.post('/api/sessions', { kind: 'review', bankId: bankB.bankId });
    expect(reviewB.status).toBe(200);
    expect(reviewB.body.created).toBe(true);
    const reviewBId: number = reviewB.body.sessionId;

    // Starting a learn session in bank B does not hit the review guard; creating a new review in bank B then fails.
    const learnB = await api.post('/api/sessions', { kind: 'learn', bankId: bankB.bankId });
    expect(learnB.status).toBe(200);
    expect(learnB.body.created).toBe(true);
    const blockedWithActiveReview = await api.post('/api/sessions', { kind: 'review', bankId: bankB.bankId });
    expect(blockedWithActiveReview.status).toBe(409);
    expect(blockedWithActiveReview.body.error.code).toBe('LEARN_FLOW_INCOMPLETE');
    // The already-created review can still be read while a learn session is active.
    const readB = await api.get(`/api/sessions/${reviewBId}`);
    expect(readB.status).toBe(200);

    // Starting anti is not limited by an active learn session.
    const antiA = await api.post('/api/sessions', { kind: 'anti', bankId: bankA.bankId });
    expect(antiA.status).toBe(200);
    expect(antiA.body.created).toBe(true);

    // Finish the learn flow in bank A: review creation opens again.
    const learnAId: number = learnA.body.sessionId;
    const unseenIds = bankA.wordIds.slice(1);
    for (const wordId of unseenIds) {
      expect((await api.post(`/api/sessions/${learnAId}/screen`, { wordId, decision: 'unknown' })).status).toBe(200);
    }
    await api.post(`/api/sessions/${learnAId}/start-recognize`, {});
    for (const wordId of unseenIds) expect((await api.post(`/api/sessions/${learnAId}/heard`, { wordId })).status).toBe(200);
    await api.post(`/api/sessions/${learnAId}/start-test`, {});
    for (const wordId of unseenIds) expect((await api.post(`/api/sessions/${learnAId}/answer`, { wordId, result: 'known' })).status).toBe(200);
    const doneA = await api.post(`/api/sessions/${learnAId}/complete`, {});
    expect(doneA.status).toBe(200);

    const reviewA = await api.post('/api/sessions', { kind: 'review', bankId: bankA.bankId });
    expect(reviewA.status).toBe(200);
    expect(reviewA.body.created).toBe(true);
    const snapA = await api.get(`/api/sessions/${reviewA.body.sessionId}`);
    const wordsA = snapA.body.words as ReviewWordOut[];
    // M: the 4 words learned today; P: the earlier learned word.
    expect(wordsA.filter((w) => w.source === 'today')).toHaveLength(4);
    expect(wordsA.filter((w) => w.source === 'weighted').map((w) => w.id)).toEqual([bankA.wordIds[0]]);
  });
});

describe('same-day top-up and completion', () => {
  it('tops up newly learned same-day words on GET only for today-created sessions, without touching existing items', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(6) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const ids = bank.wordIds;
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[0]!, status: 'learned', learnedOn: TODAY });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[1]!, status: 'learned', learnedOn: newLearnedOn(TODAY, 1) });
    const created = await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId });
    const sessionId: number = created.body.sessionId;
    const first = await api.get(`/api/sessions/${sessionId}`);
    expect((first.body.words as ReviewWordOut[]).map((w) => w.id)).toEqual([ids[0], ids[1]]);

    // Answer word 0 before top-up; the answer and its timestamp must be preserved.
    const ans = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[0], result: 'known' });
    expect(ans.status).toBe(200);
    expect(ans.body.accepted).toBe(true);
    const afterAnswer = await api.get(`/api/sessions/${sessionId}`);
    const revAfterAnswer: number = afterAnswer.body.revision;

    // Simulate another same-day learn round: ids[2] learned today; ids[3] (earlier P) must NOT be topped up.
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[2]!, status: 'learned', learnedOn: TODAY });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[3]!, status: 'learned', learnedOn: newLearnedOn(TODAY, 2) });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[4]!, status: 'learning', learnedOn: TODAY });

    const topped = await api.get(`/api/sessions/${sessionId}`);
    expect(topped.status).toBe(200);
    const words = topped.body.words as ReviewWordOut[];
    expect(words.map((w) => w.id)).toEqual([ids[0], ids[1], ids[2]]);
    expect(topped.body.revision).toBe(revAfterAnswer + 1);
    const added = words.find((w) => w.id === ids[2])!;
    expect(added).toMatchObject({ source: 'today', weight: null, position: 2, answer: null, answeredAt: null });
    const preserved = words.find((w) => w.id === ids[0])!;
    expect(preserved.answer).toBe('known');
    expect(preserved.answeredAt).toBe('2026-03-01T04:00:00.000Z');
    expect(words.some((w) => w.id === ids[3] || w.id === ids[4])).toBe(false);
    expect(topped.body.stats).toEqual({ total: 3, answered: 1, known: 1, forgotten: 0 });

    // Idempotent: a second GET does not add anything or bump revision.
    const again = await api.get(`/api/sessions/${sessionId}`);
    expect(again.body.revision).toBe(topped.body.revision);
    expect(again.body.words).toHaveLength(3);

    // Next day the old session keeps its creation-day snapshot: no top-up.
    h.advanceDays(1);
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[5]!, status: 'learned', learnedOn: '2026-03-02' });
    const nextDay = await api.get(`/api/sessions/${sessionId}`);
    expect(nextDay.status).toBe(200);
    expect(nextDay.body.localDate).toBe(TODAY);
    expect((nextDay.body.words as ReviewWordOut[]).map((w) => w.id)).toEqual([ids[0], ids[1], ids[2]]);
    expect(nextDay.body.revision).toBe(topped.body.revision);
  });

  it('completes with all answers, tops up before validation, freezes the report and locks answers after completion', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(4) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const ids = bank.wordIds;
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[0]!, status: 'learned', learnedOn: TODAY });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[1]!, status: 'learned', learnedOn: newLearnedOn(TODAY, 1) });
    const created = await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId });
    const sessionId: number = created.body.sessionId;

    // Empty completion -> 422, nothing written.
    const noneAnswered = await api.post(`/api/sessions/${sessionId}/complete`, {});
    expect(noneAnswered.status).toBe(422);
    expect(noneAnswered.body.error.code).toBe('NOT_ALL_ANSWERED');
    expect(noneAnswered.body.error.details.missingWordIds).toEqual([ids[0], ids[1]]);
    expect((await api.get(`/api/sessions/${sessionId}`)).body.status).toBe('active');

    const a0 = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[0], result: 'known' });
    expect(a0.body).toEqual({
      accepted: true, item: { wordId: ids[0], result: 'known', answeredAt: '2026-03-01T04:00:00.000Z' },
      stats: { total: 2, answered: 1, known: 1, forgotten: 0 },
    });
    // Answers can be changed while the review session is active.
    const a0Changed = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[0], result: 'forgot' });
    expect(a0Changed.status).toBe(200);
    expect(a0Changed.body).toEqual({
      accepted: true, item: { wordId: ids[0], result: 'forgot', answeredAt: '2026-03-01T04:00:00.000Z' },
      stats: { total: 2, answered: 1, known: 0, forgotten: 1 },
    });
    const a0Back = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[0], result: 'known' });
    expect(a0Back.body.accepted).toBe(true);
    expect(a0Back.body.item.result).toBe('known');
    expect(a0Back.body.stats).toEqual({ total: 2, answered: 1, known: 1, forgotten: 0 });
    // Word outside the session.
    const notInSession = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[3], result: 'known' });
    expect(notInSession.status).toBe(404);
    expect(notInSession.body.error.code).toBe('WORD_NOT_IN_SESSION');

    const a1 = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[1], result: 'forgot' });
    expect(a1.body.accepted).toBe(true);
    expect(a1.body.stats).toEqual({ total: 2, answered: 2, known: 1, forgotten: 1 });

    // A new same-day learned word arrives before completion -> complete must top up, then refuse as incomplete.
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[2]!, status: 'learned', learnedOn: TODAY });
    const failed = await api.post(`/api/sessions/${sessionId}/complete`, {});
    expect(failed.status).toBe(422);
    expect(failed.body.error.code).toBe('NOT_ALL_ANSWERED');
    expect(failed.body.error.details.missingWordIds).toEqual([ids[2]]);
    // No completion side effects: session active, user words unchanged, no cycles created.
    const afterFail = await api.get(`/api/sessions/${sessionId}`);
    expect(afterFail.body.status).toBe('active');
    expect((afterFail.body.words as ReviewWordOut[]).map((w) => w.id)).toEqual([ids[0], ids[1], ids[2]]);
    const cycles = h.db.prepare('SELECT COUNT(*) AS c FROM anti_cycles WHERE user_id = ?').get(user.userId) as { c: number };
    expect(cycles.c).toBe(0);
    const statuses = h.db.prepare('SELECT status FROM user_words WHERE user_id = ? ORDER BY word_id').all(user.userId) as Array<{ status: string }>;
    expect(statuses.map((s) => s.status)).toEqual(['learned', 'learned', 'learned']);

    // Answer the topped-up word; completion succeeds.
    const a2 = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[2], result: 'known' });
    expect(a2.body.accepted).toBe(true);
    const completed = await api.post(`/api/sessions/${sessionId}/complete`, {});
    expect(completed.status).toBe(200);
    const report = completed.body.report;
    expect(report).toEqual({
      kind: 'review', total: 3, known: 2, forgotten: 1, accuracy: null,
      forgottenWords: [{ id: ids[1], headword: 'w002', meaningZh: 'w2 的释义' }],
      sessionTotal: null, sessionKnown: null, remainingDue: null, finalReview: null, completedAt: '2026-03-01T04:00:00.000Z',
    });
    expect(completed.body.snapshot).toMatchObject({ id: sessionId, status: 'completed', phase: 'completed', report });
    const snap = await api.get(`/api/sessions/${sessionId}`);
    expect(snap.body.status).toBe('completed');
    expect(snap.body.phase).toBe('completed');
    expect(snap.body.report).toEqual(report);
    expect(snap.body.groups).toEqual([]);
    expect(snap.body.stats).toEqual({ total: 3, answered: 3, known: 2, forgotten: 1 });
    // Still no anti cycles and no user_word status changes from review.
    const cyclesAfter = h.db.prepare('SELECT COUNT(*) AS c FROM anti_cycles WHERE user_id = ?').get(user.userId) as { c: number };
    expect(cyclesAfter.c).toBe(0);
    // Answering after completion is rejected; repeated completion returns the frozen report.
    const lateAnswer = await api.post(`/api/sessions/${sessionId}/answer`, { wordId: ids[2], result: 'forgot' });
    expect(lateAnswer.status).toBe(409);
    expect(lateAnswer.body.error.code).toBe('INVALID_PHASE');
    h.advanceDays(2);
    const replay = await api.post(`/api/sessions/${sessionId}/complete`, {});
    expect(replay.status).toBe(200);
    expect(replay.body.report).toEqual(report);
    expect(replay.body.snapshot.status).toBe('completed');
    const frozen = await api.get(`/api/sessions/${sessionId}`);
    expect(frozen.body.report).toEqual(report);
  });

  it('always produces a review report, even with zero forgotten words, and allows a fresh session the same day', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(3) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const ids = bank.wordIds;
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[0]!, status: 'learned', learnedOn: TODAY });
    seedUserWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[1]!, status: 'learned', learnedOn: newLearnedOn(TODAY, 3) });
    const first = await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId });
    const sid1: number = first.body.sessionId;
    const snap1 = await api.get(`/api/sessions/${sid1}`);
    for (const word of snap1.body.words as ReviewWordOut[]) {
      const res = await api.post(`/api/sessions/${sid1}/answer`, { wordId: word.id, result: 'known' });
      expect(res.body.accepted).toBe(true);
    }
    const done1 = await api.post(`/api/sessions/${sid1}/complete`, {});
    expect(done1.status).toBe(200);
    expect(done1.body.report).toEqual({
      kind: 'review', total: 2, known: 2, forgotten: 0, accuracy: null, forgottenWords: [],
      sessionTotal: null, sessionKnown: null, remainingDue: null, finalReview: null, completedAt: '2026-03-01T04:00:00.000Z',
    });

    // Same day again: a brand-new session that again includes all M words.
    const second = await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId });
    expect(second.status).toBe(200);
    expect(second.body.created).toBe(true);
    expect(second.body.sessionId).not.toBe(sid1);
    const snap2 = await api.get(`/api/sessions/${second.body.sessionId}`);
    const words2 = snap2.body.words as ReviewWordOut[];
    expect(words2.filter((w) => w.source === 'today').map((w) => w.id)).toEqual([ids[0]]);
    expect(words2.map((w) => w.id).sort()).toEqual([ids[0], ids[1]].sort());
  });

  it('rejects review answers for other users and allows only owners to read', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(2) });
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bob');
    const aliceApi = authed(h, alice.cookie);
    const bobApi = authed(h, bob.cookie);
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, status: 'learned', learnedOn: TODAY });
    const created = await aliceApi.post('/api/sessions', { kind: 'review', bankId: bank.bankId });
    const sid: number = created.body.sessionId;
    expect((await bobApi.get(`/api/sessions/${sid}`)).status).toBe(404);
    expect((await bobApi.post(`/api/sessions/${sid}/answer`, { wordId: bank.wordIds[0], result: 'known' })).status).toBe(404);
    expect((await bobApi.post(`/api/sessions/${sid}/complete`, {})).status).toBe(404);
    expect((await call(h, 'GET', `/api/sessions/${sid}`)).status).toBe(401);
  });
});
