import { afterEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.ts';
import { authed, call, makeHarness, makeWords, registerUser, seedBank, type Harness } from './helpers.ts';

let harness: Harness | null = null;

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

describe('health and auth', () => {
  it('serves health without authentication or CSRF header', async () => {
    const h = await setup();
    const res = await call(h, 'GET', '/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('registers the first user, sets the session cookie and returns bootstrap with default settings', async () => {
    const h = await setup();
    const second = seedBank(h, { slug: 'b2', title: 'Second', description: 'second bank', sortOrder: 2, words: makeWords(2, 'b') });
    const first = seedBank(h, { slug: 'b1', title: 'First', description: 'first bank', sortOrder: 1, words: makeWords(3, 'a') });
    const res = await call(h, 'POST', '/api/auth/register', { body: { username: 'alice_1', password: 'password123' } });
    expect(res.status).toBe(200);
    expect(res.body.user).toEqual({ id: expect.any(Number), username: 'alice_1', timezone: 'Asia/Shanghai', role: 'user' });
    expect(res.body.settings).toEqual({
      currentBankId: first.bankId, audioSource: 'auto', explainSource: 'auto', accent: 'us', theme: 'light',
      wordFontScale: 'standard', customFont: null,
      accentPalette: 'valley', motionLevel: 'standard', contourEnabled: true,
    });
    expect(res.body.banks.map((b: { id: number }) => b.id)).toEqual([first.bankId, second.bankId]);
    expect(res.body.banks[0]).toEqual({
      id: first.bankId, slug: 'b1', title: 'First', description: 'first bank', wordCount: 3,
      kind: 'official', ownerUserId: null, version: null,
    });
    expect(res.body.banks[1].wordCount).toBe(2);

    expect(res.cookie).toBeTruthy();
    const setCookie = String(res.res.headers['set-cookie']);
    expect(setCookie).toContain('ee_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).toContain('Max-Age=2592000');

    const row = h.db.prepare('SELECT password_hash FROM users WHERE id = ?').get(res.body.user.id) as { password_hash: string };
    expect(row.password_hash).not.toContain('password123');
    expect(row.password_hash.startsWith('scrypt$')).toBe(true);
  });

  it('validates registration input and rejects duplicate usernames case-insensitively', async () => {
    const h = await setup();
    seedBank(h, { slug: 'only', words: makeWords(1) });
    const bad = [
      { username: 'ab', password: 'password123' },
      { username: 'a'.repeat(33), password: 'password123' },
      { username: 'bad name', password: 'password123' },
      { username: 'bad-name', password: 'password123' },
      { username: 'good_user', password: 'short' },
      { username: 'good_user' },
    ];
    for (const body of bad) {
      const res = await call(h, 'POST', '/api/auth/register', { body });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    const ok = await call(h, 'POST', '/api/auth/register', { body: { username: '中文用户_1', password: 'password123' } });
    expect(ok.status).toBe(200);
    const dup = await call(h, 'POST', '/api/auth/register', { body: { username: '中文用户_1', password: 'password456' } });
    expect(dup.status).toBe(400);
    expect(dup.body.error.code).toBe('VALIDATION_ERROR');
    const dup2 = await call(h, 'POST', '/api/auth/register', { body: { username: 'ALICE', password: 'password123' } });
    expect(dup2.status).toBe(200);
    const dup3 = await call(h, 'POST', '/api/auth/register', { body: { username: 'alice', password: 'password123' } });
    expect(dup3.status).toBe(400);
  });

  it('requires the CSRF header on every non-GET request', async () => {
    const h = await setup();
    seedBank(h, { slug: 'only', words: makeWords(1) });
    const noHeader = await call(h, 'POST', '/api/auth/register', { body: { username: 'alice', password: 'password123' }, csrf: false });
    expect(noHeader.status).toBe(403);
    expect(noHeader.body.error.code).toBe('CSRF_HEADER_MISSING');
    const wrongHeader = await call(h, 'POST', '/api/auth/register', {
      body: { username: 'alice', password: 'password123' }, csrf: false, headers: { 'x-requested-with': 'other' },
    });
    expect(wrongHeader.status).toBe(403);
    expect(wrongHeader.body.error.code).toBe('CSRF_HEADER_MISSING');
    const user = await registerUser(h, 'alice');
    expect(user.status).toBe(200);
    const patchNoHeader = await call(h, 'PATCH', '/api/settings', { cookie: user.cookie, body: { theme: 'dark' }, csrf: false });
    expect(patchNoHeader.status).toBe(403);
    expect(patchNoHeader.body.error.code).toBe('CSRF_HEADER_MISSING');
    const logoutNoHeader = await call(h, 'POST', '/api/auth/logout', { cookie: user.cookie, csrf: false });
    expect(logoutNoHeader.status).toBe(403);
    // GET requests do not require the header.
    const me = await call(h, 'GET', '/api/auth/me', { cookie: user.cookie });
    expect(me.status).toBe(200);
  });

  it('logs in, returns me, logs out and invalidates the session; session expires after 30 days', async () => {
    const h = await setup();
    seedBank(h, { slug: 'only', words: makeWords(1) });
    const reg = await registerUser(h, 'Alice');
    expect(reg.status).toBe(200);

    const meAnon = await call(h, 'GET', '/api/auth/me');
    expect(meAnon.status).toBe(401);
    expect(meAnon.body.error.code).toBe('UNAUTHENTICATED');

    const wrong = await call(h, 'POST', '/api/auth/login', { body: { username: 'alice', password: 'wrongpass' } });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    const unknown = await call(h, 'POST', '/api/auth/login', { body: { username: 'nobody', password: 'password123' } });
    expect(unknown.status).toBe(401);
    expect(unknown.body.error.code).toBe('INVALID_CREDENTIALS');

    const login = await call(h, 'POST', '/api/auth/login', { body: { username: 'alice', password: 'secret1234' } });
    expect(login.status).toBe(200);
    expect(login.cookie).toBeTruthy();
    expect(login.cookie).not.toBe(reg.cookie);
    expect(login.body.user.username).toBe('Alice');

    const me = await call(h, 'GET', '/api/auth/me', { cookie: login.cookie });
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(reg.userId);
    expect(me.body.settings.currentBankId).toBe(login.body.settings.currentBankId);

    const logout = await call(h, 'POST', '/api/auth/logout', { cookie: login.cookie });
    expect(logout.status).toBe(204);
    expect(String(logout.res.headers['set-cookie'] ?? '')).toContain('ee_session=');
    const afterLogout = await call(h, 'GET', '/api/auth/me', { cookie: login.cookie });
    expect(afterLogout.status).toBe(401);
    // Logout without a cookie is still 204.
    const anonLogout = await call(h, 'POST', '/api/auth/logout');
    expect(anonLogout.status).toBe(204);

    // Session still valid on day 29, expired after day 30.
    h.advanceDays(28);
    const day29 = await call(h, 'GET', '/api/auth/me', { cookie: reg.cookie });
    expect(day29.status).toBe(200);
    h.advanceDays(2);
    const day30plus = await call(h, 'GET', '/api/auth/me', { cookie: reg.cookie });
    expect(day30plus.status).toBe(401);
  });

  it('honors ALLOW_REGISTRATION=false but still allows the very first user', async () => {
    const h = await setup();
    seedBank(h, { slug: 'only', words: makeWords(1) });
    const originalAllow = config.allowRegistration;
    const originalInvite = config.inviteCode;
    try {
      config.allowRegistration = false;
      config.inviteCode = '';
      const first = await call(h, 'POST', '/api/auth/register', { body: { username: 'firstuser', password: 'password123' } });
      expect(first.status).toBe(200);
      const second = await call(h, 'POST', '/api/auth/register', { body: { username: 'seconduser', password: 'password123' } });
      expect(second.status).toBe(403);
      expect(second.body.error.code).toBe('REGISTRATION_CLOSED');
    } finally {
      config.allowRegistration = originalAllow;
      config.inviteCode = originalInvite;
    }
  });

  it('requires a matching invite code whenever INVITE_CODE is configured', async () => {
    const h = await setup();
    seedBank(h, { slug: 'only', words: makeWords(1) });
    const originalAllow = config.allowRegistration;
    const originalInvite = config.inviteCode;
    try {
      config.allowRegistration = true;
      config.inviteCode = 'open-sesame';
      const missing = await call(h, 'POST', '/api/auth/register', { body: { username: 'invitee1', password: 'password123' } });
      expect(missing.status).toBe(403);
      expect(missing.body.error.code).toBe('INVITE_CODE_INVALID');
      const wrong = await call(h, 'POST', '/api/auth/register', { body: { username: 'invitee1', password: 'password123', inviteCode: 'nope' } });
      expect(wrong.status).toBe(403);
      expect(wrong.body.error.code).toBe('INVITE_CODE_INVALID');
      const ok = await call(h, 'POST', '/api/auth/register', { body: { username: 'invitee1', password: 'password123', inviteCode: 'open-sesame' } });
      expect(ok.status).toBe(200);
    } finally {
      config.allowRegistration = originalAllow;
      config.inviteCode = originalInvite;
    }
  });
});

describe('settings', () => {
  it('updates any subset of settings and rejects invalid values', async () => {
    const h = await setup();
    const bankA = seedBank(h, { slug: 'a', title: 'A', sortOrder: 1, words: makeWords(1) });
    const bankB = seedBank(h, { slug: 'b', title: 'B', sortOrder: 2, words: makeWords(1) });
    const user = await registerUser(h, 'bob');
    const api = authed(h, user.cookie);

    const empty = await api.patch('/api/settings', {});
    expect(empty.status).toBe(200);
    expect(empty.body.settings).toEqual({
      currentBankId: bankA.bankId, audioSource: 'auto', explainSource: 'auto', accent: 'us', theme: 'light',
      wordFontScale: 'standard', customFont: null,
      accentPalette: 'valley', motionLevel: 'standard', contourEnabled: true,
    });

    const updated = await api.patch('/api/settings', {
      currentBankId: bankB.bankId, audioSource: 'youdao', explainSource: 'baidu', accent: 'uk', theme: 'dark',
      wordFontScale: 'large', accentPalette: 'wuling', motionLevel: 'lively', contourEnabled: false,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.settings).toEqual({
      currentBankId: bankB.bankId, audioSource: 'youdao', explainSource: 'baidu', accent: 'uk', theme: 'dark',
      wordFontScale: 'large', customFont: null,
      accentPalette: 'wuling', motionLevel: 'lively', contourEnabled: false,
    });
    const me = await api.get('/api/auth/me');
    expect(me.body.settings.theme).toBe('dark');
    expect(me.body.settings.currentBankId).toBe(bankB.bankId);
    expect(me.body.settings.wordFontScale).toBe('large');
    expect(me.body.settings.accentPalette).toBe('wuling');
    expect(me.body.settings.motionLevel).toBe('lively');
    expect(me.body.settings.contourEnabled).toBe(false);

    const withLxznjy = await api.patch('/api/settings', { audioSource: 'lxznjy' });
    expect(withLxznjy.status).toBe(200);
    expect(withLxznjy.body.settings.audioSource).toBe('lxznjy');
    // Unrelated fields keep their values; appearance fields can be changed independently.
    expect(withLxznjy.body.settings.accentPalette).toBe('wuling');
    expect(withLxznjy.body.settings.motionLevel).toBe('lively');
    expect(withLxznjy.body.settings.contourEnabled).toBe(false);
    const appearance = await api.patch('/api/settings', {
      accentPalette: 'foundation', motionLevel: 'off', contourEnabled: true,
    });
    expect(appearance.status).toBe(200);
    expect(appearance.body.settings).toMatchObject({
      accentPalette: 'foundation', motionLevel: 'off', contourEnabled: true, wordFontScale: 'large', audioSource: 'lxznjy',
    });
    const allPalettes = ['valley', 'wuling', 'ember', 'abyss', 'foundation'] as const;
    for (const palette of allPalettes) {
      const res = await api.patch('/api/settings', { accentPalette: palette });
      expect(res.status).toBe(200);
      expect(res.body.settings.accentPalette).toBe(palette);
    }
    for (const level of ['off', 'soft', 'standard', 'lively'] as const) {
      const res = await api.patch('/api/settings', { motionLevel: level });
      expect(res.status).toBe(200);
      expect(res.body.settings.motionLevel).toBe(level);
    }

    const cleared = await api.patch('/api/settings', { currentBankId: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.settings.currentBankId).toBeNull();

    for (const badPatch of [
      { audioSource: 'google' },
      { explainSource: 'local' },
      { accent: 'au' },
      { theme: 'sepia' },
      { wordFontScale: 'huge' },
      { accentPalette: 'neon' },
      { motionLevel: 'extreme' },
      { contourEnabled: 'yes' },
      { contourEnabled: 1 },
      { unknownField: true },
      { currentBankId: '1' },
    ]) {
      const res = await api.patch('/api/settings', badPatch);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    const missingBank = await api.patch('/api/settings', { currentBankId: 99999 });
    expect(missingBank.status).toBe(404);
    expect(missingBank.body.error.code).toBe('BANK_NOT_FOUND');

    const anon = await call(h, 'PATCH', '/api/settings', { body: { theme: 'dark' } });
    expect(anon.status).toBe(401);
    expect(anon.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('keeps settings isolated between users', async () => {
    const h = await setup();
    seedBank(h, { slug: 'a', words: makeWords(1) });
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bob');
    await authed(h, alice.cookie).patch('/api/settings', { theme: 'dark' });
    const bobMe = await authed(h, bob.cookie).get('/api/auth/me');
    expect(bobMe.body.settings.theme).toBe('light');
    const aliceMe = await authed(h, alice.cookie).get('/api/auth/me');
    expect(aliceMe.body.settings.theme).toBe('dark');
  });
});
