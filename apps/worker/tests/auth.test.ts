import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import type { Env } from '../src/env.ts';
import { runScheduled } from '../src/jobs/scheduled.ts';
import { request, resetDatabase, registerUser, testBindings } from './helpers.ts';

const NOW = '2026-01-01T00:00:00.000Z';

async function seedBank(opts: { slug: string; title?: string; description?: string; sortOrder?: number; wordCount?: number }): Promise<number> {
  const res = await env.DB.prepare(
    "INSERT INTO banks (slug, title, description, sort_order, kind, created_at) VALUES (?, ?, ?, ?, 'official', ?)",
  ).bind(opts.slug, opts.title ?? opts.slug, opts.description ?? '', opts.sortOrder ?? 0, NOW).run();
  const bankId = Number(res.meta.last_row_id);
  for (let i = 0; i < (opts.wordCount ?? 0); i += 1) {
    await env.DB.prepare(
      'INSERT INTO words (bank_id, rank, headword, normalized, meaning_zh, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(bankId, i + 1, `${opts.slug}${i + 1}`, `${opts.slug}${i + 1}`, '释义', NOW).run();
  }
  return bankId;
}

async function login(username: string, password: string, headers: Record<string, string> = {}) {
  return await request('/api/auth/login', { body: { username, password }, headers });
}

beforeEach(async () => {
  await resetDatabase();
});

describe('health and registration', () => {
  it('serves health without authentication or the CSRF header', async () => {
    const res = await request('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('registers the first user, sets the session cookie and returns bootstrap with defaults', async () => {
    const second = await seedBank({ slug: 'b2', title: 'Second', description: 'second bank', sortOrder: 2, wordCount: 2 });
    const first = await seedBank({ slug: 'b1', title: 'First', description: 'first bank', sortOrder: 1, wordCount: 3 });
    const res = await request('/api/auth/register', { body: { username: 'alice_1', password: 'password123' } });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.user).toEqual({ id: expect.any(Number), username: 'alice_1', timezone: 'Asia/Shanghai', role: 'user' });
    expect(body.settings).toEqual({
      currentBankId: first, audioSource: 'auto', explainSource: 'auto', accent: 'us', theme: 'light',
    });
    expect(body.banks.map((b: { id: number }) => b.id)).toEqual([first, second]);
    expect(body.banks[0]).toEqual({
      id: first, slug: 'b1', title: 'First', description: 'first bank', wordCount: 3,
      kind: 'official', ownerUserId: null, version: null,
    });
    expect(body.banks[1].wordCount).toBe(2);

    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/ee_session=/);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('Max-Age=2592000');
    // wrangler.test.jsonc sets COOKIE_SECURE=false for local HTTP tests.
    expect(setCookie).not.toContain('Secure');

    const row = await env.DB.prepare('SELECT password_hash FROM users WHERE id = ?').bind(body.user.id).first<{ password_hash: string }>();
    expect(row?.password_hash).toBeTruthy();
    expect(row!.password_hash).not.toContain('password123');
    expect(row!.password_hash.startsWith('scrypt$')).toBe(true);

    const settingsRow = await env.DB.prepare('SELECT current_bank_id, theme FROM user_settings WHERE user_id = ?').bind(body.user.id).first<{ current_bank_id: number; theme: string }>();
    expect(settingsRow).toEqual({ current_bank_id: first, theme: 'light' });
    const sessions = await env.DB.prepare('SELECT COUNT(*) AS c FROM auth_sessions WHERE user_id = ?').bind(body.user.id).first<{ c: number }>();
    expect(Number(sessions?.c)).toBe(1);
  });

  it('enforces the Secure attribute through secureCookies(env)', async () => {
    const original = testBindings.COOKIE_SECURE;
    try {
      (testBindings as { COOKIE_SECURE?: string }).COOKIE_SECURE = 'true';
      const res = await request('/api/auth/register', { body: { username: 'secure_user', password: 'password123' } });
      expect(res.status).toBe(200);
      expect(res.headers.get('set-cookie') ?? '').toContain('Secure');
    } finally {
      (testBindings as { COOKIE_SECURE?: string }).COOKIE_SECURE = original;
    }
  });

  it('validates registration input and rejects duplicate usernames case-insensitively', async () => {
    const bad = [
      { username: 'ab', password: 'password123' },
      { username: 'a'.repeat(33), password: 'password123' },
      { username: 'bad name', password: 'password123' },
      { username: 'bad-name', password: 'password123' },
      { username: 'good_user', password: 'short' },
      { username: 'good_user' },
      { username: 'good_user', password: 'password123', role: 'admin' },
    ];
    for (const body of bad) {
      const res = await request('/api/auth/register', { body });
      expect(res.status).toBe(400);
      expect((await res.json() as any).error.code).toBe('VALIDATION_ERROR');
    }
    const ok = await request('/api/auth/register', { body: { username: '中文用户_1', password: 'password123' } });
    expect(ok.status).toBe(200);
    const dup = await request('/api/auth/register', { body: { username: '中文用户_1', password: 'password456' } });
    expect(dup.status).toBe(400);
    expect((await dup.json() as any).error.code).toBe('VALIDATION_ERROR');
    const alice = await request('/api/auth/register', { body: { username: 'ALICE', password: 'password123' } });
    expect(alice.status).toBe(200);
    const dup2 = await request('/api/auth/register', { body: { username: 'alice', password: 'password123' } });
    expect(dup2.status).toBe(400);
    expect((await dup2.json() as any).error.code).toBe('VALIDATION_ERROR');
  });

  it('requires the CSRF header on every non-GET request', async () => {
    const noHeader = await request('/api/auth/register', {
      body: { username: 'alice', password: 'password123' },
      headers: { 'x-requested-with': '' },
    });
    expect(noHeader.status).toBe(403);
    expect((await noHeader.json() as any).error.code).toBe('CSRF_HEADER_MISSING');
    const wrongHeader = await request('/api/auth/register', {
      body: { username: 'alice', password: 'password123' },
      headers: { 'x-requested-with': 'other' },
    });
    expect(wrongHeader.status).toBe(403);
    expect((await wrongHeader.json() as any).error.code).toBe('CSRF_HEADER_MISSING');
    const user = await registerUser('alice');
    const patchNoHeader = await request('/api/settings', {
      method: 'PATCH', cookie: user.cookie, body: { theme: 'dark' }, headers: { 'x-requested-with': '' },
    });
    expect(patchNoHeader.status).toBe(403);
    expect((await patchNoHeader.json() as any).error.code).toBe('CSRF_HEADER_MISSING');
    const logoutNoHeader = await request('/api/auth/logout', { method: 'POST', cookie: user.cookie, headers: { 'x-requested-with': '' } });
    expect(logoutNoHeader.status).toBe(403);
    const me = await request('/api/auth/me', { cookie: user.cookie });
    expect(me.status).toBe(200);
    expect((await request('/api/health')).status).toBe(200);
  });
});

