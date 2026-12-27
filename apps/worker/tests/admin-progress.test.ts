import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { request, resetDatabase, registerUser } from './helpers.ts';

const NOW = '2026-01-01T00:00:00.000Z';

interface SeedWord { headword: string; meaningZh: string; pos?: string | null; phoneticUs?: string | null; phoneticUk?: string | null; }

async function seedBank(opts: {
  slug: string;
  title?: string;
  kind?: 'official' | 'custom';
  ownerUserId?: number | null;
  sortOrder?: number;
  words: SeedWord[];
}): Promise<{ bankId: number; wordIds: number[] }> {
  const bank = await env.DB.prepare(
    `INSERT INTO banks (slug, title, description, sort_order, kind, owner_user_id, version, created_at)
     VALUES (?, ?, '', ?, ?, ?, NULL, ?)`,
  ).bind(
    opts.slug, opts.title ?? opts.slug, opts.sortOrder ?? 0, opts.kind ?? 'official',
    opts.ownerUserId ?? null, NOW,
  ).run();
  const bankId = Number(bank.meta.last_row_id);
  const wordIds: number[] = [];
  for (let i = 0; i < opts.words.length; i += 1) {
    const word = opts.words[i]!;
    const res = await env.DB.prepare(
      `INSERT INTO words (bank_id, rank, headword, normalized, phonetic_us, phonetic_uk, meaning_zh, pos, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      bankId, i + 1, word.headword, word.headword.trim().toLowerCase(),
      word.phoneticUs ?? null, word.phoneticUk ?? null, word.meaningZh, word.pos ?? null, NOW,
    ).run();
    wordIds.push(Number(res.meta.last_row_id));
  }
  return { bankId, wordIds };
}

function cookieOf(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

async function makeAdmin(username = 'root'): Promise<{ cookie: string; userId: number }> {
  const reg = await registerUser(username);
  const userId = Number(reg.body.user.id);
  await env.DB.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(userId).run();
  const login = await request('/api/admin/login', { body: { username, password: 'password123' } });
  expect(login.status).toBe(200);
  return { cookie: cookieOf(login), userId };
}

async function addUserWord(opts: {
  userId: number; bankId: number; wordId: number; status: string;
  firstQueuedAt?: string | null; firstHeardAt?: string | null; learnedOn?: string | null; learnedAt?: string | null;
}): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO user_words (user_id, word_id, bank_id, status, first_queued_at, first_heard_at, learned_on, learned_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    opts.userId, opts.wordId, opts.bankId, opts.status,
    opts.firstQueuedAt ?? null, opts.firstHeardAt ?? null, opts.learnedOn ?? null, opts.learnedAt ?? null,
    NOW, NOW,
  ).run();
}

async function insertActiveSession(userId: number, bankId: number): Promise<number> {
  const res = await env.DB.prepare(
    `INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, revision, created_at, updated_at)
     VALUES (?, ?, 'learn', 'screening', 'active', '2026-01-01', 'Asia/Shanghai', 1, ?, ?)`,
  ).bind(userId, bankId, NOW, NOW).run();
  return Number(res.meta.last_row_id);
}

beforeEach(async () => {
  await resetDatabase();
});

describe('admin progress guards, summary and word list', () => {
  it('denies anonymous/normal users on every progress endpoint', async () => {
    const bank = await seedBank({ slug: 'guard-bank', words: [{ headword: 'Alpha', meaningZh: '首个' }] });
    const alice = await registerUser('alice');
    const aliceId = Number(alice.body.user.id);
    const wordId = bank.wordIds[0]!;
    const expectDenied = async (path: string, opts: NonNullable<Parameters<typeof request>[1]> = {}) => {
      const anon = await request(path, opts);
      expect(anon.status).toBe(401);
      expect((await anon.json() as any).error.code).toBe('UNAUTHENTICATED');
      const normal = await request(path, { ...opts, cookie: alice.cookie });
      expect(normal.status).toBe(403);
      expect((await normal.json() as any).error.code).toBe('ADMIN_REQUIRED');
    };
    await expectDenied(`/api/admin/users/${aliceId}/progress`);
    await expectDenied(`/api/admin/users/${aliceId}/progress/candidates?bankId=${bank.bankId}`);
    await expectDenied(`/api/admin/users/${aliceId}/progress/words`, { body: { bankId: bank.bankId, wordIds: [wordId], status: 'known' } });
    await expectDenied(`/api/admin/users/${aliceId}/progress/words/${wordId}`, { method: 'DELETE' });
  });

  it('lists accessible banks, summary counts, filters and word fields for the target user', async () => {
    const alice = await registerUser('alice');
    const bob = await registerUser('bob');
    const aliceId = Number(alice.body.user.id);
    const bobId = Number(bob.body.user.id);
    const admin = await makeAdmin();
    const official = await seedBank({
      slug: 'official-a', title: '官方词库 A', sortOrder: 0,
      words: [
        { headword: 'Apple', meaningZh: '苹果 水果', pos: 'n.', phoneticUs: '/ˈæpəl/', phoneticUk: '/ˈæpəl/' },
        { headword: 'Banana', meaningZh: '香蕉 黄色水果', pos: 'n.' },
        { headword: 'Cherry', meaningZh: '樱桃', pos: 'n.' },
        { headword: 'Delta', meaningZh: '第四个词' },
        { headword: 'Echo', meaningZh: '第五个词' },
      ],
    });
    const aliceCustom = await seedBank({
      slug: 'alice-custom', title: 'Alice 自建', kind: 'custom', ownerUserId: aliceId, sortOrder: 10,
      words: [{ headword: 'Focus', meaningZh: '专注' }],
    });
    const bobCustom = await seedBank({
      slug: 'bob-custom', title: 'Bob 自建', kind: 'custom', ownerUserId: bobId, sortOrder: 11,
      words: [{ headword: 'Secret', meaningZh: '机密' }],
    });

    await addUserWord({ userId: aliceId, bankId: official.bankId, wordId: official.wordIds[0]!, status: 'known' });
    await addUserWord({
      userId: aliceId, bankId: official.bankId, wordId: official.wordIds[1]!, status: 'learned',
      firstHeardAt: '2026-01-02T01:00:00.000Z', learnedOn: '2026-01-02', learnedAt: '2026-01-02T02:00:00.000Z',
    });
    await addUserWord({
      userId: aliceId, bankId: official.bankId, wordId: official.wordIds[2]!, status: 'to_learn',
      firstQueuedAt: '2026-01-03T01:00:00.000Z',
    });
    await addUserWord({
      userId: aliceId, bankId: aliceCustom.bankId, wordId: aliceCustom.wordIds[0]!, status: 'learning',
      firstHeardAt: '2026-01-04T01:00:00.000Z', learnedOn: '2026-01-04',
    });

    const anon = await request(`/api/admin/users/${aliceId}/progress`);
    expect(anon.status).toBe(401);
    const normal = await request(`/api/admin/users/${aliceId}/progress`, { cookie: alice.cookie });
    expect(normal.status).toBe(403);
    expect((await normal.json() as any).error.code).toBe('ADMIN_REQUIRED');

    const res = await request(`/api/admin/users/${aliceId}/progress`, { cookie: admin.cookie });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.user).toMatchObject({ id: aliceId, username: 'alice', role: 'user', disabled: false, timezone: 'Asia/Shanghai' });
    expect(body.user.createdAt).toBeTruthy();
    expect(body.user.lastLoginAt).toBeTruthy();
    expect(body.summary).toEqual({ totalTracked: 4, known: 1, toLearn: 1, learning: 1, learned: 1, banksWithProgress: 2, activeSessions: 0 });
    expect(body.banks).toEqual([
      { id: official.bankId, title: '官方词库 A', kind: 'official', wordCount: 5, tracked: 3, known: 1, toLearn: 1, learning: 0, learned: 1 },
      { id: aliceCustom.bankId, title: 'Alice 自建', kind: 'custom', wordCount: 1, tracked: 1, known: 0, toLearn: 0, learning: 1, learned: 0 },
    ]);
    expect(body.banks.some((bank: any) => bank.id === bobCustom.bankId)).toBe(false);
    expect(body.total).toBe(4);
    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.totalPages).toBe(1);
    expect(body.filters).toEqual({ bankId: null, status: '', q: '' });
    expect(body.words).toHaveLength(4);
    expect(body.words[0]).toEqual({
      id: official.wordIds[0], wordId: official.wordIds[0], bankId: official.bankId, bankTitle: '官方词库 A',
      headword: 'Apple', phoneticUs: '/ˈæpəl/', phoneticUk: '/ˈæpəl/', meaningZh: '苹果 水果', pos: 'n.',
      status: 'known', firstQueuedAt: null, firstHeardAt: null, learnedOn: null, learnedAt: null,
      createdAt: NOW, updatedAt: NOW,
    });
    expect(body.words[1]).toMatchObject({
      headword: 'Banana', status: 'learned', firstHeardAt: '2026-01-02T01:00:00.000Z',
      learnedOn: '2026-01-02', learnedAt: '2026-01-02T02:00:00.000Z',
    });
    expect(body.words[2]).toMatchObject({ headword: 'Cherry', status: 'to_learn', firstQueuedAt: '2026-01-03T01:00:00.000Z' });
    expect(body.words[3]).toMatchObject({ headword: 'Focus', bankId: aliceCustom.bankId, bankTitle: 'Alice 自建', status: 'learning' });

    const filtered = await request(
      `/api/admin/users/${aliceId}/progress?bankId=${aliceCustom.bankId}&status=learning&q=${encodeURIComponent(' 专注 ')}&page=1&limit=1`,
      { cookie: admin.cookie },
    );
    expect(filtered.status).toBe(200);
    const filteredBody = await filtered.json() as any;
    expect(filteredBody.total).toBe(1);
    expect(filteredBody.page).toBe(1);
    expect(filteredBody.limit).toBe(1);
    expect(filteredBody.totalPages).toBe(1);
    expect(filteredBody.filters).toEqual({ bankId: aliceCustom.bankId, status: 'learning', q: '专注' });
    expect(filteredBody.words.map((word: any) => word.headword)).toEqual(['Focus']);
    expect(filteredBody.summary.totalTracked).toBe(4);

    const caseInsensitive = await request(`/api/admin/users/${aliceId}/progress?status=known&q=APP`, { cookie: admin.cookie });
    expect(caseInsensitive.status).toBe(200);
    expect((await caseInsensitive.json() as any).words.map((word: any) => word.headword)).toEqual(['Apple']);

    const meaningMatch = await request(`/api/admin/users/${aliceId}/progress?q=${encodeURIComponent('水果')}`, { cookie: admin.cookie });
    expect(meaningMatch.status).toBe(200);
    expect((await meaningMatch.json() as any).words.map((word: any) => word.headword)).toEqual(['Apple', 'Banana']);

    const badStatus = await request(`/api/admin/users/${aliceId}/progress?status=unknown`, { cookie: admin.cookie });
    expect(badStatus.status).toBe(400);
    expect((await badStatus.json() as any).error.code).toBe('VALIDATION_ERROR');
    const privateBank = await request(`/api/admin/users/${aliceId}/progress?bankId=${bobCustom.bankId}`, { cookie: admin.cookie });
    expect(privateBank.status).toBe(404);
    expect((await privateBank.json() as any).error.code).toBe('BANK_NOT_FOUND');
    const missingUser = await request('/api/admin/users/999999/progress', { cookie: admin.cookie });
    expect(missingUser.status).toBe(404);
    expect((await missingUser.json() as any).error.code).toBe('USER_NOT_FOUND');
  });
});

describe('admin progress candidates', () => {
  it('lists only untracked words in the selected accessible bank', async () => {
    const alice = await registerUser('alice');
    const bob = await registerUser('bob');
    const aliceId = Number(alice.body.user.id);
    const admin = await makeAdmin();
    const bank = await seedBank({
      slug: 'candidates-bank', title: '候选词库',
      words: [
        { headword: 'Alpha', meaningZh: '第一个' },
        { headword: 'Bravo', meaningZh: '第二个' },
        { headword: 'Charlie', meaningZh: '第三个' },
        { headword: 'Delta', meaningZh: '第四个' },
      ],
    });
    await addUserWord({ userId: aliceId, bankId: bank.bankId, wordId: bank.wordIds[1]!, status: 'known' });
    const bobBank = await seedBank({
      slug: 'bob-private', title: 'Bob 私有', kind: 'custom', ownerUserId: Number(bob.body.user.id),
      words: [{ headword: 'Hidden', meaningZh: '隐藏' }],
    });
    const denied = await request(`/api/admin/users/${aliceId}/progress/candidates?bankId=${bank.bankId}`, { cookie: bob.cookie });
    expect(denied.status).toBe(403);
    const res = await request(`/api/admin/users/${aliceId}/progress/candidates?bankId=${bank.bankId}`, { cookie: admin.cookie });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.bank).toEqual({ id: bank.bankId, title: '候选词库', kind: 'official', wordCount: 4 });
    expect(body.words.map((word: any) => word.headword)).toEqual(['Alpha', 'Charlie', 'Delta']);
    expect(body.words[0]).toEqual({ id: bank.wordIds[0], headword: 'Alpha', phoneticUs: null, phoneticUk: null, meaningZh: '第一个', pos: null });
    expect(body.total).toBe(3);
    expect(body.page).toBe(1);
    expect(body.limit).toBe(20);
    expect(body.totalPages).toBe(1);
    expect(body.filters).toEqual({ q: '' });

    const query = await request(
      `/api/admin/users/${aliceId}/progress/candidates?bankId=${bank.bankId}&q=chAr&limit=1&page=1`,
      { cookie: admin.cookie },
    );
    expect(query.status).toBe(200);
    const qBody = await query.json() as any;
    expect(qBody.words.map((word: any) => word.headword)).toEqual(['Charlie']);
    expect(qBody.total).toBe(1);
    expect(qBody.filters).toEqual({ q: 'chAr' });
    expect(qBody.totalPages).toBe(1);

    const paged = await request(`/api/admin/users/${aliceId}/progress/candidates?bankId=${bank.bankId}&limit=1&page=2`, { cookie: admin.cookie });
    expect(paged.status).toBe(200);
    const pagedBody = await paged.json() as any;
    expect(pagedBody.words.map((word: any) => word.headword)).toEqual(['Charlie']);
    expect(pagedBody.total).toBe(3);
    expect(pagedBody.totalPages).toBe(3);

    const missingBank = await request(`/api/admin/users/${aliceId}/progress/candidates`, { cookie: admin.cookie });
    expect(missingBank.status).toBe(400);
    expect((await missingBank.json() as any).error.code).toBe('VALIDATION_ERROR');
    const privateBank = await request(`/api/admin/users/${aliceId}/progress/candidates?bankId=${bobBank.bankId}`, { cookie: admin.cookie });
    expect(privateBank.status).toBe(404);
    expect((await privateBank.json() as any).error.code).toBe('BANK_NOT_FOUND');
  });
});

describe('admin progress add', () => {
  it('adds missing known rows atomically, skips existing rows and validates input', async () => {
    const alice = await registerUser('alice');
    const bob = await registerUser('bob');
    const aliceId = Number(alice.body.user.id);
    const admin = await makeAdmin();
    const bank = await seedBank({
      slug: 'add-bank', title: '添加测试库',
      words: [
        { headword: 'Alpha', meaningZh: '一' },
        { headword: 'Bravo', meaningZh: '二' },
        { headword: 'Charlie', meaningZh: '三' },
        { headword: 'Delta', meaningZh: '四' },
      ],
    });
    const other = await seedBank({ slug: 'other-bank', words: [{ headword: 'Other', meaningZh: '其他' }] });
    const bobBank = await seedBank({
      slug: 'bob-add', title: 'Bob 私有', kind: 'custom', ownerUserId: Number(bob.body.user.id),
      words: [{ headword: 'Mine', meaningZh: '我的' }],
    });
    const url = `/api/admin/users/${aliceId}/progress/words`;

    const added = await request(url, { cookie: admin.cookie, body: { bankId: bank.bankId, wordIds: [bank.wordIds[0], bank.wordIds[1], bank.wordIds[0]], status: 'known' } });
    expect(added.status).toBe(200);
    const addedBody = await added.json() as any;
    expect(addedBody).toEqual({
      ok: true, added: 2, skipped: 0,
      summary: { totalTracked: 2, known: 2, toLearn: 0, learning: 0, learned: 0, banksWithProgress: 1, activeSessions: 0 },
    });
    const rows = await env.DB.prepare('SELECT * FROM user_words WHERE user_id = ? ORDER BY word_id').bind(aliceId).all<any>();
    expect(rows.results).toHaveLength(2);
    const first = rows.results.find((row: any) => Number(row.word_id) === bank.wordIds[0]);
    expect(first).toMatchObject({ bank_id: bank.bankId, status: 'known', first_queued_at: null, first_heard_at: null, learned_on: null, learned_at: null });
    expect(first.created_at).toBeTruthy();
    expect(first.updated_at).toBe(first.created_at);
    const firstUpdatedAt = first.updated_at;

    const again = await request(url, { cookie: admin.cookie, body: { bankId: bank.bankId, wordIds: [bank.wordIds[0], bank.wordIds[2]], status: 'known' } });
    expect(again.status).toBe(200);
    const againBody = await again.json() as any;
    expect(againBody).toMatchObject({ ok: true, added: 1, skipped: 1 });
    expect(againBody.summary).toMatchObject({ totalTracked: 3, known: 3 });
    const unchanged = await env.DB.prepare('SELECT updated_at FROM user_words WHERE user_id = ? AND word_id = ?').bind(aliceId, bank.wordIds[0]).first<{ updated_at: string }>();
    expect(unchanged?.updated_at).toBe(firstUpdatedAt);

    const invalidWord = await request(url, { cookie: admin.cookie, body: { bankId: bank.bankId, wordIds: [bank.wordIds[3], 999999], status: 'known' } });
    expect(invalidWord.status).toBe(404);
    const invalidBody = await invalidWord.json() as any;
    expect(invalidBody.error.code).toBe('WORD_NOT_FOUND');
    expect(invalidBody.error.details.wordIds).toEqual([999999]);
    expect(await env.DB.prepare('SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND word_id = ?').bind(aliceId, bank.wordIds[3]).first<{ c: number }>()).toMatchObject({ c: 0 });

    const otherBankWord = await request(url, { cookie: admin.cookie, body: { bankId: bank.bankId, wordIds: [other.wordIds[0]], status: 'known' } });
    expect(otherBankWord.status).toBe(404);
    expect((await otherBankWord.json() as any).error.code).toBe('WORD_NOT_FOUND');
    const wrongStatus = await request(url, { cookie: admin.cookie, body: { bankId: bank.bankId, wordIds: [bank.wordIds[3]], status: 'learned' } });
    expect(wrongStatus.status).toBe(400);
    expect((await wrongStatus.json() as any).error.code).toBe('VALIDATION_ERROR');
    const empty = await request(url, { cookie: admin.cookie, body: { bankId: bank.bankId, wordIds: [], status: 'known' } });
    expect(empty.status).toBe(400);
    const extra = await request(url, { cookie: admin.cookie, body: { bankId: bank.bankId, wordIds: [bank.wordIds[3]], status: 'known', extra: true } });
    expect(extra.status).toBe(400);
    const privateBank = await request(url, { cookie: admin.cookie, body: { bankId: bobBank.bankId, wordIds: [bobBank.wordIds[0]], status: 'known' } });
    expect(privateBank.status).toBe(404);
    expect((await privateBank.json() as any).error.code).toBe('BANK_NOT_FOUND');
    const missingUser = await request('/api/admin/users/999999/progress/words', { cookie: admin.cookie, body: { bankId: bank.bankId, wordIds: [bank.wordIds[3]], status: 'known' } });
    expect(missingUser.status).toBe(404);
    expect((await missingUser.json() as any).error.code).toBe('USER_NOT_FOUND');
  });
});

describe('admin progress active-session guard and deletion', () => {
  it('rejects add and delete with an active session in that target bank without mutating progress', async () => {
    const alice = await registerUser('alice');
    const aliceId = Number(alice.body.user.id);
    const admin = await makeAdmin();
    const bank = await seedBank({ slug: 'active-bank', words: [{ headword: 'Alpha', meaningZh: '一' }, { headword: 'Bravo', meaningZh: '二' }] });
    const sessionId = await insertActiveSession(aliceId, bank.bankId);
    expect(sessionId).toBeGreaterThan(0);

    const add = await request(`/api/admin/users/${aliceId}/progress/words`, { cookie: admin.cookie, body: { bankId: bank.bankId, wordIds: [bank.wordIds[0]], status: 'known' } });
    expect(add.status).toBe(409);
    expect((await add.json() as any).error.code).toBe('ACTIVE_SESSION_EXISTS');
    expect(await env.DB.prepare('SELECT COUNT(*) AS c FROM user_words WHERE user_id = ?').bind(aliceId).first<{ c: number }>()).toMatchObject({ c: 0 });

    await addUserWord({ userId: aliceId, bankId: bank.bankId, wordId: bank.wordIds[0]!, status: 'known' });
    const cycle = await env.DB.prepare(
      'INSERT INTO anti_cycles (user_id, bank_id, word_id, base_on, created_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(aliceId, bank.bankId, bank.wordIds[0], '2026-01-01', NOW).run();
    await env.DB.prepare('INSERT INTO anti_occurrences (cycle_id, user_id, bank_id, word_id, day_index, due_on, status) VALUES (?, ?, ?, ?, 1, ?, ?)')
      .bind(Number(cycle.meta.last_row_id), aliceId, bank.bankId, bank.wordIds[0], '2026-01-02', 'pending').run();

    const remove = await request(`/api/admin/users/${aliceId}/progress/words/${bank.wordIds[0]}`, { cookie: admin.cookie, method: 'DELETE' });
    expect(remove.status).toBe(409);
    expect((await remove.json() as any).error.code).toBe('ACTIVE_SESSION_EXISTS');
    expect(await env.DB.prepare('SELECT COUNT(*) AS c FROM user_words WHERE user_id = ? AND word_id = ?').bind(aliceId, bank.wordIds[0]).first<{ c: number }>()).toMatchObject({ c: 1 });
    expect(await env.DB.prepare('SELECT COUNT(*) AS c FROM anti_cycles WHERE user_id = ? AND word_id = ?').bind(aliceId, bank.wordIds[0]).first<{ c: number }>()).toMatchObject({ c: 1 });
  });

  it('removes progress and anti data but keeps the shared word and completed session history', async () => {
    const alice = await registerUser('alice');
    const bob = await registerUser('bob');
    const aliceId = Number(alice.body.user.id);
    const admin = await makeAdmin();
    const bank = await seedBank({
      slug: 'delete-bank', title: '删除测试库',
      words: [{ headword: 'Alpha', meaningZh: '一' }, { headword: 'Bravo', meaningZh: '二' }],
    });
    const wordId = bank.wordIds[0]!;
    await addUserWord({
      userId: aliceId, bankId: bank.bankId, wordId, status: 'learned',
      firstHeardAt: '2026-01-01T01:00:00.000Z', learnedOn: '2026-01-01', learnedAt: '2026-01-01T02:00:00.000Z',
    });
    await addUserWord({ userId: aliceId, bankId: bank.bankId, wordId: bank.wordIds[1]!, status: 'known' });
    const cycle = await env.DB.prepare(
      'INSERT INTO anti_cycles (user_id, bank_id, word_id, base_on, created_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(aliceId, bank.bankId, wordId, '2026-01-01', NOW).run();
    const cycleId = Number(cycle.meta.last_row_id);
    for (let day = 1; day <= 6; day += 1) {
      await env.DB.prepare(
        'INSERT INTO anti_occurrences (cycle_id, user_id, bank_id, word_id, day_index, due_on, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(cycleId, aliceId, bank.bankId, wordId, day, `2026-01-${String(day + 1).padStart(2, '0')}`, 'pending').run();
    }
    await env.DB.prepare(
      'INSERT INTO anti_day_answers (user_id, bank_id, local_date, word_id, result, answered_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(aliceId, bank.bankId, '2026-01-02', wordId, 'known', '2026-01-02T01:00:00.000Z').run();

    const session = await env.DB.prepare(
      `INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, revision, created_at, updated_at, completed_at)
       VALUES (?, ?, 'review', 'completed', 'completed', '2026-01-02', 'Asia/Shanghai', 2, ?, ?, ?)`,
    ).bind(aliceId, bank.bankId, NOW, NOW, NOW).run();
    const sessionId = Number(session.meta.last_row_id);
    await env.DB.prepare(
      `INSERT INTO session_words (session_id, word_id, source, position, heard_at, result, answered_at, answered_on, weight)
       VALUES (?, ?, 'today', 0, ?, 'known', ?, '2026-01-02', NULL)`,
    ).bind(sessionId, wordId, NOW, NOW).run();
    await env.DB.prepare(
      `INSERT INTO session_filter_steps (session_id, step_no, word_id, decision, created_at)
       VALUES (?, 1, ?, 'known', ?)`,
    ).bind(sessionId, wordId, NOW).run();

    const removed = await request(`/api/admin/users/${aliceId}/progress/words/${wordId}`, { cookie: admin.cookie, method: 'DELETE' });
    expect(removed.status).toBe(200);
    const removedBody = await removed.json() as any;
    expect(removedBody).toEqual({
      ok: true, removed: 1,
      summary: { totalTracked: 1, known: 1, toLearn: 0, learning: 0, learned: 0, banksWithProgress: 1, activeSessions: 0 },
    });
    const count = async (table: string, where: string, ...params: unknown[]): Promise<number> => {
      const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`).bind(...params).first<{ c: number }>();
      return Number(row?.c ?? 0);
    };
    expect(await count('user_words', 'user_id = ? AND word_id = ?', aliceId, wordId)).toBe(0);
    expect(await count('anti_cycles', 'user_id = ? AND word_id = ?', aliceId, wordId)).toBe(0);
    expect(await count('anti_occurrences', 'user_id = ? AND word_id = ?', aliceId, wordId)).toBe(0);
    expect(await count('anti_day_answers', 'user_id = ? AND word_id = ?', aliceId, wordId)).toBe(0);
    expect(await count('user_words', 'user_id = ? AND word_id = ?', aliceId, bank.wordIds[1]!)).toBe(1);
    expect(await count('words', 'id = ? AND bank_id = ?', wordId, bank.bankId)).toBe(1);
    expect(await count('study_sessions', 'id = ?', sessionId)).toBe(1);
    expect(await count('session_words', 'session_id = ? AND word_id = ?', sessionId, wordId)).toBe(1);
    expect(await count('session_filter_steps', 'session_id = ? AND word_id = ?', sessionId, wordId)).toBe(1);

    const removedAgain = await request(`/api/admin/users/${aliceId}/progress/words/${wordId}`, { cookie: admin.cookie, method: 'DELETE' });
    expect(removedAgain.status).toBe(404);
    expect((await removedAgain.json() as any).error.code).toBe('PROGRESS_WORD_NOT_FOUND');
    const missingWord = await request(`/api/admin/users/${aliceId}/progress/words/999999`, { cookie: admin.cookie, method: 'DELETE' });
    expect(missingWord.status).toBe(404);
    expect((await missingWord.json() as any).error.code).toBe('PROGRESS_WORD_NOT_FOUND');

    const bobBank = await seedBank({
      slug: 'bob-delete', title: 'Bob 私有', kind: 'custom', ownerUserId: Number(bob.body.user.id),
      words: [{ headword: 'Private', meaningZh: '私有' }],
    });
    const inaccessible = await request(`/api/admin/users/${aliceId}/progress/words/${bobBank.wordIds[0]}`, { cookie: admin.cookie, method: 'DELETE' });
    expect(inaccessible.status).toBe(404);
    expect((await inaccessible.json() as any).error.code).toBe('PROGRESS_WORD_NOT_FOUND');
  });
});
