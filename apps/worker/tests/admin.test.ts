import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { request, resetDatabase, registerUser } from './helpers.ts';

const NOW = '2026-01-01T00:00:00.000Z';

interface SeededBank { bankId: number; wordIds: number[]; }

async function seedBank(opts: { slug: string; wordCount?: number }): Promise<SeededBank> {
  const res = await env.DB.prepare(
    "INSERT INTO banks (slug, title, description, sort_order, kind, created_at) VALUES (?, ?, '', 0, 'official', ?)",
  ).bind(opts.slug, opts.slug, NOW).run();
  const bankId = Number(res.meta.last_row_id);
  const wordIds: number[] = [];
  for (let i = 0; i < (opts.wordCount ?? 0); i += 1) {
    const word = await env.DB.prepare(
      'INSERT INTO words (bank_id, rank, headword, normalized, meaning_zh, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(bankId, i + 1, `w${i + 1}`, `w${i + 1}`, '释义', NOW).run();
    wordIds.push(Number(word.meta.last_row_id));
  }
  return { bankId, wordIds };
}

function cookieOf(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

interface AdminActor { cookie: string; userId: number; }

async function makeAdmin(username = 'root', password = 'secret1234'): Promise<AdminActor> {
  const reg = await registerUser(username, password);
  await env.DB.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(reg.body.user.id).run();
  const login = await request('/api/admin/login', { body: { username, password } });
  expect(login.status).toBe(200);
  return { cookie: cookieOf(login), userId: reg.body.user.id };
}

async function promote(username: string, password: string): Promise<AdminActor & { userCookie: string }> {
  const reg = await registerUser(username, password);
  await env.DB.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(reg.body.user.id).run();
  const login = await request('/api/admin/login', { body: { username, password } });
  expect(login.status).toBe(200);
  return { cookie: cookieOf(login), userId: reg.body.user.id, userCookie: reg.cookie };
}

interface AuditRow {
  id: number;
  operator_user_id: number | null;
  target_type: string;
  target_id: string | null;
  action: string;
  result: string;
  created_at: string;
}

async function auditRows(): Promise<AuditRow[]> {
  const result = await env.DB.prepare('SELECT * FROM admin_audit_log ORDER BY id').all<AuditRow>();
  return result.results;
}

async function clearAudit(): Promise<void> {
  await env.DB.prepare('DELETE FROM admin_audit_log').run();
}

beforeEach(async () => {
  await resetDatabase();
});

describe('admin login, guards and overview', () => {
  it('separates admin login from normal login and guards every admin API', async () => {
    await seedBank({ slug: 'a', wordCount: 2 });
    const normal = await registerUser('alice', 'secret1234');
    const admin = await makeAdmin('boss');

    expect((await request('/api/admin/users')).status).toBe(401);
    expect((await request('/api/admin/overview')).status).toBe(401);
    const denied = await request('/api/admin/users', { cookie: normal.cookie });
    expect(denied.status).toBe(403);
    expect((await denied.json() as any).error.code).toBe('ADMIN_REQUIRED');

    const normalAdminLogin = await request('/api/admin/login', { body: { username: 'alice', password: 'secret1234' } });
    expect(normalAdminLogin.status).toBe(403);
    expect((await normalAdminLogin.json() as any).error.code).toBe('ADMIN_REQUIRED');
    const badPassword = await request('/api/admin/login', { body: { username: 'boss', password: 'wrong-password' } });
    expect(badPassword.status).toBe(401);
    expect((await badPassword.json() as any).error.code).toBe('INVALID_CREDENTIALS');

    const me = await request('/api/auth/me', { cookie: admin.cookie });
    expect(me.status).toBe(200);
    expect((await me.json() as any).user.role).toBe('admin');

    const overview = await request('/api/admin/overview', { cookie: admin.cookie });
    expect(overview.status).toBe(200);
    const body = await overview.json() as any;
    expect(body.users).toMatchObject({ total: 2, admins: 1, enabledAdmins: 1, disabled: 0 });
    expect(body.learning).toMatchObject({ learnedWords: 0, studySessions: 0 });
    expect(body.banks).toMatchObject({ official: 1, custom: 0 });
    expect(body.catalog).toMatchObject({ total: 0, ready: 0, idle: 0, failed: 0, downloading: 0 });
    expect(body.activeSessions).toBeGreaterThanOrEqual(1);
    expect(body.recentUsers).toHaveLength(2);
    expect(body.recentUsers[0]).toMatchObject({ username: 'boss', role: 'admin', disabled: false });
    expect(body.site).toMatchObject({
      siteName: '易学英语', maintenanceMode: false, registrationEnabled: true,
      customBanksEnabled: true, aiImageEnabled: true,
    });

    // Audit: successful and failed admin logins, with no credentials recorded.
    const rows = await auditRows();
    const success = rows.find((row) => row.action === 'admin.login' && row.result === 'success' && row.target_id === 'boss');
    expect(success).toBeTruthy();
    expect(success!.operator_user_id).toBe(admin.userId);
    expect(success!.target_type).toBe('user');
    expect(success!.created_at).toBeTruthy();
    expect(rows.some((row) => row.action === 'admin.login' && row.result === 'failure' && row.operator_user_id === null && row.target_id === 'boss')).toBe(true);
    expect(rows.some((row) => row.action === 'admin.login' && row.result === 'failure' && row.operator_user_id === null && row.target_id === 'alice')).toBe(true);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain('secret1234');
    expect(serialized).not.toContain('wrong-password');
    expect(serialized).not.toContain('ee_session');
  });

  it('rejects a disabled admin at admin login and audits the failure', async () => {
    const admin = await makeAdmin('root');
    const created = await request('/api/admin/users', {
      method: 'POST',
      cookie: admin.cookie,
      body: { username: 'sleeper', password: 'sleeper123', role: 'admin', disabled: true },
    });
    expect(created.status).toBe(201);
    const sleeperId = (await created.json() as any).user.id;
    const login = await request('/api/admin/login', { body: { username: 'sleeper', password: 'sleeper123' } });
    expect(login.status).toBe(403);
    expect((await login.json() as any).error.code).toBe('ACCOUNT_DISABLED');
    const rows = await auditRows();
    expect(rows.some((row) => row.action === 'admin.login' && row.result === 'failure' && row.target_id === 'sleeper' && row.operator_user_id === null)).toBe(true);
    expect(rows.some((row) => row.action === 'user.create' && row.target_id === String(sleeperId) && row.operator_user_id === admin.userId && row.result === 'success')).toBe(true);
  });

  it('locks admin login after repeated failures using the same username+IP counter', async () => {
    const admin = await makeAdmin('root');
    const normal = await registerUser('alice', 'secret1234');
    // Five failures through the admin endpoint lock both login endpoints for this key.
    for (let i = 0; i < 5; i += 1) {
      const res = await request('/api/admin/login', { body: { username: 'root', password: 'wrongpass' } });
      expect(res.status).toBe(401);
      expect((await res.json() as any).error.code).toBe('INVALID_CREDENTIALS');
    }
    const lockedAdmin = await request('/api/admin/login', { body: { username: 'root', password: 'secret1234' } });
    expect(lockedAdmin.status).toBe(429);
    expect((await lockedAdmin.json() as any).error.code).toBe('TOO_MANY_ATTEMPTS');
    const lockedNormal = await request('/api/auth/login', { body: { username: 'root', password: 'secret1234' } });
    expect(lockedNormal.status).toBe(429);
    const attempt = await env.DB.prepare("SELECT failures FROM auth_attempts WHERE key = 'login:root:local'").first<{ failures: number }>();
    expect(attempt?.failures).toBe(5);
    // A successful admin login from a different IP clears that IP's own counter only.
    const otherIp = await request('/api/admin/login', {
      body: { username: 'root', password: 'secret1234' },
      headers: { 'cf-connecting-ip': '203.0.113.20' },
    });
    expect(otherIp.status).toBe(200);
    expect(admin.userId).toBeGreaterThan(0);
    expect(normal.body.user.id).toBeGreaterThan(0);
  });

  it('caps concurrent admin login failures at five and stops auditing once locked', async () => {
    await makeAdmin('root');
    await clearAudit();

    const attempts = await Promise.all(
      Array.from({ length: 8 }, () => request('/api/admin/login', { body: { username: 'root', password: 'wrongpass' } })),
    );
    const results = await Promise.all(attempts.map(async (res) => ({
      status: res.status,
      code: ((await res.json()) as any).error?.code,
    })));
    expect(results.filter((r) => r.status === 401 && r.code === 'INVALID_CREDENTIALS')).toHaveLength(5);
    expect(results.filter((r) => r.status === 429 && r.code === 'TOO_MANY_ATTEMPTS')).toHaveLength(3);

    const attempt = await env.DB.prepare(
      "SELECT failures, locked_until FROM auth_attempts WHERE key = 'login:root:local'",
    ).first<{ failures: number; locked_until: string | null }>();
    expect(attempt?.failures).toBe(5);
    expect(attempt?.locked_until).toBeTruthy();

    // Only the five attempts that actually reached verification were audited.
    let logins = (await auditRows()).filter((row) => row.action === 'admin.login');
    expect(logins).toHaveLength(5);
    expect(logins.every((row) => row.result === 'failure' && row.operator_user_id === null && row.target_id === 'root')).toBe(true);

    // Repeated attempts while locked are rejected without adding more audit rows.
    for (let i = 0; i < 4; i += 1) {
      const locked = await request('/api/admin/login', { body: { username: 'root', password: 'secret1234' } });
      expect(locked.status).toBe(429);
      expect((await locked.json() as any).error.code).toBe('TOO_MANY_ATTEMPTS');
    }
    logins = (await auditRows()).filter((row) => row.action === 'admin.login');
    expect(logins).toHaveLength(5);
  });
});

describe('admin account management', () => {
  it('lists, searches, filters and aggregates learning overview', async () => {
    const bank = await seedBank({ slug: 'stats', wordCount: 5 });
    const admin = await makeAdmin('admin');
    const alice = await registerUser('alice');
    const bobby = await registerUser('bobby');
    for (let i = 0; i < 3; i += 1) {
      await env.DB.prepare(
        'INSERT INTO user_words (user_id, word_id, bank_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).bind(alice.body.user.id, bank.wordIds[i], bank.bankId, i === 0 ? 'known' : 'learning', NOW, NOW).run();
    }
    await env.DB.prepare(
      'INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(alice.body.user.id, bank.bankId, 'learn', 'completed', 'completed', '2026-03-01', 'Asia/Shanghai', NOW, NOW).run();

    const list = await request('/api/admin/users', { cookie: admin.cookie });
    expect(list.status).toBe(200);
    const listBody = await list.json() as any;
    expect(listBody.total).toBe(3);
    expect(listBody.summary).toEqual({ totalUsers: 3, admins: 1, disabledUsers: 0 });
    const aliceRow = listBody.users.find((u: { id: number }) => u.id === alice.body.user.id);
    expect(aliceRow).toMatchObject({
      username: 'alice', role: 'user', disabled: false, learnedCount: 2, knownCount: 1, learningCount: 2, studySessionCount: 1,
    });
    expect(aliceRow.createdAt).toBeTruthy();
    expect(aliceRow.lastLoginAt).toBeTruthy();
    expect(listBody.users[0].username).toBe('admin');
    expect(listBody.filters).toEqual({ q: '', role: '', status: '' });

    const search = await request('/api/admin/users?q=bob', { cookie: admin.cookie });
    expect((await search.json() as any).users.map((u: { username: string }) => u.username)).toEqual(['bobby']);
    const admins = await request('/api/admin/users?role=admin', { cookie: admin.cookie });
    expect((await admins.json() as any).users.map((u: { username: string }) => u.username)).toEqual(['admin']);
    const disabled = await request('/api/admin/users?status=disabled', { cookie: admin.cookie });
    expect((await disabled.json() as any).users).toEqual([]);

    const page2 = await request('/api/admin/users?limit=1&page=2', { cookie: admin.cookie });
    const page2Body = await page2.json() as any;
    expect(page2Body.total).toBe(3);
    expect(page2Body.totalPages).toBe(3);
    expect(page2Body.page).toBe(2);
    expect(page2Body.limit).toBe(1);
    expect(page2Body.users.map((u: { username: string }) => u.username)).toEqual(['alice']);

    const detail = await request('/api/admin/users/' + alice.body.user.id, { cookie: admin.cookie });
    expect(detail.status).toBe(200);
    expect((await detail.json() as any).user).toMatchObject({ username: 'alice', learnedCount: 2, knownCount: 1, learningCount: 2 });
    const missing = await request('/api/admin/users/999999', { cookie: admin.cookie });
    expect(missing.status).toBe(404);
    expect((await missing.json() as any).error.code).toBe('USER_NOT_FOUND');
    const invalid = await request('/api/admin/users/abc', { cookie: admin.cookie });
    expect(invalid.status).toBe(404);
    expect((await invalid.json() as any).error.code).toBe('USER_NOT_FOUND');

    const overview = await request('/api/admin/overview', { cookie: admin.cookie });
    const overviewBody = await overview.json() as any;
    expect(overviewBody.learning).toMatchObject({ learnedWords: 2, studySessions: 1 });
    expect(overviewBody.users).toMatchObject({ total: 3, admins: 1, enabledAdmins: 1, disabled: 0 });
    expect(overviewBody.banks).toMatchObject({ official: 1, custom: 0 });
  });

  it('creates, edits, resets passwords, disables/enables, force-logs-out and deletes accounts with audit rows', async () => {
    await seedBank({ slug: 'a', wordCount: 1 });
    const admin = await makeAdmin('root');
    await clearAudit();
    const patch = async (path: string, body: unknown, method = 'PATCH') => await request(path, { method, cookie: admin.cookie, body });

    const create = await patch('/api/admin/users', { username: 'dave', password: 'password123', timezone: 'UTC', role: 'user' }, 'POST');
    expect(create.status).toBe(201);
    const created = await create.json() as any;
    expect(created.user).toMatchObject({ username: 'dave', role: 'user', disabled: false, timezone: 'UTC' });
    const daveId = created.user.id;
    const daveLogin = await request('/api/auth/login', { body: { username: 'dave', password: 'password123' } });
    expect(daveLogin.status).toBe(200);
    const daveCookie = cookieOf(daveLogin);

    const dup = await patch('/api/admin/users', { username: 'DAVE', password: 'password123' }, 'POST');
    expect(dup.status).toBe(400);
    expect((await dup.json() as any).error.code).toBe('VALIDATION_ERROR');
    const badTz = await patch('/api/admin/users', { username: 'eve', password: 'password123', timezone: 'Mars/Olympus' }, 'POST');
    expect(badTz.status).toBe(400);
    expect((await badTz.json() as any).error.code).toBe('INVALID_TIMEZONE');
    const shortPw = await patch('/api/admin/users', { username: 'eve', password: 'short' }, 'POST');
    expect(shortPw.status).toBe(400);

    const edit = await patch('/api/admin/users/' + daveId, { username: 'david', timezone: 'Asia/Tokyo', role: 'admin' });
    expect(edit.status).toBe(200);
    expect((await edit.json() as any).user).toMatchObject({ username: 'david', timezone: 'Asia/Tokyo', role: 'admin' });
    expect((await request('/api/admin/users', { cookie: daveCookie })).status).toBe(200);

    // Reset another user's password: existing sessions are revoked and the old password stops working.
    const reset = await patch('/api/admin/users/' + daveId + '/reset-password', { password: 'newpass123' }, 'POST');
    expect(reset.status).toBe(200);
    const resetBody = await reset.json() as any;
    expect(resetBody.revokedSessions).toBeGreaterThanOrEqual(1);
    expect((await request('/api/auth/me', { cookie: daveCookie })).status).toBe(401);
    const oldPw = await request('/api/auth/login', { body: { username: 'david', password: 'password123' } });
    expect(oldPw.status).toBe(401);
    const newLogin = await request('/api/auth/login', { body: { username: 'david', password: 'newpass123' } });
    expect(newLogin.status).toBe(200);
    const newCookie = cookieOf(newLogin);

    // Disable revokes sessions and blocks both login endpoints.
    const disable = await patch('/api/admin/users/' + daveId, { disabled: true });
    expect(disable.status).toBe(200);
    expect((await disable.json() as any).user.disabled).toBe(true);
    expect((await request('/api/auth/me', { cookie: newCookie })).status).toBe(401);
    const disabledLogin = await request('/api/auth/login', { body: { username: 'david', password: 'newpass123' } });
    expect(disabledLogin.status).toBe(403);
    expect((await disabledLogin.json() as any).error.code).toBe('ACCOUNT_DISABLED');
    const disabledAdminLogin = await request('/api/admin/login', { body: { username: 'david', password: 'newpass123' } });
    expect(disabledAdminLogin.status).toBe(403);
    expect((await disabledAdminLogin.json() as any).error.code).toBe('ACCOUNT_DISABLED');

    const enable = await patch('/api/admin/users/' + daveId, { disabled: false });
    expect(enable.status).toBe(200);
    expect((await enable.json() as any).user.disabled).toBe(false);
    const loginAgain = await request('/api/auth/login', { body: { username: 'david', password: 'newpass123' } });
    expect(loginAgain.status).toBe(200);

    // Force logout removes active sessions, including the freshly created one.
    const force = await patch('/api/admin/users/' + daveId + '/logout', {}, 'POST');
    expect(force.status).toBe(200);
    expect((await force.json() as any).revokedSessions).toBeGreaterThanOrEqual(1);
    expect((await request('/api/auth/me', { cookie: cookieOf(loginAgain) })).status).toBe(401);

    // Reset the current admin's own password: the current session survives.
    const selfReset = await patch('/api/admin/users/' + admin.userId + '/reset-password', { password: 'rootnew123' }, 'POST');
    expect(selfReset.status).toBe(200);
    expect((await request('/api/auth/me', { cookie: admin.cookie })).status).toBe(200);

    // Self-protection: cannot demote, disable, force-logout or delete the current admin.
    for (const body of [{ role: 'user' }, { disabled: true }]) {
      const res = await patch('/api/admin/users/' + admin.userId, body);
      expect(res.status).toBe(409);
      expect((await res.json() as any).error.code).toBe('SELF_PROTECTED');
    }
    const selfLogout = await patch('/api/admin/users/' + admin.userId + '/logout', {}, 'POST');
    expect(selfLogout.status).toBe(409);
    const selfDelete = await request('/api/admin/users/' + admin.userId, { method: 'DELETE', cookie: admin.cookie });
    expect(selfDelete.status).toBe(409);
    expect((await selfDelete.json() as any).error.code).toBe('SELF_PROTECTED');

    const del = await request('/api/admin/users/' + daveId, { method: 'DELETE', cookie: admin.cookie });
    expect(del.status).toBe(200);
    expect((await request('/api/admin/users/' + daveId, { cookie: admin.cookie })).status).toBe(404);
    const goneLogin = await request('/api/auth/login', { body: { username: 'david', password: 'newpass123' } });
    expect(goneLogin.status).toBe(401);

    const rows = await auditRows();
    const actions = (action: string) => rows.filter((row) => row.action === action);
    expect(actions('user.create')).toHaveLength(1);
    expect(actions('user.create')[0]).toMatchObject({ operator_user_id: admin.userId, target_type: 'user', target_id: String(daveId), result: 'success' });
    expect(actions('user.update').length).toBeGreaterThanOrEqual(3);
    expect(actions('user.update').every((row) => row.operator_user_id === admin.userId && row.target_id === String(daveId) && row.target_type === 'user')).toBe(true);
    expect(actions('user.reset_password')).toHaveLength(2);
    expect(actions('user.reset_password').map((row) => row.target_id).sort()).toEqual([String(admin.userId), String(daveId)].sort());
    expect(actions('user.force_logout')).toHaveLength(1);
    expect(actions('user.force_logout')[0]).toMatchObject({ operator_user_id: admin.userId, target_id: String(daveId), result: 'success' });
    expect(actions('user.delete')).toHaveLength(1);
    expect(actions('user.delete')[0]).toMatchObject({ operator_user_id: admin.userId, target_id: String(daveId), result: 'success' });
    for (const row of rows) {
      expect(row.created_at).toBeTruthy();
      expect(['success', 'failure']).toContain(row.result);
    }
    const serialized = JSON.stringify(rows);
    for (const secret of ['password123', 'newpass123', 'rootnew123', 'ee_session', 'admin_audit']) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('rejects account management from normal users without writing audit rows', async () => {
    await seedBank({ slug: 'a', wordCount: 1 });
    const normal = await registerUser('alice');
    const victim = await registerUser('bob');
    const victimId = victim.body.user.id;
    const attempts = [
      request('/api/admin/users', { cookie: normal.cookie }),
      request('/api/admin/users/' + victimId, { cookie: normal.cookie }),
      request('/api/admin/overview', { cookie: normal.cookie }),
      request('/api/admin/site', { cookie: normal.cookie }),
      request('/api/admin/settings', { cookie: normal.cookie }),
      request('/api/admin/users', { method: 'POST', cookie: normal.cookie, body: { username: 'eve', password: 'password123' } }),
      request('/api/admin/users/' + victimId, { method: 'PATCH', cookie: normal.cookie, body: { disabled: true } }),
      request('/api/admin/users/' + victimId + '/reset-password', { method: 'POST', cookie: normal.cookie, body: { password: 'password123' } }),
      request('/api/admin/users/' + victimId + '/logout', { method: 'POST', cookie: normal.cookie, body: {} }),
      request('/api/admin/users/' + victimId, { method: 'DELETE', cookie: normal.cookie }),
      request('/api/admin/settings', { method: 'PATCH', cookie: normal.cookie, body: { maintenanceMode: true } }),
    ];
    for (const pending of attempts) {
      const res = await pending;
      expect(res.status).toBe(403);
      expect((await res.json() as any).error.code).toBe('ADMIN_REQUIRED');
    }
    expect((await auditRows()).length).toBe(0);
  });
});

describe('last enabled admin protection', () => {
  it('prevents two admins from concurrently demoting each other', async () => {
    const adminA = await promote('admin_a', 'secret1234');
    const adminB = await promote('admin_b', 'secret1234');
    const [resA, resB] = await Promise.all([
      request('/api/admin/users/' + adminB.userId, { method: 'PATCH', cookie: adminA.cookie, body: { role: 'user' } }),
      request('/api/admin/users/' + adminA.userId, { method: 'PATCH', cookie: adminB.cookie, body: { role: 'user' } }),
    ]);
    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const failed = resA.status === 409 ? resA : resB;
    expect((await failed.json() as any).error.code).toBe('LAST_ADMIN_REQUIRED');
    const remaining = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND disabled_at IS NULL").first<{ c: number }>();
    expect(Number(remaining?.c)).toBe(1);
    // The surviving admin can still use the admin API.
    const winnerCookie = resA.status === 200 ? adminA.cookie : adminB.cookie;
    expect((await request('/api/admin/users', { cookie: winnerCookie })).status).toBe(200);
  });

  it('keeps the last admin through self-protection after the other admin is demoted', async () => {
    const root = await makeAdmin('root');
    const second = await promote('second', 'secret1234');
    const demote = await request('/api/admin/users/' + second.userId, { method: 'PATCH', cookie: root.cookie, body: { role: 'user' } });
    expect(demote.status).toBe(200);
    expect((await request('/api/admin/users', { cookie: second.cookie })).status).toBe(403);

    const selfDemote = await request('/api/admin/users/' + root.userId, { method: 'PATCH', cookie: root.cookie, body: { role: 'user' } });
    expect(selfDemote.status).toBe(409);
    expect((await selfDemote.json() as any).error.code).toBe('SELF_PROTECTED');
    const selfDisable = await request('/api/admin/users/' + root.userId, { method: 'PATCH', cookie: root.cookie, body: { disabled: true } });
    expect(selfDisable.status).toBe(409);
    const selfDelete = await request('/api/admin/users/' + root.userId, { method: 'DELETE', cookie: root.cookie });
    expect(selfDelete.status).toBe(409);
    const remaining = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND disabled_at IS NULL").first<{ c: number }>();
    expect(Number(remaining?.c)).toBe(1);
  });
});