describe('login, session and logout', () => {
  it('logs in, returns me, logs out, revokes the session and expires tokens after 30 days', async () => {
    await seedBank({ slug: 'only', wordCount: 1 });
    const reg = await registerUser('Alice', 'secret1234');
    const meAnon = await request('/api/auth/me');
    expect(meAnon.status).toBe(401);
    expect((await meAnon.json() as any).error.code).toBe('UNAUTHENTICATED');

    const wrong = await login('alice', 'wrongpass');
    expect(wrong.status).toBe(401);
    expect((await wrong.json() as any).error.code).toBe('INVALID_CREDENTIALS');
    const unknown = await login('nobody', 'password123');
    expect(unknown.status).toBe(401);
    expect((await unknown.json() as any).error.code).toBe('INVALID_CREDENTIALS');

    const loggedIn = await login('alice', 'secret1234');
    expect(loggedIn.status).toBe(200);
    const loginBody = await loggedIn.json() as any;
    expect(loginBody.user.username).toBe('Alice');
    expect(loginBody.settings.currentBankId).toBe(reg.body.settings.currentBankId);
    const loginCookie = (loggedIn.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect(loginCookie.startsWith('ee_session=')).toBe(true);
    expect(loginCookie).not.toBe(reg.cookie);

    const me = await request('/api/auth/me', { cookie: loginCookie });
    expect(me.status).toBe(200);
    expect((await me.json() as any).user.id).toBe(reg.body.user.id);

    const logout = await request('/api/auth/logout', { method: 'POST', cookie: loginCookie });
    expect(logout.status).toBe(204);
    expect(logout.headers.get('set-cookie') ?? '').toContain('ee_session=');
    expect((await request('/api/auth/me', { cookie: loginCookie })).status).toBe(401);
    // Logout without a cookie is still 204.
    expect((await request('/api/auth/logout', { method: 'POST' })).status).toBe(204);

    // Session still valid before expiry, invalid once expires_at is in the past.
    expect((await request('/api/auth/me', { cookie: reg.cookie })).status).toBe(200);
    await env.DB.prepare("UPDATE auth_sessions SET expires_at = '2000-01-01T00:00:00.000Z' WHERE user_id = ?").bind(reg.body.user.id).run();
    expect((await request('/api/auth/me', { cookie: reg.cookie })).status).toBe(401);

    const lastLogin = await env.DB.prepare('SELECT last_login_at FROM users WHERE id = ?').bind(reg.body.user.id).first<{ last_login_at: string }>();
    expect(lastLogin?.last_login_at).toBeTruthy();
  });

  it('revokes disabled accounts and reports ACCOUNT_DISABLED only after a correct password', async () => {
    await seedBank({ slug: 'only', wordCount: 1 });
    const reg = await registerUser('alice', 'secret1234');
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(new Date().toISOString(), reg.body.user.id).run();
    const wrong = await login('alice', 'wrongpass');
    expect(wrong.status).toBe(401);
    const right = await login('alice', 'secret1234');
    expect(right.status).toBe(403);
    expect((await right.json() as any).error.code).toBe('ACCOUNT_DISABLED');
  });
});

describe('registration gates and invite codes', () => {
  it('honors registrationEnabled=false but still allows the very first user', async () => {
    await env.DB.prepare('UPDATE site_settings SET registration_enabled = 0 WHERE id = 1').run();
    const first = await request('/api/auth/register', { body: { username: 'firstuser', password: 'password123' } });
    expect(first.status).toBe(200);
    const second = await request('/api/auth/register', { body: { username: 'seconduser', password: 'password123' } });
    expect(second.status).toBe(403);
    expect((await second.json() as any).error.code).toBe('REGISTRATION_CLOSED');
  });

  it('lets exactly one of two concurrent first registrations through when registration is closed', async () => {
    await env.DB.prepare('UPDATE site_settings SET registration_enabled = 0 WHERE id = 1').run();
    const [a, b] = await Promise.all([
      request('/api/auth/register', { body: { username: 'race_a', password: 'password123' } }),
      request('/api/auth/register', { body: { username: 'race_b', password: 'password123' } }),
    ]);
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 403]);
    const failed = a.status === 403 ? a : b;
    expect((await failed.json() as any).error.code).toBe('REGISTRATION_CLOSED');
    const users = await env.DB.prepare('SELECT COUNT(*) AS c FROM users').first<{ c: number }>();
    expect(Number(users?.c)).toBe(1);
  });

  it('lets exactly one of two concurrent duplicate registrations succeed', async () => {
    const [a, b] = await Promise.all([
      request('/api/auth/register', { body: { username: 'same_name', password: 'password123' } }),
      request('/api/auth/register', { body: { username: 'same_name', password: 'password123' } }),
    ]);
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 400]);
    const failed = a.status === 400 ? a : b;
    expect((await failed.json() as any).error.code).toBe('VALIDATION_ERROR');
    const users = await env.DB.prepare("SELECT COUNT(*) AS c FROM users WHERE username = 'same_name'").first<{ c: number }>();
    expect(Number(users?.c)).toBe(1);
  });

  it('requires a matching invite code whenever one is configured', async () => {
    await env.DB.prepare("UPDATE site_settings SET invite_code = 'open-sesame' WHERE id = 1").run();
    const missing = await request('/api/auth/register', { body: { username: 'invitee1', password: 'password123' } });
    expect(missing.status).toBe(403);
    expect((await missing.json() as any).error.code).toBe('INVITE_CODE_INVALID');
    const wrong = await request('/api/auth/register', { body: { username: 'invitee1', password: 'password123', inviteCode: 'nope' } });
    expect(wrong.status).toBe(403);
    expect((await wrong.json() as any).error.code).toBe('INVITE_CODE_INVALID');
    const nearMiss = await request('/api/auth/register', { body: { username: 'invitee1', password: 'password123', inviteCode: 'open-sesamE' } });
    expect(nearMiss.status).toBe(403);
    expect((await nearMiss.json() as any).error.code).toBe('INVITE_CODE_INVALID');
    const ok = await request('/api/auth/register', { body: { username: 'invitee1', password: 'password123', inviteCode: 'open-sesame' } });
    expect(ok.status).toBe(200);
    const site = await request('/api/site');
    const siteText = await site.text();
    expect(siteText).not.toContain('open-sesame');
    expect(JSON.parse(siteText).site.inviteRequired).toBe(true);
  });
});

