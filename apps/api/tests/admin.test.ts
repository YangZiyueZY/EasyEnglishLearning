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

async function makeAdmin(h: Harness, username = 'root', password = 'secret1234'): Promise<{ cookie: string; userId: number }> {
  const reg = await registerUser(h, username, password);
  h.db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(reg.userId);
  const login = await call(h, 'POST', '/api/admin/login', { body: { username, password } });
  expect(login.status).toBe(200);
  return { cookie: login.cookie, userId: reg.userId };
}

describe('admin auth and overview', () => {
  it('separates admin login from normal login and guards every admin API', async () => {
    const h = await setup();
    seedBank(h, { slug: 'a', words: makeWords(2) });
    const normal = await registerUser(h, 'alice');
    const admin = await makeAdmin(h, 'boss');

    const anon = await call(h, 'GET', '/api/admin/users');
    expect(anon.status).toBe(401);
    const denied = await authed(h, normal.cookie).get('/api/admin/users');
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('ADMIN_REQUIRED');

    const normalAdminLogin = await call(h, 'POST', '/api/admin/login', {
      body: { username: 'alice', password: 'secret1234' },
    });
    expect(normalAdminLogin.status).toBe(403);
    expect(normalAdminLogin.body.error.code).toBe('ADMIN_REQUIRED');

    const badPassword = await call(h, 'POST', '/api/admin/login', {
      body: { username: 'boss', password: 'wrong-password' },
    });
    expect(badPassword.status).toBe(401);
    expect(badPassword.body.error.code).toBe('INVALID_CREDENTIALS');

    const me = await authed(h, admin.cookie).get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.user.role).toBe('admin');

    const overview = await authed(h, admin.cookie).get('/api/admin/overview');
    expect(overview.status).toBe(200);
    expect(overview.body.users.total).toBe(2);
    expect(overview.body.users.admins).toBe(1);
    expect(overview.body.users.enabledAdmins).toBe(1);
    expect(overview.body.banks.official).toBe(1);
    expect(overview.body.recentUsers.length).toBe(2);
    expect(overview.body.site.siteName).toBe('易学英语');
    expect(overview.body.site.maintenanceMode).toBe(false);
  });
});

