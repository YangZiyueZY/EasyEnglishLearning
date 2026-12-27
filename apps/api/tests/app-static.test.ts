import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { config } from '../src/config.ts';
import { applySchema, openDb, type DB } from '../src/db/client.ts';

describe('static SPA hosting', () => {
  const originalDist = config.webDistDir;
  let tmpDir = '';
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  let db: DB | null = null;

  afterEach(async () => {
    config.webDistDir = originalDist;
    if (app) {
      await app.close();
      app = null;
    }
    if (db) {
      db.close();
      db = null;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = '';
    }
  });

  it('serves dist assets, falls back to index.html for non-API GET paths, and keeps API 404 as JSON', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-dist-'));
    fs.mkdirSync(path.join(tmpDir, 'assets'));
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<!doctype html><html><body><div id="root">EE</div></body></html>');
    fs.writeFileSync(path.join(tmpDir, 'assets', 'app.js'), 'window.__ee = true;');
    config.webDistDir = tmpDir;
    db = openDb(':memory:');
    applySchema(db);
    app = await buildApp({ db });

    const rootRes = await app.inject({ method: 'GET', url: '/' });
    expect(rootRes.statusCode).toBe(200);
    expect(String(rootRes.headers['content-type'])).toContain('text/html');
    expect(rootRes.body).toContain('id="root"');
    expect(rootRes.headers['cache-control']).toBe('no-cache');
    expect(rootRes.headers['x-content-type-options']).toBe('nosniff');
    expect(rootRes.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(rootRes.headers['x-frame-options']).toBe('DENY');
    // SPA route fallback (including query string) returns index.html.
    const spaRes = await app.inject({ method: 'GET', url: '/learn/session/12?x=1' });
    expect(spaRes.statusCode).toBe(200);
    expect(spaRes.body).toContain('id="root"');
    expect(spaRes.headers['cache-control']).toBe('no-cache');
    // Real asset is served as-is.
    const assetRes = await app.inject({ method: 'GET', url: '/assets/app.js' });
    expect(assetRes.statusCode).toBe(200);
    expect(assetRes.body).toContain('window.__ee = true');
    expect(assetRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');

    // Versioned PDF fonts are immutable too.
    fs.mkdirSync(path.join(tmpDir, 'pdf-fonts'));
    fs.writeFileSync(path.join(tmpDir, 'pdf-fonts', 'noto-v1.woff2'), 'font');
    const fontRes = await app.inject({ method: 'GET', url: '/pdf-fonts/noto-v1.woff2' });
    expect(fontRes.statusCode).toBe(200);
    expect(fontRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    // API routes keep working and unknown API paths stay JSON 404 (not index.html).
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ ok: true });
    const apiMissing = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(apiMissing.statusCode).toBe(404);
    expect(String(apiMissing.headers['content-type'])).toContain('application/json');
    expect(apiMissing.json().error.code).toBe('NOT_FOUND');
    // Non-GET requests without the CSRF header are rejected before any routing.
    const postNoHeader = await app.inject({ method: 'POST', url: '/learn', payload: {} });
    expect(postNoHeader.statusCode).toBe(403);
    expect(postNoHeader.json().error.code).toBe('CSRF_HEADER_MISSING');
  });
});