describe('login failure throttling', () => {
  it('locks a username+IP after five failures within the window and unlocks after the lock expires', async () => {
    await seedBank({ slug: 'only', wordCount: 1 });
    const reg = await registerUser('alice', 'secret1234');

    for (let i = 0; i < 5; i += 1) {
      const res = await login('alice', 'wrongpass');
      expect(res.status).toBe(401);
      expect((await res.json() as any).error.code).toBe('INVALID_CREDENTIALS');
    }
    const attempt = await env.DB.prepare("SELECT failures, locked_until FROM auth_attempts WHERE key = 'login:alice:local'").first<{ failures: number; locked_until: string | null }>();
    expect(attempt?.failures).toBe(5);
    expect(attempt?.locked_until).toBeTruthy();

    // The lock is checked before the password, so even the right password is rejected.
    const locked = await login('alice', 'secret1234');
    expect(locked.status).toBe(429);
    expect((await locked.json() as any).error.code).toBe('TOO_MANY_ATTEMPTS');
    // Username comparison is case-insensitive and the lock message is generic.
    const lockedUpper = await login('ALICE', 'secret1234');
    expect(lockedUpper.status).toBe(429);
    expect((await lockedUpper.json() as any).error.code).toBe('TOO_MANY_ATTEMPTS');

    // A different client IP has its own key.
    const otherIp = await login('alice', 'secret1234', { 'cf-connecting-ip': '203.0.113.10' });
    expect(otherIp.status).toBe(200);
    expect(reg.body.user.id).toBeGreaterThan(0);

    // Unknown usernames are throttled identically, so the lock cannot be used to enumerate accounts.
    for (let i = 0; i < 5; i += 1) {
      const res = await login('ghost', 'whatever123');
      expect(res.status).toBe(401);
    }
    const ghostLocked = await login('ghost', 'whatever123');
    expect(ghostLocked.status).toBe(429);
    expect((await ghostLocked.json() as any).error.code).toBe('TOO_MANY_ATTEMPTS');

    // Expire the lock: the correct password works again and clears the counter.
    await env.DB.prepare("UPDATE auth_attempts SET locked_until = '2000-01-01T00:00:00.000Z' WHERE key = 'login:alice:local'").run();
    const unlocked = await login('alice', 'secret1234');
    expect(unlocked.status).toBe(200);
    const cleared = await env.DB.prepare("SELECT key FROM auth_attempts WHERE key = 'login:alice:local'").first();
    expect(cleared).toBeNull();
  });

  it('clears the failure counter on a successful login', async () => {
    const reg = await registerUser('bob', 'secret1234');
    const headers = { 'cf-connecting-ip': '198.51.100.7' };
    for (let i = 0; i < 2; i += 1) {
      expect((await login('bob', 'wrongpass', headers)).status).toBe(401);
    }
    const before = await env.DB.prepare("SELECT failures FROM auth_attempts WHERE key = 'login:bob:198.51.100.7'").first<{ failures: number }>();
    expect(before?.failures).toBe(2);
    const ok = await login('bob', 'secret1234', headers);
    expect(ok.status).toBe(200);
    expect(reg.body.user.id).toBeGreaterThan(0);
    const after = await env.DB.prepare("SELECT key FROM auth_attempts WHERE key = 'login:bob:198.51.100.7'").first();
    expect(after).toBeNull();
    // The counter restarts from zero: four more failures do not lock yet.
    for (let i = 0; i < 4; i += 1) {
      expect((await login('bob', 'wrongpass', headers)).status).toBe(401);
    }
    const fifth = await login('bob', 'wrongpass', headers);
    expect(fifth.status).toBe(401);
    expect((await login('bob', 'secret1234', headers)).status).toBe(429);
  });

  it('reads thresholds from the environment', async () => {
    const original = testBindings.LOGIN_MAX_FAILURES;
    try {
      (testBindings as { LOGIN_MAX_FAILURES?: string }).LOGIN_MAX_FAILURES = '3';
      await registerUser('carol', 'secret1234');
      for (let i = 0; i < 3; i += 1) {
        expect((await login('carol', 'wrongpass')).status).toBe(401);
      }
      expect((await login('carol', 'secret1234')).status).toBe(429);
    } finally {
      (testBindings as { LOGIN_MAX_FAILURES?: string }).LOGIN_MAX_FAILURES = original;
    }
  });

  it('atomically caps concurrent attempts at the threshold and rejects the overflow', async () => {
    await registerUser('raceuser', 'secret1234');
    const attempts = await Promise.all(
      Array.from({ length: 10 }, () => login('raceuser', 'wrongpass')),
    );
    const results = await Promise.all(attempts.map(async (res) => ({
      status: res.status,
      code: ((await res.json()) as any).error?.code,
    })));
    // Only maxFailures (5) attempts may reach password verification; the rest are
    // rejected before verification instead of racing past the check.
    expect(results.filter((r) => r.status === 401 && r.code === 'INVALID_CREDENTIALS')).toHaveLength(5);
    expect(results.filter((r) => r.status === 429 && r.code === 'TOO_MANY_ATTEMPTS')).toHaveLength(5);
    const attempt = await env.DB.prepare(
      "SELECT failures, locked_until FROM auth_attempts WHERE key = 'login:raceuser:local'",
    ).first<{ failures: number; locked_until: string | null }>();
    expect(attempt?.failures).toBe(5);
    expect(attempt?.locked_until).toBeTruthy();
    // All admitted attempts failed, so the key is locked even for the right password.
    expect((await login('raceuser', 'secret1234')).status).toBe(429);
  });

  it('starts a fresh window once the previous failure window has elapsed', async () => {
    await registerUser('windowuser', 'secret1234');
    for (let i = 0; i < 4; i += 1) {
      expect((await login('windowuser', 'wrongpass')).status).toBe(401);
    }
    // Age the window (not the lock) past LOGIN_WINDOW_SECONDS.
    await env.DB.prepare(
      "UPDATE auth_attempts SET first_failed_at = '2000-01-01T00:00:00.000Z' WHERE key = 'login:windowuser:local'",
    ).run();
    // The stale counter is reset, so four more failures still do not lock the key.
    for (let i = 0; i < 4; i += 1) {
      expect((await login('windowuser', 'wrongpass')).status).toBe(401);
    }
    const ok = await login('windowuser', 'secret1234');
    expect(ok.status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT key FROM auth_attempts WHERE key = 'login:windowuser:local'",
    ).first();
    expect(row).toBeNull();
  });

  it('applies the same atomic throttle to unknown usernames without enumeration', async () => {
    const attempts = await Promise.all(
      Array.from({ length: 8 }, () => login('phantom_user', 'whatever123')),
    );
    const statuses = attempts.map((res) => res.status).sort((a, b) => a - b);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
    const attempt = await env.DB.prepare(
      "SELECT failures FROM auth_attempts WHERE key = 'login:phantom_user:local'",
    ).first<{ failures: number }>();
    expect(attempt?.failures).toBe(5);
  });
});

