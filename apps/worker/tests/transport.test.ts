import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { registerUser, request } from './helpers.ts';

const CSRF = { 'x-requested-with': 'easily-english' };

describe('transport hardening', () => {
  it('defaults private API responses to no-store and adds nosniff', async () => {
    const user = await registerUser('cache_user');
    const res = await request('/api/auth/me', { cookie: user.cookie });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('serves /api/site with a valid ETag, 304 revalidation and cache-versioned updates', async () => {
    const first = await request('/api/site');
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^\"[a-f0-9]{32}\"$/);
    const body = await first.json() as { site: { siteName: string } };
    expect(body.site.siteName).toBeTruthy();

    const revalidated = await request('/api/site', { headers: { 'if-none-match': etag ?? '' } });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get('etag')).toBe(etag);

    const nextUpdated = new Date(Date.now() + 5000).toISOString();
    await env.DB.prepare("UPDATE site_settings SET site_name = 'Cache Test', updated_at = ? WHERE id = 1").bind(nextUpdated).run();
    const changed = await request('/api/site');
    expect(changed.status).toBe(200);
    expect(changed.headers.get('etag')).not.toBe(etag);
    expect((await changed.json() as { site: { siteName: string } }).site.siteName).toBe('Cache Test');
  });

  it('rejects oversized auth JSON before parsing and keeps auth endpoints small', async () => {
    const oversized = { username: 'alice', password: 'x'.repeat(70 * 1024) };
    const login = await request('/api/auth/login', { headers: CSRF, body: oversized });
    expect(login.status).toBe(413);
    expect((await login.json() as any).error.code).toBe('VALIDATION_ERROR');

    const adminLogin = await request('/api/admin/login', { headers: CSRF, body: oversized });
    expect(adminLogin.status).toBe(413);
  });

  it('keeps the 1 MiB default and the 8 MiB custom-bank boundary', async () => {
    const tooBig = 'x'.repeat(1024 * 1024 + 4096);
    const denied = await request('/api/sessions', { headers: CSRF, body: { kind: 'learn', bankId: 1, padding: tooBig } });
    expect(denied.status).toBe(413);

    // Over 1 MiB but under the custom-bank 8 MiB route limit: it reaches auth (401), not 413.
    const custom = await request('/api/custom-banks/1/import', {
      headers: CSRF,
      body: { format: 'text', content: 'a'.repeat(2 * 1024 * 1024) },
    });
    expect(custom.status).toBe(401);
  });
});