describe('admin account management', () => {
  it('lists, searches, filters and aggregates learning overview', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'stats', words: makeWords(5) });
    const admin = await makeAdmin(h, 'admin');
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bobby');
    const now = h.now.toISOString();
    for (let i = 0; i < 3; i += 1) {
      h.db.prepare(
        'INSERT INTO user_words (user_id, word_id, bank_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(alice.userId, bank.wordIds[i], bank.bankId, i === 0 ? 'known' : 'learning', now, now);
    }
    h.db.prepare(
      'INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(alice.userId, bank.bankId, 'learn', 'completed', 'completed', '2026-03-01', 'Asia/Shanghai', now, now);

    const list = await authed(h, admin.cookie).get('/api/admin/users');
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(3);
    expect(list.body.summary).toEqual({ totalUsers: 3, admins: 1, disabledUsers: 0 });
    const aliceRow = list.body.users.find((u: { id: number }) => u.id === alice.userId);
    expect(aliceRow).toMatchObject({
      username: 'alice', role: 'user', disabled: false, learnedCount: 2, knownCount: 1, learningCount: 2, studySessionCount: 1,
    });
    expect(aliceRow.createdAt).toBeTruthy();
    expect(aliceRow.lastLoginAt).toBeTruthy();

    const search = await authed(h, admin.cookie).get('/api/admin/users?q=bob');
    expect(search.body.users.map((u: { username: string }) => u.username)).toEqual(['bobby']);
    const admins = await authed(h, admin.cookie).get('/api/admin/users?role=admin');
    expect(admins.body.users.map((u: { username: string }) => u.username)).toEqual(['admin']);
    const disabled = await authed(h, admin.cookie).get('/api/admin/users?status=disabled');
    expect(disabled.body.users).toEqual([]);
    // role=admin users sort before normal users
    expect(list.body.users[0].username).toBe('admin');
    expect(bob.body.user.role).toBe('user');
  });

  it('creates, edits, resets passwords, disables/enables, force-logs-out and deletes accounts', async () => {
    const h = await setup();
    seedBank(h, { slug: 'a', words: makeWords(1) });
    const admin = await makeAdmin(h, 'root');
    const api = authed(h, admin.cookie);

    const create = await api.post('/api/admin/users', {
      username: 'dave', password: 'password123', timezone: 'UTC', role: 'user',
    });
    expect(create.status).toBe(201);
    expect(create.body.user).toMatchObject({ username: 'dave', role: 'user', disabled: false, timezone: 'UTC' });
    const daveId = create.body.user.id;
    const daveLogin = await call(h, 'POST', '/api/auth/login', { body: { username: 'dave', password: 'password123' } });
    expect(daveLogin.status).toBe(200);
    const daveCookie = daveLogin.cookie;

    const dup = await api.post('/api/admin/users', { username: 'DAVE', password: 'password123' });
    expect(dup.status).toBe(400);
    expect(dup.body.error.code).toBe('VALIDATION_ERROR');
    const badTz = await api.post('/api/admin/users', { username: 'eve', password: 'password123', timezone: 'Mars/Olympus' });
    expect(badTz.status).toBe(400);
    expect(badTz.body.error.code).toBe('INVALID_TIMEZONE');
    const shortPw = await api.post('/api/admin/users', { username: 'eve', password: 'short' });
    expect(shortPw.status).toBe(400);

    const edit = await api.patch('/api/admin/users/' + daveId, {
      username: 'david', timezone: 'Asia/Tokyo', role: 'admin',
    });
    expect(edit.status).toBe(200);
    expect(edit.body.user).toMatchObject({ username: 'david', timezone: 'Asia/Tokyo', role: 'admin' });
    expect((await authed(h, daveCookie).get('/api/admin/users')).status).toBe(200);

    // Reset another user's password: existing sessions are revoked, new password works.
    const reset = await api.post('/api/admin/users/' + daveId + '/reset-password', { password: 'newpass123' });
    expect(reset.status).toBe(200);
    expect(reset.body.revokedSessions).toBeGreaterThanOrEqual(1);
    expect((await authed(h, daveCookie).get('/api/auth/me')).status).toBe(401);
    const oldPw = await call(h, 'POST', '/api/auth/login', { body: { username: 'david', password: 'password123' } });
    expect(oldPw.status).toBe(401);
    const newLogin = await call(h, 'POST', '/api/auth/login', { body: { username: 'david', password: 'newpass123' } });
    expect(newLogin.status).toBe(200);
    const newCookie = newLogin.cookie;

    // Disable revokes sessions and blocks login.
    const disable = await api.patch('/api/admin/users/' + daveId, { disabled: true });
    expect(disable.status).toBe(200);
    expect(disable.body.user.disabled).toBe(true);
    expect((await authed(h, newCookie).get('/api/auth/me')).status).toBe(401);
    const disabledLogin = await call(h, 'POST', '/api/auth/login', { body: { username: 'david', password: 'newpass123' } });
    expect(disabledLogin.status).toBe(403);
    expect(disabledLogin.body.error.code).toBe('ACCOUNT_DISABLED');
    const disabledAdminLogin = await call(h, 'POST', '/api/admin/login', { body: { username: 'david', password: 'newpass123' } });
    expect(disabledAdminLogin.status).toBe(403);
    expect(disabledAdminLogin.body.error.code).toBe('ACCOUNT_DISABLED');

    const enable = await api.patch('/api/admin/users/' + daveId, { disabled: false });
    expect(enable.status).toBe(200);
    expect(enable.body.user.disabled).toBe(false);
    const loginAgain = await call(h, 'POST', '/api/auth/login', { body: { username: 'david', password: 'newpass123' } });
    expect(loginAgain.status).toBe(200);

    // Force logout removes active sessions.
    const force = await api.post('/api/admin/users/' + daveId + '/logout', {});
    expect(force.status).toBe(200);
    expect(force.body.revokedSessions).toBeGreaterThanOrEqual(1);
    expect((await authed(h, loginAgain.cookie).get('/api/auth/me')).status).toBe(401);

    // Reset own password keeps the current admin session.
    const selfReset = await api.post('/api/admin/users/' + admin.userId + '/reset-password', { password: 'rootnew123' });
    expect(selfReset.status).toBe(200);
    expect((await api.get('/api/auth/me')).status).toBe(200);

    // Self-protection.
    for (const patch of [{ role: 'user' }, { disabled: true }]) {
      const res = await api.patch('/api/admin/users/' + admin.userId, patch);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SELF_PROTECTED');
    }
    const selfLogout = await api.post('/api/admin/users/' + admin.userId + '/logout', {});
    expect(selfLogout.status).toBe(409);
    const selfDelete = await call(h, 'DELETE', '/api/admin/users/' + admin.userId, { cookie: admin.cookie });
    expect(selfDelete.status).toBe(409);

    const del = await call(h, 'DELETE', '/api/admin/users/' + daveId, { cookie: admin.cookie });
    expect(del.status).toBe(200);
    expect((await call(h, 'GET', '/api/admin/users/' + daveId, { cookie: admin.cookie })).status).toBe(404);
    const goneLogin = await call(h, 'POST', '/api/auth/login', { body: { username: 'david', password: 'newpass123' } });
    expect(goneLogin.status).toBe(401);
  });

  it('rejects account management from normal users', async () => {
    const h = await setup();
    seedBank(h, { slug: 'a', words: makeWords(1) });
    const normal = await registerUser(h, 'alice');
    const victim = await registerUser(h, 'bob');
    const api = authed(h, normal.cookie);
    for (const req of [
      api.get('/api/admin/users'),
      api.post('/api/admin/users', { username: 'eve', password: 'password123' }),
      api.patch('/api/admin/users/' + victim.userId, { disabled: true }),
      api.post('/api/admin/users/' + victim.userId + '/reset-password', { password: 'password123' }),
      api.post('/api/admin/users/' + victim.userId + '/logout', {}),
      api.get('/api/admin/settings'),
      api.patch('/api/admin/settings', { maintenanceMode: true }),
      api.get('/api/admin/overview'),
    ]) {
      const res = await req;
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADMIN_REQUIRED');
    }
  });
});

