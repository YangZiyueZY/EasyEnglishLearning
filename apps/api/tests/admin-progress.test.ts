import { afterEach, describe, expect, it } from 'vitest';
import { authed, call, makeHarness, makeWords, registerUser, seedBank, seedLearnedWord, seedUserWord, type Harness } from './helpers.ts';

let harness: Harness | null = null;
async function setup(): Promise<Harness> { harness = await makeHarness(); return harness; }
afterEach(async () => { if (harness) { await harness.close(); harness = null; } });

async function makeAdmin(h: Harness): Promise<{ cookie: string; userId: number }> {
  const reg = await registerUser(h, 'progress_admin');
  h.db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(reg.userId);
  const login = await call(h, 'POST', '/api/admin/login', { body: { username: 'progress_admin', password: 'secret1234' } });
  expect(login.status).toBe(200);
  return { cookie: login.cookie, userId: reg.userId };
}

function addActiveSession(h: Harness, userId: number, bankId: number): void {
  const now = h.now.toISOString();
  h.db.prepare("INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, created_at, updated_at) VALUES (?, ?, 'learn', 'screening', 'active', '2026-03-01', 'Asia/Shanghai', ?, ?)").run(userId, bankId, now, now);
}

describe('admin user progress API', () => {
  it('guards progress endpoints and returns per-user summaries, banks and filtered words', async () => {
    const h = await setup();
    const a = seedBank(h, { slug: 'a', title: '词库甲', sortOrder: 1, words: [{ headword: 'apple', meaningZh: '苹果' }, { headword: 'banana', meaningZh: '香蕉' }, { headword: 'cherry', meaningZh: '樱桃' }] });
    const b = seedBank(h, { slug: 'b', title: '词库乙', sortOrder: 2, words: makeWords(2) });
    const admin = await makeAdmin(h);
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bobby');
    const aliceCustom = seedBank(h, { slug: 'alice-private', title: 'Alice 自建', kind: 'custom', ownerUserId: alice.userId, words: [{ headword: 'selfword' }] });
    seedBank(h, { slug: 'bob-private', title: 'Bob 自建', kind: 'custom', ownerUserId: bob.userId, words: [{ headword: 'otherword' }] });
    seedUserWord(h, { userId: alice.userId, bankId: a.bankId, wordId: a.wordIds[0]!, status: 'known' });
    seedLearnedWord(h, { userId: alice.userId, bankId: a.bankId, wordId: a.wordIds[1]!, learnedOn: '2026-02-27' });
    seedUserWord(h, { userId: alice.userId, bankId: b.bankId, wordId: b.wordIds[0]!, status: 'learning' });
    seedUserWord(h, { userId: alice.userId, bankId: aliceCustom.bankId, wordId: aliceCustom.wordIds[0]!, status: 'to_learn' });

    expect((await call(h, 'GET', `/api/admin/users/${alice.userId}/progress`)).status).toBe(401);
    expect((await authed(h, alice.cookie).get(`/api/admin/users/${alice.userId}/progress`)).status).toBe(403);
    const all = await authed(h, admin.cookie).get(`/api/admin/users/${alice.userId}/progress`);
    expect(all.status).toBe(200);
    expect(all.body.user).toMatchObject({ id: alice.userId, username: 'alice', role: 'user', disabled: false, timezone: 'Asia/Shanghai' });
    expect(all.body.summary).toEqual({ totalTracked: 4, known: 1, toLearn: 1, learning: 1, learned: 1, banksWithProgress: 3, activeSessions: 0 });
    expect(all.body.banks.map((x: { id: number }) => x.id)).toEqual([a.bankId, b.bankId, aliceCustom.bankId]);
    expect(all.body.banks[0]).toMatchObject({ id: a.bankId, title: '词库甲', kind: 'official', wordCount: 3, tracked: 2, known: 1, learned: 1 });
    expect(all.body.total).toBe(4);
    expect(all.body.words[0]).toMatchObject({ wordId: a.wordIds[0], id: a.wordIds[0], bankId: a.bankId, bankTitle: '词库甲', headword: 'apple', meaningZh: '苹果', status: 'known' });

    const known = await authed(h, admin.cookie).get(`/api/admin/users/${alice.userId}/progress?status=known&bankId=${a.bankId}&q=app`);
    expect(known.status).toBe(200);
    expect(known.body.total).toBe(1);
    expect(known.body.words.map((x: { headword: string }) => x.headword)).toEqual(['apple']);
    expect(known.body.filters).toEqual({ bankId: a.bankId, status: 'known', q: 'app' });
    const otherPrivate = await authed(h, admin.cookie).get(`/api/admin/users/${alice.userId}/progress?bankId=99999`);
    expect(otherPrivate.status).toBe(404);
    expect((await authed(h, admin.cookie).get('/api/admin/users/99999/progress')).status).toBe(404);
    expect((await authed(h, admin.cookie).get(`/api/admin/users/${alice.userId}/progress?status=bogus`)).status).toBe(400);
  });

  it('lists only untracked candidate words for an accessible bank', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'cand', words: [{ headword: 'apple', meaningZh: '苹果' }, { headword: 'apply', meaningZh: '申请' }, { headword: 'banana', meaningZh: '香蕉' }] });
    const admin = await makeAdmin(h); const alice = await registerUser(h, 'alice'); const bob = await registerUser(h, 'bobby');
    const other = seedBank(h, { slug: 'other', kind: 'custom', ownerUserId: bob.userId, words: [{ headword: 'hidden' }] });
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, status: 'known' });
    const res = await authed(h, admin.cookie).get(`/api/admin/users/${alice.userId}/progress/candidates?bankId=${bank.bankId}&q=app`);
    expect(res.status).toBe(200);
    expect(res.body.bank).toMatchObject({ id: bank.bankId, wordCount: 3 });
    expect(res.body.words.map((x: { headword: string }) => x.headword)).toEqual(['apply']);
    expect(res.body.total).toBe(1);
    const noQuery = await authed(h, admin.cookie).get(`/api/admin/users/${alice.userId}/progress/candidates?bankId=${bank.bankId}`);
    expect(noQuery.body.words.map((x: { headword: string }) => x.headword)).toEqual(['apply', 'banana']);
    expect((await authed(h, admin.cookie).get(`/api/admin/users/${alice.userId}/progress/candidates?bankId=${other.bankId}`)).status).toBe(404);
    expect((await authed(h, admin.cookie).get(`/api/admin/users/${alice.userId}/progress/candidates`)).status).toBe(400);
  });

  it('adds untracked words as known, skips existing rows and rejects invalid or active-session edits', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'add', words: makeWords(5) });
    const other = seedBank(h, { slug: 'add-other', words: makeWords(2, 'x') });
    const admin = await makeAdmin(h); const alice = await registerUser(h, 'alice');
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, status: 'known' });
    const res = await authed(h, admin.cookie).post(`/api/admin/users/${alice.userId}/progress/words`, { bankId: bank.bankId, wordIds: [bank.wordIds[0], bank.wordIds[1], bank.wordIds[2]], status: 'known' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, added: 2, skipped: 1 });
    expect(res.body.summary).toMatchObject({ totalTracked: 3, known: 3, toLearn: 0, learning: 0, learned: 0 });
    const rows = h.db.prepare('SELECT status, first_queued_at, first_heard_at, learned_on, learned_at FROM user_words WHERE user_id = ? AND word_id = ?').get(alice.userId, bank.wordIds[1]!) as Record<string, unknown>;
    expect(rows).toEqual({ status: 'known', first_queued_at: null, first_heard_at: null, learned_on: null, learned_at: null });
    const again = await authed(h, admin.cookie).post(`/api/admin/users/${alice.userId}/progress/words`, { bankId: bank.bankId, wordIds: [bank.wordIds[1]], status: 'known' });
    expect(again.body).toMatchObject({ added: 0, skipped: 1 });
    expect((await authed(h, admin.cookie).post(`/api/admin/users/${alice.userId}/progress/words`, { bankId: bank.bankId, wordIds: [bank.wordIds[3]], status: 'to_learn' })).status).toBe(400);
    expect((await authed(h, admin.cookie).post(`/api/admin/users/${alice.userId}/progress/words`, { bankId: bank.bankId, wordIds: [other.wordIds[0]], status: 'known' })).status).toBe(404);
    expect((await authed(h, admin.cookie).post(`/api/admin/users/${alice.userId}/progress/words`, { bankId: bank.bankId, wordIds: [bank.wordIds[3]], status: 'known', extra: 1 })).status).toBe(400);
    addActiveSession(h, alice.userId, bank.bankId);
    const blocked = await authed(h, admin.cookie).post(`/api/admin/users/${alice.userId}/progress/words`, { bankId: bank.bankId, wordIds: [bank.wordIds[3]], status: 'known' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('ACTIVE_SESSION_EXISTS');
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND word_id = ?').get(alice.userId, bank.wordIds[3]!) as { c: number }).c).toBe(0);
  });

  it('removes progress and anti-forgetting records without deleting the word or other users data', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'del', words: makeWords(4) });
    const admin = await makeAdmin(h); const alice = await registerUser(h, 'alice'); const bob = await registerUser(h, 'bobby');
    const target = bank.wordIds[0]!;
    seedLearnedWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: target, learnedOn: '2026-03-01' });
    h.db.prepare("INSERT INTO anti_day_answers (user_id, bank_id, local_date, word_id, result, answered_at) VALUES (?, ?, '2026-03-01', ?, 'known', ?)").run(alice.userId, bank.bankId, target, h.now.toISOString());
    seedUserWord(h, { userId: bob.userId, bankId: bank.bankId, wordId: target, status: 'learning' });
    const beforeCycles = (h.db.prepare('SELECT COUNT(*) AS c FROM anti_cycles WHERE user_id = ? AND word_id = ?').get(alice.userId, target) as { c: number }).c;
    expect(beforeCycles).toBe(1);
    const removed = await call(h, 'DELETE', `/api/admin/users/${alice.userId}/progress/words/${target}`, { cookie: admin.cookie });
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ ok: true, removed: 1 });
    expect((removed.body.summary as { totalTracked: number }).totalTracked).toBe(0);
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND word_id = ?').get(alice.userId, target) as { c: number }).c).toBe(0);
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM anti_cycles WHERE user_id = ? AND word_id = ?').get(alice.userId, target) as { c: number }).c).toBe(0);
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM anti_occurrences WHERE user_id = ? AND word_id = ?').get(alice.userId, target) as { c: number }).c).toBe(0);
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM anti_day_answers WHERE user_id = ? AND word_id = ?').get(alice.userId, target) as { c: number }).c).toBe(0);
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM words WHERE id = ?').get(target) as { c: number }).c).toBe(1);
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND word_id = ?').get(bob.userId, target) as { c: number }).c).toBe(1);
    const gone = await call(h, 'DELETE', `/api/admin/users/${alice.userId}/progress/words/${target}`, { cookie: admin.cookie });
    expect(gone.status).toBe(404);
    expect(gone.body.error.code).toBe('PROGRESS_WORD_NOT_FOUND');
    seedUserWord(h, { userId: alice.userId, bankId: bank.bankId, wordId: bank.wordIds[1]!, status: 'known' });
    addActiveSession(h, alice.userId, bank.bankId);
    const blocked = await call(h, 'DELETE', `/api/admin/users/${alice.userId}/progress/words/${bank.wordIds[1]}`, { cookie: admin.cookie });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('ACTIVE_SESSION_EXISTS');
    expect((h.db.prepare('SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND word_id = ?').get(alice.userId, bank.wordIds[1]!) as { c: number }).c).toBe(1);
  });
});
