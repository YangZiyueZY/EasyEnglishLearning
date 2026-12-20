import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number, options: object) => Promise<Buffer>;

describe('worker runtime', () => {
  it('exposes D1 and R2 bindings', async () => {
    const row = await env.DB.prepare('SELECT 1 AS one').first<{ one: number }>();
    expect(row?.one).toBe(1);
    await env.STORAGE.put('smoke.txt', 'ok');
    expect(await (await env.STORAGE.get('smoke.txt'))?.text()).toBe('ok');
  });

  it('supports D1 sessions and bookmarks', async () => {
    const session = env.DB.withSession('first-primary');
    await session.prepare('INSERT INTO app_meta (key, value) VALUES (?, ?)').bind('session_key', 'v1').run();
    const bookmark = session.getBookmark();
    expect(bookmark).toBeTruthy();
    const read = env.DB.withSession(bookmark ?? 'first-unconstrained');
    const row = await read.prepare('SELECT value FROM app_meta WHERE key = ?').bind('session_key').first<{ value: string }>();
    expect(row?.value).toBe('v1');
  });

  it('runs scrypt with the existing password parameters', async () => {
    const salt = randomBytes(16);
    const derived = (await scryptAsync('correct horse battery staple', salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })) as Buffer;
    const again = (await scryptAsync('correct horse battery staple', salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })) as Buffer;
    expect(derived.length).toBe(64);
    expect(timingSafeEqual(derived, again)).toBe(true);
  });
});
