import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { config } from '../src/config.ts';
import { buildApp } from '../src/app.ts';
import { registerFontRoutes } from '../src/routes/fonts.ts';
import { FONT_UPLOAD_BODY_LIMIT, MAX_FONT_BYTES } from '../src/services/fonts.ts';
import { authed, call, makeHarness, makeWords, registerUser, seedBank, type Harness } from './helpers.ts';

let harness: Harness | null = null;
let tempDir = '';
let originalFontsDir = '';

beforeEach(() => {
  originalFontsDir = config.fontsDir;
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-fonts-'));
  config.fontsDir = tempDir;
});

afterEach(async () => {
  if (harness) {
    await harness.close();
    harness = null;
  }
  config.fontsDir = originalFontsDir;
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = '';
  }
});

const TTF_MAGIC = Buffer.from([0x00, 0x01, 0x00, 0x00]);

function fontBuffer(format: 'ttf' | 'otf' | 'woff' | 'woff2', size = 256): Buffer {
  const magic = format === 'ttf'
    ? TTF_MAGIC
    : Buffer.from(format === 'otf' ? 'OTTO' : format === 'woff' ? 'wOFF' : 'wOF2', 'latin1');
  const buffer = Buffer.alloc(size, 0x2a);
  magic.copy(buffer, 0);
  return buffer;
}

function b64(buffer: Buffer): string {
  return buffer.toString('base64');
}

function ensureFontRoutes(app: FastifyInstance, h: Harness): void {
  // The lead registers fonts in app.ts; until then tests mount the exported plugin themselves.
  if (!app.hasRoute({ method: 'PUT', url: '/api/settings/font' })) {
    registerFontRoutes(app, { db: h.db, now: () => h.now });
  }
}

async function setup(): Promise<Harness> {
  const h = await makeHarness();
  ensureFontRoutes(h.app, h);
  harness = h;
  return h;
}

async function upload(h: Harness, cookie: string, fileName: string, data: string, opts: { csrf?: boolean } = {}) {
  return call(h, 'PUT', '/api/settings/font', {
    cookie,
    body: { fileName, dataBase64: data },
    ...(opts.csrf === false ? { csrf: false } : {}),
  });
}

