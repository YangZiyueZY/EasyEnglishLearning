import { afterEach, describe, expect, it } from 'vitest';
import { authed, call, makeHarness, makeWords, newLearnedOn, registerUser, seedBank, seedLearnedWord, seedUserWord, type Harness } from './helpers.ts';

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

function mark(h: Harness, cookie: string | undefined, wordId: number | string, marked: boolean | unknown) {
  return call(h, 'PUT', `/api/words/${wordId}/mark`, {
    ...(cookie ? { cookie } : {}),
    body: { marked },
  });
}

function markedList(h: Harness, cookie: string | undefined, bankId: number | string) {
  return call(h, 'GET', `/api/words/marked?bankId=${bankId}`, cookie ? { cookie } : {});
}

describe('word marks (重点标记)', () => {
  it('validates input/auth, only allows learning/learned words and respects custom-bank ownership', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(6) });
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bob');
    const ids = bank.wordIds;

    // Auth and input validation.
    expect((await mark(h, undefined, ids[0]!, true)).status).toBe(401);
    const missing = await call(h, 'PUT', `/api/words/${ids[0]}/mark`, { cookie: alice.cookie, body: {} });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('VALIDATION_ERROR');
    const wrongType = await call(h, 'PUT', `/api/words/${ids[0]}/mark`, { cookie: alice.cookie, body: { marked: 'yes' } });
    expect(wrongType.status).toBe(400);
    const extra = await call(h, 'PUT', `/api/words/${ids[0]}/mark`, { cookie: alice.cookie, body: { marked: true, extra: 1 } });
    expect(extra.status).toBe(400);
    const missingWord = await mark(h, alice.cookie, 999999, true);
    expect(missingWord.status).toBe(404);
    expect(missingWord.body.error.code).toBe('WORD_NOT_FOUND');
    const badId = await mark(h, alice.cookie, 'abc', true);
    expect(badId.status).toBe(404);
    expect(badId.body.error.code).toBe('WORD_NOT_FOUND');

    // Unseen / to_learn / known words cannot be marked.
    const unseen = await mark(h, alice.cookie, ids[0]!, true);
    expect(unseen.status).toBe(409);
    expect(unseen.body.error.code).toBe('MARK_NOT_ALLOWED');
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[1]!, status: 'to_learn' });
    expect((await mark(h, alice.cookie, ids[1]!, true)).body.error.code).toBe('MARK_NOT_ALLOWED');
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[2]!, status: 'known' });
    expect((await mark(h, alice.cookie, ids[2]!, true)).body.error.code).toBe('MARK_NOT_ALLOWED');
    expect(h.db.prepare('SELECT COUNT(*) AS c FROM user_word_marks').get()).toEqual({ c: 0 });

    // learning and learned words can be marked and unmarked; same-state calls are idempotent.
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[3]!, status: 'learning', learnedOn: TODAY });
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[4]!, status: 'learned', learnedOn: TODAY });
    const markedLearning = await mark(h, alice.cookie, ids[3]!, true);
    expect(markedLearning.status).toBe(200);
    expect(markedLearning.body).toEqual({ wordId: ids[3], marked: true });
    const row = h.db.prepare('SELECT user_id, word_id, bank_id, created_at FROM user_word_marks WHERE user_id = ? AND word_id = ?').get(alice.userId, ids[3]!) as { user_id: number; word_id: number; bank_id: number; created_at: string };
    expect(row).toEqual({ user_id: alice.userId, word_id: ids[3], bank_id: bank.bankId, created_at: '2026-03-01T04:00:00.000Z' });
    expect(await mark(h, alice.cookie, ids[3]!, true)).toEqual(expect.objectContaining({ status: 200, body: { wordId: ids[3], marked: true } }));
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM user_word_marks WHERE user_id = ?').get(alice.userId) as { c: number }).c).toBe(1);
    const unmarked = await mark(h, alice.cookie, ids[3]!, false);
    expect(unmarked.status).toBe(200);
    expect(unmarked.body).toEqual({ wordId: ids[3], marked: false });
    expect((await mark(h, alice.cookie, ids[3]!, false)).body).toEqual({ wordId: ids[3], marked: false });
    expect(h.db.prepare('SELECT * FROM user_word_marks WHERE user_id = ? AND word_id = ?').get(alice.userId, ids[3]!)).toBeUndefined();
    expect((await mark(h, alice.cookie, ids[4]!, true)).body).toEqual({ wordId: ids[4], marked: true });

    // Another user's learning state is required for that user to mark the same word.
    seedUserWord(h, { userId: bob.userId, bankId: bank.bankId, wordId: ids[5]!, status: 'learning', learnedOn: TODAY });
    expect((await mark(h, alice.cookie, ids[5]!, true)).status).toBe(409);
    expect((await mark(h, bob.cookie, ids[5]!, true)).body).toEqual({ wordId: ids[5], marked: true });

    // Custom banks stay private: a non-owner gets 404 even if the word exists.
    const bobBank = seedBank(h, { slug: 'bob-bank', kind: 'custom', ownerUserId: bob.userId, words: makeWords(1, 'b') });
    seedUserWord(h, { userId: bob.userId, bankId: bobBank.bankId, wordId: bobBank.wordIds[0]!, status: 'learning', learnedOn: TODAY });
    const foreign = await mark(h, alice.cookie, bobBank.wordIds[0]!, true);
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.code).toBe('BANK_NOT_FOUND');
    expect((await mark(h, bob.cookie, bobBank.wordIds[0]!, true)).status).toBe(200);
  });

  it('exposes marked in session snapshots, persists across refresh, is per-user and has no study side effects', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(2) });
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bob');
    const api = authed(h, alice.cookie);
    const ids = bank.wordIds;

    // A real learn flow: marking is rejected until the word has been heard (learning).
    const created = await api.post('/api/sessions', { kind: 'learn', bankId: bank.bankId });
    const sid: number = created.body.sessionId;
    for (const wordId of ids) {
      expect((await api.post(`/api/sessions/${sid}/screen`, { wordId, decision: 'unknown' })).status).toBe(200);
    }
    await api.post(`/api/sessions/${sid}/start-recognize`, {});
    const beforeHeard = await mark(h, alice.cookie, ids[0]!, true);
    expect(beforeHeard.status).toBe(409);
    expect(beforeHeard.body.error.code).toBe('MARK_NOT_ALLOWED');
    await api.post(`/api/sessions/${sid}/heard`, { wordId: ids[0] });
    expect((await mark(h, alice.cookie, ids[0]!, true)).status).toBe(200);

    const snap = await api.get(`/api/sessions/${sid}`);
    expect(snap.body.words.map((w: { id: number; marked: boolean }) => [w.id, w.marked])).toEqual([[ids[0], true], [ids[1], false]]);

    // Mark/unmark never touches user_words, anti schedules or the session revision.
    const userWordsBefore = h.db.prepare('SELECT * FROM user_words WHERE user_id = ? ORDER BY word_id').all(alice.userId);
    const occurrencesBefore = h.db.prepare('SELECT COUNT(*) AS c FROM anti_occurrences').get();
    const revisionBefore = snap.body.revision;
    expect((await mark(h, alice.cookie, ids[0]!, false)).status).toBe(200);
    expect((await api.get(`/api/sessions/${sid}`)).body.words[0].marked).toBe(false);
    expect((await mark(h, alice.cookie, ids[0]!, true)).status).toBe(200);
    const refreshed = await api.get(`/api/sessions/${sid}`);
    expect(refreshed.body.words[0].marked).toBe(true);
    expect(refreshed.body.revision).toBe(revisionBefore);
    expect(h.db.prepare('SELECT * FROM user_words WHERE user_id = ? ORDER BY word_id').all(alice.userId)).toEqual(userWordsBefore);
    expect(h.db.prepare('SELECT COUNT(*) AS c FROM anti_occurrences').get()).toEqual(occurrencesBefore);

    // Marks are per user: Bob's snapshot reports false even for the same word.
    seedUserWord(h, { userId: bob.userId, bankId: bank.bankId, wordId: ids[0]!, status: 'learned', learnedOn: TODAY });
    const bobApi = authed(h, bob.cookie);
    const bobCreated = await bobApi.post('/api/sessions', { kind: 'review', bankId: bank.bankId });
    expect(bobCreated.status).toBe(200);
    const bobSid: number = bobCreated.body.sessionId;
    const bobSnap = await bobApi.get(`/api/sessions/${bobSid}`);
    expect(bobSnap.body.words.map((w: { id: number; marked: boolean }) => [w.id, w.marked])).toEqual([[ids[0], false]]);
    expect((await mark(h, bob.cookie, ids[0]!, true)).status).toBe(200);
    expect((await bobApi.get(`/api/sessions/${bobSid}`)).body.words[0].marked).toBe(true);
    expect((await api.get(`/api/sessions/${sid}`)).body.words[0].marked).toBe(true);
    // Alice can unmark without affecting Bob.
    expect((await mark(h, alice.cookie, ids[0]!, false)).status).toBe(200);
    expect((await api.get(`/api/sessions/${sid}`)).body.words[0].marked).toBe(false);
    expect((await bobApi.get(`/api/sessions/${bobSid}`)).body.words[0].marked).toBe(true);
  });

  it('returns marked on review and anti session words', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(3) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const ids = bank.wordIds;
    seedLearnedWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[0]!, learnedOn: TODAY });
    seedLearnedWord(h, { userId: user.userId, bankId: bank.bankId, wordId: ids[1]!, learnedOn: TODAY });
    expect((await mark(h, user.cookie, ids[0]!, true)).status).toBe(200);

    const review = await api.post('/api/sessions', { kind: 'review', bankId: bank.bankId });
    expect(review.status).toBe(200);
    const reviewSnap = await api.get(`/api/sessions/${review.body.sessionId}`);
    expect(reviewSnap.body.words.map((w: { id: number; marked: boolean }) => [w.id, w.marked])).toEqual([[ids[0], true], [ids[1], false]]);

    // Anti session for a due word on the next day also carries the mark.
    h.advanceDays(1);
    const anti = await api.post('/api/sessions', { kind: 'anti', bankId: bank.bankId });
    expect(anti.status).toBe(200);
    const antiSnap = await api.get(`/api/sessions/${anti.body.sessionId}`);
    const antiWords = antiSnap.body.words as Array<{ id: number; marked: boolean }>;
    expect(antiWords.length).toBeGreaterThan(0);
    expect(antiWords.find((w) => w.id === ids[0])?.marked).toBe(true);
    expect(antiWords.filter((w) => w.id !== ids[0]).every((w) => w.marked === false)).toBe(true);
  });

  it('GET /api/words/marked lists learning/learned marked words in rank order with marked:true and drops cancelled ones', async () => {
    const h = await setup();
    const bank = seedBank(h, {
      slug: 'core',
      words: [
        { headword: 'zulu', rank: 3, meaningZh: '祖鲁语', pos: 'n.' },
        { headword: 'alpha', rank: 1, meaningZh: '阿尔法', pos: 'n.' },
        { headword: 'mike', rank: 2, meaningZh: '迈克', pos: 'v.' },
      ],
    });
    const alice = await registerUser(h, 'alice');
    const ids = bank.wordIds;
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[0]!, status: 'learned', learnedOn: TODAY });
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[1]!, status: 'learning', learnedOn: TODAY });
    expect((await mark(h, alice.cookie, ids[0]!, true)).status).toBe(200);
    expect((await mark(h, alice.cookie, ids[1]!, true)).status).toBe(200);

    const listed = await markedList(h, alice.cookie, bank.bankId);
    expect(listed.status).toBe(200);
    expect(listed.body.bankId).toBe(bank.bankId);
    expect(listed.body.count).toBe(2);
    // rank 1 (alpha) comes before rank 3 (zulu), regardless of insertion or mark order.
    expect(listed.body.words.map((w: { id: number }) => w.id)).toEqual([ids[1], ids[0]]);
    expect(listed.body.words[0]).toEqual({
      id: ids[1], headword: 'alpha', phoneticUs: null, phoneticUk: null, meaningZh: '阿尔法', pos: 'n.', marked: true,
    });
    expect(listed.body.words.every((w: { marked: boolean }) => w.marked === true)).toBe(true);

    // Cancelling a mark removes it from the list immediately.
    expect((await mark(h, alice.cookie, ids[1]!, false)).status).toBe(200);
    const afterCancel = await markedList(h, alice.cookie, bank.bankId);
    expect(afterCancel.body.count).toBe(1);
    expect(afterCancel.body.words.map((w: { id: number }) => w.id)).toEqual([ids[0]]);
    expect(afterCancel.body.words[0].marked).toBe(true);

    // Cancelling the last mark yields an empty list, not an error.
    expect((await mark(h, alice.cookie, ids[0]!, false)).status).toBe(200);
    expect((await markedList(h, alice.cookie, bank.bankId)).body).toEqual({ bankId: bank.bankId, count: 0, words: [] });
  });

  it('GET /api/words/marked excludes known/to_learn/unseen words even when stale mark rows exist', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'core', words: makeWords(4) });
    const alice = await registerUser(h, 'alice');
    const ids = bank.wordIds;
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[0]!, status: 'known' });
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[1]!, status: 'learning', learnedOn: TODAY });
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: ids[3]!, status: 'to_learn' });
    // ids[2] is unseen (no user_words row). Write mark rows directly to simulate legacy/out-of-band data.
    const insert = h.db.prepare('INSERT INTO user_word_marks (user_id, word_id, bank_id, created_at) VALUES (?, ?, ?, ?)');
    for (const wordId of ids) insert.run(alice.userId, wordId, bank.bankId, '2026-03-01T00:00:00.000Z');

    const listed = await markedList(h, alice.cookie, bank.bankId);
    expect(listed.status).toBe(200);
    expect(listed.body.count).toBe(1);
    expect(listed.body.words.map((w: { id: number }) => w.id)).toEqual([ids[1]]);
    expect(listed.body.words[0].marked).toBe(true);
  });

  it('GET /api/words/marked is per-user and per-bank and validates auth/bank access', async () => {
    const h = await setup();
    const bankA = seedBank(h, { slug: 'a', words: makeWords(2, 'a') });
    const bankB = seedBank(h, { slug: 'b', words: makeWords(2, 'b') });
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bob');
    seedUserWord(h, { userId: alice.userId, bankId: bankA.bankId, wordId: bankA.wordIds[0]!, status: 'learned', learnedOn: TODAY });
    seedUserWord(h, { userId: bob.userId, bankId: bankA.bankId, wordId: bankA.wordIds[0]!, status: 'learned', learnedOn: TODAY });
    seedUserWord(h, { userId: alice.userId, bankId: bankB.bankId, wordId: bankB.wordIds[0]!, status: 'learning', learnedOn: TODAY });

    // Auth and bankId validation.
    expect((await call(h, 'GET', `/api/words/marked?bankId=${bankA.bankId}`)).status).toBe(401);
    const missing = await call(h, 'GET', '/api/words/marked', { cookie: alice.cookie });
    expect(missing.status).toBe(400);
    expect(missing.body.error.code).toBe('VALIDATION_ERROR');
    expect((await markedList(h, alice.cookie, 'abc')).status).toBe(400);
    expect((await markedList(h, alice.cookie, 0)).status).toBe(400);
    const unknownBank = await markedList(h, alice.cookie, 999999);
    expect(unknownBank.status).toBe(404);
    expect(unknownBank.body.error.code).toBe('BANK_NOT_FOUND');

    // Alice's mark is visible only to Alice, and only for the bank it belongs to.
    expect((await mark(h, alice.cookie, bankA.wordIds[0]!, true)).status).toBe(200);
    expect((await mark(h, alice.cookie, bankB.wordIds[0]!, true)).status).toBe(200);
    expect((await markedList(h, alice.cookie, bankA.bankId)).body.words.map((w: { id: number }) => w.id)).toEqual([bankA.wordIds[0]]);
    expect((await markedList(h, alice.cookie, bankB.bankId)).body.words.map((w: { id: number }) => w.id)).toEqual([bankB.wordIds[0]]);
    expect((await markedList(h, bob.cookie, bankA.bankId)).body).toEqual({ bankId: bankA.bankId, count: 0, words: [] });
    expect((await markedList(h, bob.cookie, bankB.bankId)).body).toEqual({ bankId: bankB.bankId, count: 0, words: [] });
    // Bob marking the same official-bank word does not leak into Alice's list and vice versa.
    expect((await mark(h, bob.cookie, bankA.wordIds[0]!, true)).status).toBe(200);
    expect((await markedList(h, bob.cookie, bankA.bankId)).body.count).toBe(1);
    expect((await markedList(h, alice.cookie, bankA.bankId)).body.count).toBe(1);

    // Custom banks stay private: a non-owner gets 404 BANK_NOT_FOUND.
    const bobBank = seedBank(h, { slug: 'bob-bank', kind: 'custom', ownerUserId: bob.userId, words: makeWords(1, 'c') });
    seedUserWord(h, { userId: bob.userId, bankId: bobBank.bankId, wordId: bobBank.wordIds[0]!, status: 'learning', learnedOn: TODAY });
    expect((await mark(h, bob.cookie, bobBank.wordIds[0]!, true)).status).toBe(200);
    const foreign = await markedList(h, alice.cookie, bobBank.bankId);
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.code).toBe('BANK_NOT_FOUND');
    expect((await markedList(h, bob.cookie, bobBank.bankId)).body.count).toBe(1);
  });
});
