import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { request, resetDatabase, registerUser } from './helpers.ts';

const NOW = '2026-01-01T00:00:00.000Z';

async function seedBank(slug = 'official', wordCount = 1): Promise<number> {
  const res = await env.DB.prepare(
    "INSERT INTO banks (slug, title, description, sort_order, kind, created_at) VALUES (?, ?, '', 0, 'official', ?)",
  ).bind(slug, slug, NOW).run();
  const bankId = Number(res.meta.last_row_id);
  for (let i = 0; i < wordCount; i += 1) {
    await env.DB.prepare(
      'INSERT INTO words (bank_id, rank, headword, normalized, meaning_zh, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(bankId, i + 1, `w${i + 1}`, `w${i + 1}`, '释义', NOW).run();
  }
  return bankId;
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

beforeEach(async () => {
  await resetDatabase();
});

describe('public site payload', () => {
  it('returns the default site metadata without authentication and never exposes the invite code', async () => {
    const res = await request('/api/site');
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as any;
    expect(body.site).toMatchObject({
      siteName: '易学英语',
      siteSubtitle: '单词背诵系统',
      announcement: '',
      registrationOpen: true,
      inviteRequired: false,
      maintenanceMode: false,
      defaultTheme: 'light',
      features: { customBanks: true, aiImageRecognition: true },
    });
    expect(body.site.updatedAt).toBeTruthy();
    expect(body.site.inviteCode).toBeUndefined();
    expect(text).not.toContain('inviteCode');
  });
});

describe('admin site settings', () => {
  it('validates and updates settings, then drives registration, invite, defaults and feature flags', async () => {
    const bankId = await seedBank('official', 1);
    const admin = await makeAdmin('root');
    const api = async (path: string, method = 'GET', body?: unknown) => await request(path, { method, cookie: admin.cookie, body });

    const initial = await api('/api/admin/settings');
    expect(initial.status).toBe(200);
    expect((await initial.json() as any).settings).toMatchObject({
      siteName: '易学英语', registrationEnabled: true, inviteCode: '', maintenanceMode: false,
      defaultTheme: 'light', defaultTimezone: 'Asia/Shanghai', customBanksEnabled: true, aiImageEnabled: true,
    });

    const invalidTz = await api('/api/admin/settings', 'PATCH', { defaultTimezone: 'Not/AZone' });
    expect(invalidTz.status).toBe(400);
    expect((await invalidTz.json() as any).error.code).toBe('INVALID_TIMEZONE');
    const emptyName = await api('/api/admin/settings', 'PATCH', { siteName: '   ' });
    expect(emptyName.status).toBe(400);
    const unknownField = await api('/api/admin/settings', 'PATCH', { nope: true });
    expect(unknownField.status).toBe(400);

    const updated = await api('/api/admin/settings', 'PATCH', {
      siteName: '测试学堂', siteSubtitle: '副标题', announcement: '今晚维护', registrationEnabled: false,
      inviteCode: 'sesame', defaultTheme: 'dark', defaultTimezone: 'UTC', customBanksEnabled: false, aiImageEnabled: false,
    });
    expect(updated.status).toBe(200);
    const updatedSettings = (await updated.json() as any).settings;
    expect(updatedSettings).toMatchObject({
      siteName: '测试学堂', siteSubtitle: '副标题', announcement: '今晚维护', registrationEnabled: false,
      inviteCode: 'sesame', maintenanceMode: false, defaultTheme: 'dark', defaultTimezone: 'UTC',
      customBanksEnabled: false, aiImageEnabled: false,
    });
    expect(updatedSettings.updatedAt).toBeTruthy();

    // Admin settings remain visible to admins, but the public payload strips the invite code.
    const adminSettings = await api('/api/admin/settings');
    expect((await adminSettings.json() as any).settings.inviteCode).toBe('sesame');
    const publicRes = await request('/api/site');
    const publicText = await publicRes.text();
    const publicBody = JSON.parse(publicText) as any;
    expect(publicBody.site).toMatchObject({
      siteName: '测试学堂', siteSubtitle: '副标题', announcement: '今晚维护',
      registrationOpen: false, inviteRequired: true, maintenanceMode: false, defaultTheme: 'dark',
      features: { customBanks: false, aiImageRecognition: false },
    });
    expect(publicBody.site.inviteCode).toBeUndefined();
    expect(publicText).not.toContain('sesame');
    const adminSite = await api('/api/admin/site');
    expect(adminSite.status).toBe(200);
    expect((await adminSite.json() as any).site).toEqual(publicBody.site);

    // Audit the settings write without recording the invite code.
    const audit = await env.DB.prepare('SELECT * FROM admin_audit_log ORDER BY id').all();
    const rows = audit.results as Array<Record<string, unknown>>;
    const settingsRows = rows.filter((row) => row.action === 'site_settings.update');
    expect(settingsRows.length).toBeGreaterThanOrEqual(1);
    expect(settingsRows[0]).toMatchObject({
      operator_user_id: admin.userId, target_type: 'site_settings', target_id: '1', result: 'success',
    });
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain('sesame');
    expect(serialized).not.toContain('secret1234');

    // Registration is closed while disabled, even with the right invite code.
    const closed = await request('/api/auth/register', { body: { username: 'newbie', password: 'password123', inviteCode: 'sesame' } });
    expect(closed.status).toBe(403);
    expect((await closed.json() as any).error.code).toBe('REGISTRATION_CLOSED');

    // Reopen registration but keep the invite code.
    expect((await api('/api/admin/settings', 'PATCH', { registrationEnabled: true })).status).toBe(200);
    const noInvite = await request('/api/auth/register', { body: { username: 'newbie', password: 'password123' } });
    expect(noInvite.status).toBe(403);
    expect((await noInvite.json() as any).error.code).toBe('INVITE_CODE_INVALID');
    const registered = await request('/api/auth/register', {
      body: { username: 'newbie', password: 'password123', inviteCode: 'sesame' },
    });
    expect(registered.status).toBe(200);
    const newbie = await registered.json() as any;
    expect(newbie.user).toMatchObject({ username: 'newbie', timezone: 'UTC', role: 'user' });
    expect(newbie.settings).toMatchObject({ theme: 'dark', currentBankId: bankId });
    const newbieCookie = cookieOf(registered);

    // The custom-bank feature gate is enforced before the route runs.
    const custom = await request('/api/custom-banks', { method: 'POST', cookie: newbieCookie, body: { title: '我的词库' } });
    expect(custom.status).toBe(403);
    expect((await custom.json() as any).error.code).toBe('FEATURE_DISABLED');

    // Admin-created users inherit the default timezone and theme and the first accessible bank.
    const created = await api('/api/admin/users', 'POST', { username: 'defaulted', password: 'password123' });
    expect(created.status).toBe(201);
    expect((await created.json() as any).user).toMatchObject({ timezone: 'UTC', role: 'user' });
    const createdLogin = await request('/api/auth/login', { body: { username: 'defaulted', password: 'password123' } });
    expect(createdLogin.status).toBe(200);
    expect((await createdLogin.json() as any).settings).toMatchObject({ theme: 'dark', currentBankId: bankId });
  });

  it('requires admin role for all site settings endpoints', async () => {
    await seedBank();
    const normal = await registerUser('alice');
    for (const [path, method, body] of [
      ['/api/admin/settings', 'GET', undefined],
      ['/api/admin/settings', 'PATCH', { maintenanceMode: true }],
      ['/api/admin/site', 'GET', undefined],
    ] as Array<[string, string, unknown]>) {
      const res = await request(path, { method, cookie: normal.cookie, body });
      expect(res.status).toBe(403);
      expect((await res.json() as any).error.code).toBe('ADMIN_REQUIRED');
    }
  });

  it('merges concurrent PATCH requests for different fields and returns the full row', async () => {
    await seedBank();
    const admin = await makeAdmin('root');
    const patch = (body: unknown) => request('/api/admin/settings', { method: 'PATCH', cookie: admin.cookie, body });
    const responses = await Promise.all([
      patch({ siteName: '并发学堂' }),
      patch({ siteSubtitle: '并发副标题' }),
      patch({ announcement: '并发公告' }),
      patch({ defaultTheme: 'dark' }),
    ]);
    for (const res of responses) {
      expect(res.status).toBe(200);
      const settings = ((await res.json()) as any).settings;
      expect(Object.keys(settings).sort()).toEqual([
        'aiImageEnabled', 'announcement', 'customBanksEnabled', 'defaultTheme', 'defaultTimezone',
        'inviteCode', 'maintenanceMode', 'registrationEnabled', 'siteName', 'siteSubtitle', 'updatedAt',
      ]);
    }
    const final = await request('/api/admin/settings', { cookie: admin.cookie });
    expect(final.status).toBe(200);
    expect(((await final.json()) as any).settings).toMatchObject({
      siteName: '并发学堂', siteSubtitle: '并发副标题', announcement: '并发公告', defaultTheme: 'dark',
      // Fields not named by any patch keep their previous values.
      registrationEnabled: true, inviteCode: '', maintenanceMode: false,
      defaultTimezone: 'Asia/Shanghai', customBanksEnabled: true, aiImageEnabled: true,
    });
  });
});

describe('maintenance mode enforcement', () => {
  it('blocks non-admin access while admins keep working, and restores access when disabled', async () => {
    const bankId = await seedBank('a', 2);
    const admin = await makeAdmin('root');
    const normal = await registerUser('alice', 'secret1234');
    const api = async (path: string, method = 'GET', body?: unknown) => await request(path, { method, cookie: admin.cookie, body });

    const on = await api('/api/admin/settings', 'PATCH', { maintenanceMode: true });
    expect(on.status).toBe(200);
    const site = await request('/api/site');
    const siteBody = await site.json() as any;
    expect(siteBody.site.maintenanceMode).toBe(true);
    expect(siteBody.site.registrationOpen).toBe(false);

    // Health, site and logout remain reachable; auth/me and other APIs do not.
    expect((await request('/api/health')).status).toBe(200);
    expect((await request('/api/site')).status).toBe(200);
    const normalMe = await request('/api/auth/me', { cookie: normal.cookie });
    expect(normalMe.status).toBe(503);
    expect((await normalMe.json() as any).error.code).toBe('MAINTENANCE_MODE');
    const anonBank = await request('/api/banks/' + bankId + '/home');
    expect(anonBank.status).toBe(503);
    expect((await anonBank.json() as any).error.code).toBe('MAINTENANCE_MODE');
    // /api/admin/* is on the maintenance allow-list; non-admins are still stopped by the admin guard.
    const normalAdminApi = await request('/api/admin/users', { cookie: normal.cookie });
    expect(normalAdminApi.status).toBe(403);
    expect((await normalAdminApi.json() as any).error.code).toBe('ADMIN_REQUIRED');
    const anonAdminApi = await request('/api/admin/users');
    expect(anonAdminApi.status).toBe(401);
    expect((await anonAdminApi.json() as any).error.code).toBe('UNAUTHENTICATED');

    // Normal login is closed; registration is closed (admin cannot register either).
    const normalLogin = await request('/api/auth/login', { body: { username: 'alice', password: 'secret1234' } });
    expect(normalLogin.status).toBe(503);
    expect((await normalLogin.json() as any).error.code).toBe('MAINTENANCE_MODE');
    const register = await request('/api/auth/register', { body: { username: 'newbie', password: 'password123' } });
    expect(register.status).toBe(503);
    expect((await register.json() as any).error.code).toBe('MAINTENANCE_MODE');
    const adminRegister = await request('/api/auth/register', {
      method: 'POST', cookie: admin.cookie, body: { username: 'newbie', password: 'password123' },
    });
    expect(adminRegister.status).toBe(503);
    expect((await adminRegister.json() as any).error.code).toBe('MAINTENANCE_MODE');

    // Admins keep working through both login endpoints and the admin API.
    expect((await request('/api/auth/me', { cookie: admin.cookie })).status).toBe(200);
    expect((await request('/api/admin/users', { cookie: admin.cookie })).status).toBe(200);
    expect((await request('/api/admin/overview', { cookie: admin.cookie })).status).toBe(200);
    const adminLogin = await request('/api/admin/login', { body: { username: 'root', password: 'secret1234' } });
    expect(adminLogin.status).toBe(200);
    const adminNormalLogin = await request('/api/auth/login', { body: { username: 'root', password: 'secret1234' } });
    expect(adminNormalLogin.status).toBe(200);

    const off = await api('/api/admin/settings', 'PATCH', { maintenanceMode: false });
    expect(off.status).toBe(200);
    expect((await request('/api/auth/me', { cookie: normal.cookie })).status).toBe(200);
    expect((await request('/api/auth/login', { body: { username: 'alice', password: 'secret1234' } })).status).toBe(200);
    expect((await request('/api/auth/register', { body: { username: 'newbie', password: 'password123' } })).status).toBe(200);
  });
});