describe('appearance settings: wordFontScale', () => {
  it('defaults to standard and persists PATCH /api/settings wordFontScale', async () => {
    const h = await setup();
    seedBank(h, { slug: 'core', words: makeWords(2) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);

    const me = await api.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.settings.wordFontScale).toBe('standard');
    expect(me.body.settings.customFont).toBeNull();

    for (const scale of ['large', 'xlarge', 'xxlarge', 'standard'] as const) {
      const res = await api.patch('/api/settings', { wordFontScale: scale });
      expect(res.status).toBe(200);
      expect(res.body.settings.wordFontScale).toBe(scale);
      // other settings stay intact
      expect(res.body.settings.theme).toBe('light');
      expect(res.body.settings.customFont).toBeNull();
      const persisted = await api.get('/api/auth/me');
      expect(persisted.body.settings.wordFontScale).toBe(scale);
    }

    // A normal settings patch leaves the last chosen scale untouched.
    await api.patch('/api/settings', { wordFontScale: 'xlarge' });
    const theme = await api.patch('/api/settings', { theme: 'dark' });
    expect(theme.body.settings.wordFontScale).toBe('xlarge');
    expect(theme.body.settings.theme).toBe('dark');

    for (const bad of [{ wordFontScale: 'giant' }, { wordFontScale: 3 }, { wordFontScale: null }]) {
      const res = await api.patch('/api/settings', bad);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    const row = h.db.prepare('SELECT word_font_scale FROM user_settings WHERE user_id = ?').get(user.userId) as { word_font_scale: string };
    expect(row.word_font_scale).toBe('xlarge');
  });
});

describe('account custom font', () => {
  it('uploads a font, persists it per account, serves it with private cache headers, and isolates users', async () => {
    const h = await setup();
    seedBank(h, { slug: 'core', words: makeWords(2) });
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bob');
    const aliceApi = authed(h, alice.cookie);
    const file = fontBuffer('ttf', 512);

    const up = await upload(h, alice.cookie, 'My Font.ttf', b64(file));
    expect(up.status).toBe(200);
    expect(up.body.settings.wordFontScale).toBe('standard');
    expect(up.body.settings.customFont).toEqual({
      fileName: 'My Font.ttf',
      format: 'ttf',
      sizeBytes: 512,
      updatedAt: h.now.toISOString(),
    });

    const row = h.db.prepare('SELECT * FROM user_fonts WHERE user_id = ?').get(alice.userId) as {
      original_name: string; stored_name: string; format: string; size_bytes: number; updated_at: string;
    };
    expect(row.original_name).toBe('My Font.ttf');
    expect(row.format).toBe('ttf');
    expect(row.size_bytes).toBe(512);
    // The stored name is server-generated and never derived from the upload path/name.
    expect(row.stored_name).toMatch(/^user-\d+-[0-9a-f]{24}\.ttf$/);
    expect(row.stored_name).not.toContain('My');
    expect(row.stored_name).not.toContain('..');
    const storedPath = path.resolve(tempDir, row.stored_name);
    expect(path.dirname(storedPath)).toBe(path.resolve(tempDir));
    expect(fs.readFileSync(storedPath)).toEqual(file);
    expect(fs.readdirSync(tempDir)).toEqual([row.stored_name]);

    const me = await aliceApi.get('/api/auth/me');
    expect(me.body.settings.customFont.fileName).toBe('My Font.ttf');

    const download = await call(h, 'GET', '/api/settings/font/file', { cookie: alice.cookie });
    expect(download.status).toBe(200);
    expect(String(download.res.headers['content-type'])).toBe('font/ttf');
    expect(String(download.res.headers['cache-control'])).toContain('private');
    expect(download.res.rawPayload).toEqual(file);

    // Another device / session for the same account sees the same font.
    const login = await call(h, 'POST', '/api/auth/login', { body: { username: 'alice', password: 'secret1234' } });
    expect(login.status).toBe(200);
    const device2 = await call(h, 'GET', '/api/auth/me', { cookie: login.cookie });
    expect(device2.body.settings.customFont).toEqual(up.body.settings.customFont);
    const device2File = await call(h, 'GET', '/api/settings/font/file', { cookie: login.cookie });
    expect(device2File.status).toBe(200);
    expect(device2File.res.rawPayload).toEqual(file);

    // Fonts are per account.
    const bobMe = await authed(h, bob.cookie).get('/api/auth/me');
    expect(bobMe.body.settings.customFont).toBeNull();
    const bobFile = await call(h, 'GET', '/api/settings/font/file', { cookie: bob.cookie });
    expect(bobFile.status).toBe(404);
    expect(bobFile.body.error.code).toBe('FONT_NOT_FOUND');
    const bobUpload = await upload(h, bob.cookie, 'bob.otf', b64(fontBuffer('otf', 128)));
    expect(bobUpload.status).toBe(200);
    expect(bobUpload.body.settings.customFont.fileName).toBe('bob.otf');
    const aliceAgain = await aliceApi.get('/api/auth/me');
    expect(aliceAgain.body.settings.customFont.fileName).toBe('My Font.ttf');
    expect(fs.readdirSync(tempDir)).toHaveLength(2);

    // Login is required, and mutating calls need the CSRF header.
    const anonUpload = await upload(h, '', 'x.ttf', b64(file));
    expect(anonUpload.status).toBe(401);
    const anonFile = await call(h, 'GET', '/api/settings/font/file');
    expect(anonFile.status).toBe(401);
    const anonDelete = await call(h, 'DELETE', '/api/settings/font');
    expect(anonDelete.status).toBe(401);
    const noCsrf = await upload(h, alice.cookie, 'x.ttf', b64(file), { csrf: false });
    expect(noCsrf.status).toBe(403);
  });

  it('accepts ttf/otf/woff/woff2, replaces the previous file and keeps exactly one font per account', async () => {
    const h = await setup();
    seedBank(h, { slug: 'core', words: makeWords(1) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const cases = [
      { format: 'otf' as const, contentType: 'font/otf', size: 128 },
      { format: 'woff' as const, contentType: 'font/woff', size: 64 },
      { format: 'woff2' as const, contentType: 'font/woff2', size: 64 },
      { format: 'ttf' as const, contentType: 'font/ttf', size: 256 },
    ];
    for (const item of cases) {
      const data = fontBuffer(item.format, item.size);
      const res = await upload(h, user.cookie, `Font.${item.format.toUpperCase()}`, b64(data));
      expect(res.status).toBe(200);
      expect(res.body.settings.customFont).toMatchObject({
        fileName: `Font.${item.format.toUpperCase()}`,
        format: item.format,
        sizeBytes: item.size,
      });
      const row = h.db.prepare('SELECT * FROM user_fonts WHERE user_id = ?').get(user.userId) as { stored_name: string };
      expect(fs.readdirSync(tempDir)).toEqual([row.stored_name]);
      expect(row.stored_name.endsWith(`.${item.format}`)).toBe(true);
      const download = await call(h, 'GET', '/api/settings/font/file', { cookie: user.cookie });
      expect(download.status).toBe(200);
      expect(String(download.res.headers['content-type'])).toBe(item.contentType);
      expect(download.res.rawPayload).toEqual(data);
      const count = h.db.prepare('SELECT COUNT(*) AS c FROM user_fonts WHERE user_id = ?').get(user.userId) as { c: number };
      expect(count.c).toBe(1);
      const me = await api.get('/api/auth/me');
      expect(me.body.settings.customFont.format).toBe(item.format);
    }
  });

  it('deletes the stored file and record, and is idempotent', async () => {
    const h = await setup();
    seedBank(h, { slug: 'core', words: makeWords(1) });
    const user = await registerUser(h, 'alice');
    const api = authed(h, user.cookie);
    const data = fontBuffer('ttf', 256);
    const up = await upload(h, user.cookie, 'font.ttf', b64(data));
    expect(up.status).toBe(200);
    const row = h.db.prepare('SELECT stored_name FROM user_fonts WHERE user_id = ?').get(user.userId) as { stored_name: string };
    expect(fs.existsSync(path.join(tempDir, row.stored_name))).toBe(true);

    const del = await call(h, 'DELETE', '/api/settings/font', { cookie: user.cookie });
    expect(del.status).toBe(200);
    expect(del.body.settings.customFont).toBeNull();
    expect(del.body.settings.wordFontScale).toBe('standard');
    expect(h.db.prepare('SELECT COUNT(*) AS c FROM user_fonts WHERE user_id = ?').get(user.userId)).toEqual({ c: 0 });
    expect(fs.readdirSync(tempDir)).toEqual([]);
    const missing = await call(h, 'GET', '/api/settings/font/file', { cookie: user.cookie });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('FONT_NOT_FOUND');
    const me = await api.get('/api/auth/me');
    expect(me.body.settings.customFont).toBeNull();

    // Removing again is harmless; deleting without the CSRF header is rejected.
    const again = await call(h, 'DELETE', '/api/settings/font', { cookie: user.cookie });
    expect(again.status).toBe(200);
    expect(again.body.settings.customFont).toBeNull();
    const noCsrf = await call(h, 'DELETE', '/api/settings/font', { cookie: user.cookie, csrf: false });
    expect(noCsrf.status).toBe(403);
  });

  it('rejects unsupported types, bad magic/base64, oversized files and keeps traversal names off disk', async () => {
    const h = await setup();
    seedBank(h, { slug: 'core', words: makeWords(1) });
    const user = await registerUser(h, 'alice');
    const ttf = fontBuffer('ttf', 256);

    const unsupported = await upload(h, user.cookie, 'notes.txt', b64(ttf));
    expect(unsupported.status).toBe(400);
    expect(unsupported.body.error.code).toBe('FONT_UNSUPPORTED_TYPE');

    const mismatch = await upload(h, user.cookie, 'fake.ttf', b64(fontBuffer('otf', 128)));
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.code).toBe('FONT_INVALID');

    const invalidBase64 = await upload(h, user.cookie, 'font.ttf', 'not base64 !!!');
    expect(invalidBase64.status).toBe(400);
    expect(invalidBase64.body.error.code).toBe('FONT_INVALID');

    const tiny = await upload(h, user.cookie, 'tiny.ttf', b64(TTF_MAGIC));
    expect(tiny.status).toBe(400);
    expect(tiny.body.error.code).toBe('FONT_INVALID');

    const missingFields = await call(h, 'PUT', '/api/settings/font', {
      cookie: user.cookie,
      body: { fileName: 'font.ttf' },
    });
    expect(missingFields.status).toBe(400);
    expect(missingFields.body.error.code).toBe('VALIDATION_ERROR');
    const extraField = await call(h, 'PUT', '/api/settings/font', {
      cookie: user.cookie,
      body: { fileName: 'font.ttf', dataBase64: b64(ttf), extra: true },
    });
    expect(extraField.status).toBe(400);

    // => 10MB decoded, still within the ~16MB JSON body cap.
    const tooLarge = Buffer.alloc(MAX_FONT_BYTES + 1, 0x2a);
    TTF_MAGIC.copy(tooLarge, 0);
    expect(b64(tooLarge).length).toBeLessThan(FONT_UPLOAD_BODY_LIMIT);
    const oversized = await upload(h, user.cookie, 'huge.ttf', b64(tooLarge));
    expect(oversized.status).toBe(413);
    expect(oversized.body.error.code).toBe('FONT_TOO_LARGE');

    // Failed uploads leave no record and no file behind.
    expect(h.db.prepare('SELECT COUNT(*) AS c FROM user_fonts WHERE user_id = ?').get(user.userId)).toEqual({ c: 0 });
    expect(fs.readdirSync(tempDir)).toEqual([]);

    // Path traversal names are reduced to a display-only base name; the stored
    // file is always a generated name inside fontsDir.
    const traversal = await upload(h, user.cookie, '../../evil.ttf', b64(ttf));
    expect(traversal.status).toBe(200);
    expect(traversal.body.settings.customFont.fileName).toBe('evil.ttf');
    const row = h.db.prepare('SELECT stored_name FROM user_fonts WHERE user_id = ?').get(user.userId) as { stored_name: string };
    expect(row.stored_name).not.toContain('evil');
    expect(row.stored_name).not.toContain('/');
    expect(row.stored_name).not.toContain('..');
    expect(fs.readdirSync(tempDir)).toEqual([row.stored_name]);
    expect(fs.existsSync(path.resolve(tempDir, '..', 'evil.ttf'))).toBe(false);
  });

  it('keeps the font available from a fresh app instance using the same database and storage dir', async () => {
    const h = await setup();
    seedBank(h, { slug: 'core', words: makeWords(1) });
    const user = await registerUser(h, 'alice');
    const data = fontBuffer('woff2', 64);
    const up = await upload(h, user.cookie, 'account.woff2', b64(data));
    expect(up.status).toBe(200);

    const app2 = await buildApp({ db: h.db, now: () => h.now });
    ensureFontRoutes(app2, h);
    try {
      const me = await app2.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie: `ee_session=${user.cookie}` },
      });
      expect(me.statusCode).toBe(200);
      const body = JSON.parse(me.body) as { settings: { customFont: { fileName: string; format: string } | null } };
      expect(body.settings.customFont).toMatchObject({ fileName: 'account.woff2', format: 'woff2' });
      const file = await app2.inject({
        method: 'GET',
        url: '/api/settings/font/file',
        headers: { cookie: `ee_session=${user.cookie}` },
      });
      expect(file.statusCode).toBe(200);
      expect(String(file.headers['content-type'])).toBe('font/woff2');
      expect(file.rawPayload).toEqual(data);
    } finally {
      await app2.close();
    }
  });
});