describe('user settings', () => {
  it('updates any subset of settings and rejects invalid values', async () => {
    const bankA = await seedBank({ slug: 'a', title: 'A', sortOrder: 1, wordCount: 1 });
    const bankB = await seedBank({ slug: 'b', title: 'B', sortOrder: 2, wordCount: 1 });
    const user = await registerUser('bob');
    const patch = async (body: unknown) => await request('/api/settings', { method: 'PATCH', cookie: user.cookie, body });

    const empty = await patch({});
    expect(empty.status).toBe(200);
    expect((await empty.json() as any).settings).toEqual({
      currentBankId: bankA, audioSource: 'auto', explainSource: 'auto', accent: 'us', theme: 'light',
    });

    const updated = await patch({
      currentBankId: bankB, audioSource: 'youdao', explainSource: 'baidu', accent: 'uk', theme: 'dark',
    });
    expect(updated.status).toBe(200);
    expect((await updated.json() as any).settings).toEqual({
      currentBankId: bankB, audioSource: 'youdao', explainSource: 'baidu', accent: 'uk', theme: 'dark',
    });
    const me = await request('/api/auth/me', { cookie: user.cookie });
    const meBody = await me.json() as any;
    expect(meBody.settings.theme).toBe('dark');
    expect(meBody.settings.currentBankId).toBe(bankB);

    const cleared = await patch({ currentBankId: null });
    expect(cleared.status).toBe(200);
    expect((await cleared.json() as any).settings.currentBankId).toBeNull();

    for (const badPatch of [
      { audioSource: 'google' },
      { explainSource: 'local' },
      { accent: 'au' },
      { theme: 'sepia' },
      { unknownField: true },
      { currentBankId: '1' },
    ]) {
      const res = await patch(badPatch);
      expect(res.status).toBe(400);
      expect((await res.json() as any).error.code).toBe('VALIDATION_ERROR');
    }
    const missingBank = await patch({ currentBankId: 99999 });
    expect(missingBank.status).toBe(404);
    expect((await missingBank.json() as any).error.code).toBe('BANK_NOT_FOUND');
    const anon = await request('/api/settings', { method: 'PATCH', body: { theme: 'dark' } });
    expect(anon.status).toBe(401);
    expect((await anon.json() as any).error.code).toBe('UNAUTHENTICATED');
  });

  it('keeps settings isolated between users and heals a foreign current bank on bootstrap', async () => {
    const official = await seedBank({ slug: 'official', wordCount: 1 });
    const alice = await registerUser('alice');
    const bob = await registerUser('bob');
    await request('/api/settings', { method: 'PATCH', cookie: alice.cookie, body: { theme: 'dark' } });
    const bobMe = await request('/api/auth/me', { cookie: bob.cookie });
    const bobBody = await bobMe.json() as any;
    expect(bobBody.settings.theme).toBe('light');
    expect(bobBody.settings.currentBankId).toBe(official);
    const aliceMe = await request('/api/auth/me', { cookie: alice.cookie });
    expect((await aliceMe.json() as any).settings.theme).toBe('dark');

    // A current bank pointing to another user's custom bank is healed on bootstrap.
    const custom = await env.DB.prepare(
      "INSERT INTO banks (slug, title, description, sort_order, kind, owner_user_id, created_at) VALUES ('bob-custom', 'Bob custom', '', 0, 'custom', ?, ?)",
    ).bind(bob.body.user.id, NOW).run();
    const bobCustom = Number(custom.meta.last_row_id);
    await env.DB.prepare('UPDATE user_settings SET current_bank_id = ? WHERE user_id = ?').bind(bobCustom, alice.body.user.id).run();
    const healed = await request('/api/auth/me', { cookie: alice.cookie });
    const healedBody = await healed.json() as any;
    expect(healedBody.settings.currentBankId).toBe(official);
    expect(healedBody.banks.map((b: { id: number }) => b.id)).toEqual([official]);
  });

  it('creates a missing settings row on bootstrap and falls back to the first accessible bank', async () => {
    const official = await seedBank({ slug: 'official', wordCount: 1 });
    const user = await registerUser('alice');
    await env.DB.prepare('DELETE FROM user_settings WHERE user_id = ?').bind(user.body.user.id).run();
    const me = await request('/api/auth/me', { cookie: user.cookie });
    expect(me.status).toBe(200);
    expect((await me.json() as any).settings.currentBankId).toBe(official);
    const row = await env.DB.prepare('SELECT current_bank_id FROM user_settings WHERE user_id = ?').bind(user.body.user.id).first<{ current_bank_id: number }>();
    expect(row?.current_bank_id).toBe(official);
  });

  it('merges concurrent patches for different fields without losing updates', async () => {
    const bankA = await seedBank({ slug: 'race_a', title: 'A', sortOrder: 1, wordCount: 1 });
    const bankB = await seedBank({ slug: 'race_b', title: 'B', sortOrder: 2, wordCount: 1 });
    const user = await registerUser('settings_race');
    const patch = (body: unknown) => request('/api/settings', { method: 'PATCH', cookie: user.cookie, body });
    const responses = await Promise.all([
      patch({ theme: 'dark' }),
      patch({ accent: 'uk' }),
      patch({ audioSource: 'youdao' }),
      patch({ currentBankId: bankB }),
    ]);
    for (const res of responses) {
      expect(res.status).toBe(200);
      const body = await res.json() as any;
      // Every response carries the complete settings row, not only the patched columns.
      expect(Object.keys(body.settings).sort()).toEqual(
        ['accent', 'audioSource', 'currentBankId', 'explainSource', 'theme'],
      );
    }
    const me = await request('/api/auth/me', { cookie: user.cookie });
    expect((await me.json() as any).settings).toEqual({
      currentBankId: bankB, audioSource: 'youdao', explainSource: 'auto', accent: 'uk', theme: 'dark',
    });
    const row = await env.DB.prepare(
      'SELECT current_bank_id, audio_source, explain_source, accent, theme FROM user_settings WHERE user_id = ?',
    ).bind(user.body.user.id).first();
    expect(row).toEqual({
      current_bank_id: bankB, audio_source: 'youdao', explain_source: 'auto', accent: 'uk', theme: 'dark',
    });
    expect(bankA).toBeGreaterThan(0);
  });
});