describe('site settings and enforcement', () => {
  it('updates site settings, public site payload, registration/invite/defaults and feature flags', async () => {
    const h = await setup();
    seedBank(h, { slug: 'a', words: makeWords(1) });
    const admin = await makeAdmin(h, 'root');
    const api = authed(h, admin.cookie);

    const initial = await api.get('/api/admin/settings');
    expect(initial.status).toBe(200);
    expect(initial.body.settings).toMatchObject({
      siteName: '易学英语', registrationEnabled: true, inviteCode: '', maintenanceMode: false, defaultTheme: 'light', defaultTimezone: 'Asia/Shanghai', customBanksEnabled: true, aiImageEnabled: true,
    });

    const invalid = await api.patch('/api/admin/settings', { defaultTimezone: 'Not/AZone' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('INVALID_TIMEZONE');
    const emptyName = await api.patch('/api/admin/settings', { siteName: '   ' });
    expect(emptyName.status).toBe(400);

    const updated = await api.patch('/api/admin/settings', {
      siteName: '测试学堂', siteSubtitle: '副标题', announcement: '今晚维护', registrationEnabled: false,
      inviteCode: 'sesame', defaultTheme: 'dark', defaultTimezone: 'UTC', customBanksEnabled: false, aiImageEnabled: false,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.settings).toMatchObject({
      siteName: '测试学堂', siteSubtitle: '副标题', announcement: '今晚维护', registrationEnabled: false,
      inviteCode: 'sesame', defaultTheme: 'dark', defaultTimezone: 'UTC', customBanksEnabled: false, aiImageEnabled: false,
    });

    const site = await call(h, 'GET', '/api/site');
    expect(site.status).toBe(200);
    expect(site.body.site).toMatchObject({
      siteName: '测试学堂', siteSubtitle: '副标题', announcement: '今晚维护', registrationOpen: false, inviteRequired: true, maintenanceMode: false, 
      features: { customBanks: false, aiImageRecognition: false },
    });
    expect(site.body.site.inviteCode).toBeUndefined();

    // Registration closed for new users.
    const closed = await call(h, 'POST', '/api/auth/register', { body: { username: 'newbie', password: 'password123', inviteCode: 'sesame' } });
    expect(closed.status).toBe(403);
    expect(closed.body.error.code).toBe('REGISTRATION_CLOSED');

    // Reopen registration, keep invite; black-box custom banks before registration.
    await api.patch('/api/admin/settings', { registrationEnabled: true });
    const noInvite = await call(h, 'POST', '/api/auth/register', { body: { username: 'newbie', password: 'password123' } });
    expect(noInvite.status).toBe(403);
    expect(noInvite.body.error.code).toBe('INVITE_CODE_INVALID');
    const ok = await call(h, 'POST', '/api/auth/register', { body: { username: 'newbie', password: 'password123', inviteCode: 'sesame' } });
    expect(ok.status).toBe(200);
    expect(ok.body.user).toMatchObject({ username: 'newbie', timezone: 'UTC', role: 'user' });
    expect(ok.body.settings.theme).toBe('dark');

    const custom = await authed(h, ok.cookie).post('/api/custom-banks', { title: '我的词库' });
    expect(custom.status).toBe(403);
    expect(custom.body.error.code).toBe('FEATURE_DISABLED');

    // Admin-created users inherit defaults too.
    const created = await api.post('/api/admin/users', { username: 'defaulted', password: 'password123' });
    expect(created.status).toBe(201);
    expect(created.body.user).toMatchObject({ timezone: 'UTC' });
    const createdLogin = await call(h, 'POST', '/api/auth/login', { body: { username: 'defaulted', password: 'password123' } });
    expect(createdLogin.body.settings.theme).toBe('dark');
  });

  it('blocks non-admin access during maintenance while admins keep working; normal login/register are closed', async () => {
    const h = await setup();
    const bank = seedBank(h, { slug: 'a', words: makeWords(2) });
    const admin = await makeAdmin(h, 'root');
    const normal = await registerUser(h, 'alice');
    const api = authed(h, admin.cookie);

    const on = await api.patch('/api/admin/settings', { maintenanceMode: true });
    expect(on.status).toBe(200);
    const site = await call(h, 'GET', '/api/site');
    expect(site.body.site.maintenanceMode).toBe(true);
    expect(site.body.site.registrationOpen).toBe(false);

    const normalMe = await authed(h, normal.cookie).get('/api/auth/me');
    expect(normalMe.status).toBe(503);
    expect(normalMe.body.error.code).toBe('MAINTENANCE_MODE');
    const normalBank = await authed(h, normal.cookie).get('/api/banks/' + bank.bankId + '/home');
    expect(normalBank.status).toBe(503);
    const anonBank = await call(h, 'GET', '/api/banks/' + bank.bankId + '/home');
    expect(anonBank.status).toBe(503);
    const normalLogin = await call(h, 'POST', '/api/auth/login', { body: { username: 'alice', password: 'secret1234' } });
    expect(normalLogin.status).toBe(503);
    expect(normalLogin.body.error.code).toBe('MAINTENANCE_MODE');
    const register = await call(h, 'POST', '/api/auth/register', { body: { username: 'newbie', password: 'password123' } });
    expect(register.status).toBe(503);
    expect(register.body.error.code).toBe('MAINTENANCE_MODE');

    // Admin main-site + admin APIs + admin login still work.
    expect((await authed(h, admin.cookie).get('/api/auth/me')).status).toBe(200);
    expect((await authed(h, admin.cookie).get('/api/admin/users')).status).toBe(200);
    const adminLogin = await call(h, 'POST', '/api/admin/login', { body: { username: 'root', password: 'secret1234' } });
    expect(adminLogin.status).toBe(200);
    const adminNormalLogin = await call(h, 'POST', '/api/auth/login', { body: { username: 'root', password: 'secret1234' } });
    expect(adminNormalLogin.status).toBe(200);

    await api.patch('/api/admin/settings', { maintenanceMode: false });
    expect((await authed(h, normal.cookie).get('/api/auth/me')).status).toBe(200);
    expect((await call(h, 'POST', '/api/auth/login', { body: { username: 'alice', password: 'secret1234' } })).status).toBe(200);
  });
});