describe('maintenance mode', () => {
  it('blocks registration during maintenance', async () => {
    await env.DB.prepare('UPDATE site_settings SET maintenance_mode = 1 WHERE id = 1').run();
    const res = await request('/api/auth/register', { body: { username: 'newbie', password: 'password123' } });
    expect(res.status).toBe(503);
    expect((await res.json() as any).error.code).toBe('MAINTENANCE_MODE');
  });
});

describe('auth_attempts cron cleanup', () => {
  it('removes expired windows and expired locks while keeping active rows', async () => {
    const now = Date.now();
    const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
    const insert = async (key: string, failures: number, firstFailedAt: string, lockedUntil: string | null, updatedAt: string) => {
      await env.DB.prepare(
        'INSERT INTO auth_attempts (key, failures, first_failed_at, locked_until, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).bind(key, failures, firstFailedAt, lockedUntil, updatedAt).run();
    };
    // Window (default 900s) long gone, no lock.
    await insert('login:stale-window:203.0.113.1', 2, iso(-2 * 60 * 60 * 1000), null, iso(-2 * 60 * 60 * 1000));
    // Lock ended even though the window is recent.
    await insert('login:expired-lock:203.0.113.1', 5, iso(-60_000), iso(-1_000), iso(-60_000));
    // Still locked / still inside the failure window: must survive.
    await insert('login:active-lock:203.0.113.1', 5, iso(-1_000), iso(15 * 60 * 1000), iso(-1_000));
    await insert('login:active-window:203.0.113.1', 2, iso(-60_000), null, iso(-60_000));

    await runScheduled(
      {} as ScheduledController,
      { DB: env.DB, STORAGE: env.STORAGE } as unknown as Env,
      {} as ExecutionContext,
    );

    const remaining = (await env.DB.prepare('SELECT key FROM auth_attempts ORDER BY key').all<{ key: string }>())
      .results.map((row) => row.key);
    expect(remaining).toEqual(['login:active-lock:203.0.113.1', 'login:active-window:203.0.113.1']);
  });
});
