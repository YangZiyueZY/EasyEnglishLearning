import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import AdmZip from 'adm-zip';
import { afterEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.ts';
import { authed, call, makeHarness, makeWords, registerUser, seedBank, seedUserWord, type Harness } from './helpers.ts';

// ---------------------------------------------------------------------------
// Fixture builders (never touch the real data/source-books or data/cache dirs)
// ---------------------------------------------------------------------------

interface WordFixture { headword: string; meaningZh: string; pos?: string; phoneticUs?: string }

interface BookFixture {
  slug: string;
  version: string;
  zipUrl: string;
  zip: Buffer;
  title?: string;
  description?: string;
  sourceBookId?: string | null;
  sortOrder?: number;
  sha256?: string;
  fileSize?: number;
  wordCount?: number;
}

function youdaoEntry(word: WordFixture, rank: number) {
  return {
    headWord: word.headword,
    wordRank: rank,
    content: {
      word: {
        wordHead: word.headword,
        wordRank: rank,
        content: {
          usphone: word.phoneticUs ?? '',
          ukphone: word.phoneticUs ?? '',
          trans: [{ tranCn: word.meaningZh, pos: word.pos ?? 'n.' }],
          sentence: { sentences: [] },
        },
      },
    },
  };
}

function makeWordbookZip(words: WordFixture[], junkLines: string[] = []): Buffer {
  const zip = new AdmZip();
  const lines = words.map((word, index) => JSON.stringify(youdaoEntry(word, index + 1)));
  lines.push(...junkLines);
  zip.addFile('words.json', Buffer.from(lines.join('\n') + '\n', 'utf8'));
  return zip.toBuffer();
}

function sha256Of(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function manifestBook(book: BookFixture) {
  return {
    slug: book.slug,
    title: book.title ?? `词书 ${book.slug}`,
    description: book.description ?? `${book.slug} 描述`,
    sourceBookId: book.sourceBookId === undefined ? null : book.sourceBookId,
    sortOrder: book.sortOrder ?? 1,
    version: book.version,
    zipUrl: book.zipUrl,
    sha256: book.sha256 ?? sha256Of(book.zip),
    fileSize: book.fileSize ?? book.zip.length,
    wordCount: book.wordCount ?? 3,
  };
}

function manifestV2(books: ReturnType<typeof manifestBook>[], updatedAt = '2026-12-17T00:00:00.000Z'): string {
  return JSON.stringify({ schemaVersion: 2, updatedAt, books }, null, 2);
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Local HTTP fixture server
// ---------------------------------------------------------------------------

interface FixtureRequest { pathname: string; ifNoneMatch: string | null }

interface FixtureState {
  manifestBody: string | null;
  manifestEtag: string | null;
  manifestStatus: number;
  manifestDelayMs: number;
  files: Map<string, Buffer>;
  fileStatuses: Map<string, number>;
  fileDelays: Map<string, number>;
}

interface FixtureServer {
  baseUrl: string;
  manifestUrl: string;
  state: FixtureState;
  requests: FixtureRequest[];
  close(): Promise<void>;
}

async function startFixtureServer(): Promise<FixtureServer> {
  const state: FixtureState = {
    manifestBody: null,
    manifestEtag: null,
    manifestStatus: 0,
    manifestDelayMs: 0,
    files: new Map(),
    fileStatuses: new Map(),
    fileDelays: new Map(),
  };
  const requests: FixtureRequest[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const ifNoneMatchHeader = req.headers['if-none-match'];
    const ifNoneMatch = typeof ifNoneMatchHeader === 'string' ? ifNoneMatchHeader : null;
    requests.push({ pathname: url.pathname, ifNoneMatch });
    if (url.pathname === '/manifest.json') {
      const respond = (): void => {
        if (state.manifestStatus >= 400) {
          res.writeHead(state.manifestStatus, { 'content-type': 'text/plain' });
          res.end('manifest failure');
          return;
        }
        if (state.manifestBody === null) {
          res.writeHead(404);
          res.end('missing');
          return;
        }
        if (ifNoneMatch !== null && state.manifestEtag !== null && ifNoneMatch === state.manifestEtag) {
          res.writeHead(304, { ETag: state.manifestEtag });
          res.end();
          return;
        }
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (state.manifestEtag !== null) headers.ETag = state.manifestEtag;
        res.writeHead(200, headers);
        res.end(state.manifestBody);
      };
      if (state.manifestDelayMs > 0) setTimeout(respond, state.manifestDelayMs);
      else respond();
      return;
    }
    const status = state.fileStatuses.get(url.pathname);
    if (status !== undefined && status >= 400) {
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end('file failure');
      return;
    }
    const file = state.files.get(url.pathname);
    if (!file) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    const send = (): void => {
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(file.length) });
      res.end(file);
    };
    const delay = state.fileDelays.get(url.pathname) ?? 0;
    if (delay > 0) setTimeout(send, delay);
    else send();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture server failed to bind');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    manifestUrl: `${baseUrl}/manifest.json`,
    state,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// Harness / config isolation
// ---------------------------------------------------------------------------

let harness: Harness | null = null;
let server: FixtureServer | null = null;
let tmpRoot = '';

const savedConfig = {
  manifestUrl: config.wordbookManifestUrl,
  rawBase: config.wordbookRawBase,
  sourceBooksDir: config.sourceBooksDir,
  cacheDir: config.wordbookCacheDir,
  ttl: config.wordbookManifestTtlMs,
  timeout: config.wordbookDownloadTimeoutMs,
};

afterEach(async () => {
  if (harness) {
    await harness.close();
    harness = null;
  }
  if (server) {
    await server.close();
    server = null;
  }
  config.wordbookManifestUrl = savedConfig.manifestUrl;
  config.wordbookRawBase = savedConfig.rawBase;
  config.sourceBooksDir = savedConfig.sourceBooksDir;
  config.wordbookCacheDir = savedConfig.cacheDir;
  config.wordbookManifestTtlMs = savedConfig.ttl;
  config.wordbookDownloadTimeoutMs = savedConfig.timeout;
  if (tmpRoot) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    tmpRoot = '';
  }
});

interface Env {
  h: Harness;
  api: ReturnType<typeof authed>;
  user: { userId: number; cookie: string };
}

async function boot(opts: { manifestUrl?: string; startIso?: string } = {}): Promise<Env> {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-wb-'));
  config.sourceBooksDir = path.join(tmpRoot, 'source-books');
  fs.mkdirSync(config.sourceBooksDir, { recursive: true });
  config.wordbookCacheDir = path.join(tmpRoot, 'cache');
  config.wordbookManifestTtlMs = 60_000;
  config.wordbookDownloadTimeoutMs = 5_000;
  config.wordbookRawBase = '';
  config.wordbookManifestUrl = opts.manifestUrl ?? '';
  harness = await makeHarness(opts.startIso ?? '2026-03-01T04:00:00.000Z');
  const user = await registerUser(harness, 'alice');
  const api = authed(harness, user.cookie);
  return { h: harness, api, user };
}

function plusMs(date: Date, ms: number): string {
  return new Date(date.getTime() + ms).toISOString();
}

describe('GET /api/wordbooks: manifest cache, ETag and catalog', () => {
  it('lists catalog + own custom banks, serves cache within TTL, revalidates with ETag and refreshes on demand', async () => {
    server = await startFixtureServer();
    const zipA = makeWordbookZip([{ headword: 'alpha', meaningZh: '阿尔法' }, { headword: 'bravo', meaningZh: '好极了' }, { headword: 'charlie', meaningZh: '查理' }]);
    const zipB = makeWordbookZip([{ headword: 'delta', meaningZh: '三角洲' }, { headword: 'echo', meaningZh: '回声' }]);
    const bookA = manifestBook({ slug: 'book-a', title: '词书 A', description: 'A 描述', sourceBookId: 'SRC-A', version: 'v1', zipUrl: 'zips/a-v1.zip', zip: zipA, sortOrder: 2, wordCount: 3 });
    const bookB = manifestBook({ slug: 'book-b', title: '词书 B', description: 'B 描述', sourceBookId: null, version: 'v1', zipUrl: `${server.baseUrl}/zips/b-v1.zip`, zip: zipB, sortOrder: 1, wordCount: 2 });
    server.state.manifestBody = manifestV2([bookA, bookB]);
    server.state.manifestEtag = '"m1"';
    const env = await boot({ manifestUrl: server.manifestUrl });
    const bob = await registerUser(env.h, 'bob');
    const aliceC1 = seedBank(env.h, { slug: 'custom-alice-1', kind: 'custom', ownerUserId: env.user.userId, title: 'A1', words: makeWords(1, 'a') });
    const aliceC2 = seedBank(env.h, { slug: 'custom-alice-2', kind: 'custom', ownerUserId: env.user.userId, title: 'A2', words: makeWords(2, 'b') });
    const bobC = seedBank(env.h, { slug: 'custom-bob-1', kind: 'custom', ownerUserId: bob.userId, title: 'B1', words: makeWords(1, 'c') });
    const manifestCalls = (): number => server!.requests.filter((r) => r.pathname === '/manifest.json').length;
    const t0 = env.h.now.toISOString();

    const res = await env.api.get('/api/wordbooks');
    expect(res.status).toBe(200);
    expect(res.body.manifest).toEqual({ source: 'remote', fetchedAt: t0, stale: false, error: null });
    expect(res.body.catalog.map((b: { slug: string }) => b.slug)).toEqual(['book-b', 'book-a']);
    expect(res.body.catalog[1]).toEqual({
      slug: 'book-a', title: '词书 A', description: 'A 描述', sourceBookId: 'SRC-A', sortOrder: 2, version: 'v1',
      zipUrl: 'zips/a-v1.zip', sha256: sha256Of(zipA), fileSize: zipA.length, wordCount: 3, status: 'idle',
      bankId: null, downloadedAt: null, lastError: null, updateAvailable: false, bankWordCount: null,
    });
    expect(res.body.catalog[0]).toMatchObject({ slug: 'book-b', title: '词书 B', sourceBookId: null, zipUrl: `${server.baseUrl}/zips/b-v1.zip`, sortOrder: 1, status: 'idle' });
    expect(res.body.customBanks.map((b: { id: number }) => b.id)).toEqual([aliceC2.bankId, aliceC1.bankId]);
    expect(res.body.customBanks[0]).toMatchObject({
      id: aliceC2.bankId, slug: 'custom-alice-2', title: 'A2', kind: 'custom', ownerUserId: env.user.userId, version: null, wordCount: 2,
    });
    expect(res.body.customBanks.some((b: { id: number }) => b.id === bobC.bankId)).toBe(false);
    expect(manifestCalls()).toBe(1);

    // Within TTL: served from cache without touching the network.
    env.h.setNow(plusMs(env.h.now, 30_000));
    const cached = await env.api.get('/api/wordbooks');
    expect(cached.status).toBe(200);
    expect(cached.body.manifest).toEqual({ source: 'cache', fetchedAt: t0, stale: false, error: null });
    expect(manifestCalls()).toBe(1);

    // Forced refresh sends If-None-Match and handles 304: content stays, fetchedAt moves forward.
    env.h.setNow(plusMs(env.h.now, 120_000));
    const tRefresh = env.h.now.toISOString();
    const refreshed = await env.api.get('/api/wordbooks?refresh=1');
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.manifest).toEqual({ source: 'cache', fetchedAt: tRefresh, stale: false, error: null });
    expect(manifestCalls()).toBe(2);
    expect(server.requests.filter((r) => r.pathname === '/manifest.json')[1]!.ifNoneMatch).toBe('"m1"');
    expect(refreshed.body.catalog.map((b: { slug: string }) => b.slug)).toEqual(['book-b', 'book-a']);

    // POST refresh also forces revalidation (304) and enforces CSRF/auth.
    env.h.setNow(plusMs(env.h.now, 120_000));
    const tPost = env.h.now.toISOString();
    const postRefresh = await env.api.post('/api/wordbooks/refresh');
    expect(postRefresh.status).toBe(200);
    expect(postRefresh.body.manifest).toEqual({ source: 'cache', fetchedAt: tPost, stale: false, error: null });
    expect(manifestCalls()).toBe(3);
    const noCsrf = await call(env.h, 'POST', '/api/wordbooks/refresh', { cookie: env.user.cookie, body: {}, csrf: false });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.error.code).toBe('CSRF_HEADER_MISSING');
    const anon = await call(env.h, 'GET', '/api/wordbooks');
    expect(anon.status).toBe(401);

    // Other users only see their own custom banks.
    const bobList = await authed(env.h, bob.cookie).get('/api/wordbooks');
    expect(bobList.status).toBe(200);
    expect(bobList.body.customBanks.map((b: { id: number }) => b.id)).toEqual([bobC.bankId]);

    // New remote manifest (ETag changed): catalog metadata updates after TTL, without touching bank data.
    const bookAv2 = manifestBook({ slug: 'book-a', title: '词书 A', description: 'A 描述 v2', sourceBookId: 'SRC-A', version: 'v2', zipUrl: 'zips/a-v2.zip', zip: zipA, sortOrder: 2, wordCount: 3 });
    server.state.manifestBody = manifestV2([bookAv2, bookB], '2026-12-18T00:00:00.000Z');
    server.state.manifestEtag = '"m2"';
    env.h.setNow(plusMs(env.h.now, 120_000));
    const tNew = env.h.now.toISOString();
    const updated = await env.api.get('/api/wordbooks');
    expect(updated.status).toBe(200);
    expect(updated.body.manifest).toEqual({ source: 'remote', fetchedAt: tNew, stale: false, error: null });
    expect(manifestCalls()).toBe(4);
    expect(server.requests.filter((r) => r.pathname === '/manifest.json')[3]!.ifNoneMatch).toBe('"m1"');
    expect(updated.body.catalog.find((b: { slug: string }) => b.slug === 'book-a')).toMatchObject({ version: 'v2', description: 'A 描述 v2', updateAvailable: false, status: 'idle' });
  });

  it('falls back to stale cache on remote failure/timeout, then to the local manifest, and returns 503 when nothing is available', async () => {
    server = await startFixtureServer();
    const remoteBook = manifestBook({ slug: 'remote-book', title: '远程词书', version: 'v1', zipUrl: 'zips/remote.zip', zip: makeWordbookZip([{ headword: 'r1', meaningZh: '远1' }, { headword: 'r2', meaningZh: '远2' }, { headword: 'r3', meaningZh: '远3' }]), sortOrder: 1, wordCount: 3 });
    server.state.manifestBody = manifestV2([remoteBook]);
    server.state.manifestEtag = '"r1"';
    const env = await boot({ manifestUrl: server.manifestUrl });
    const first = await env.api.get('/api/wordbooks');
    expect(first.status).toBe(200);
    expect(first.body.manifest.source).toBe('remote');
    const cachedAt = first.body.manifest.fetchedAt as string;

    // TTL expired + remote HTTP 500 -> stale cache with error.
    env.h.setNow(plusMs(env.h.now, 120_000));
    server.state.manifestStatus = 500;
    const stale = await env.api.get('/api/wordbooks');
    expect(stale.status).toBe(200);
    expect(stale.body.manifest.source).toBe('cache');
    expect(stale.body.manifest.stale).toBe(true);
    expect(stale.body.manifest.fetchedAt).toBe(cachedAt);
    expect(typeof stale.body.manifest.error).toBe('string');
    expect(stale.body.manifest.error.length).toBeGreaterThan(0);
    expect(stale.body.catalog.map((b: { slug: string }) => b.slug)).toEqual(['remote-book']);

    // Forced refresh also falls back to the cache when the remote fails.
    const refreshed = await env.api.post('/api/wordbooks/refresh');
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.manifest).toMatchObject({ source: 'cache', stale: true, fetchedAt: cachedAt });
    expect(refreshed.body.manifest.error).toBeTruthy();

    // Slow remote (> timeout) -> stale cache with an error; no hang.
    server.state.manifestStatus = 0;
    server.state.manifestEtag = '"slow"';
    server.state.manifestDelayMs = 400;
    config.wordbookDownloadTimeoutMs = 80;
    const timedOut = await env.api.get('/api/wordbooks?refresh=1');
    expect(timedOut.status).toBe(200);
    expect(timedOut.body.manifest.source).toBe('cache');
    expect(timedOut.body.manifest.stale).toBe(true);
    expect(timedOut.body.manifest.error).toBeTruthy();
    server.state.manifestDelayMs = 0;
    config.wordbookDownloadTimeoutMs = 5_000;

    // Invalid manifest payload (v1 array) -> stale cache, never crashes.
    server.state.manifestBody = JSON.stringify([{ slug: 'legacy' }]);
    server.state.manifestEtag = '"bad"';
    const invalid = await env.api.get('/api/wordbooks?refresh=1');
    expect(invalid.status).toBe(200);
    expect(invalid.body.manifest).toMatchObject({ source: 'cache', stale: true });
    expect(invalid.body.manifest.error).toBeTruthy();
    expect(invalid.body.catalog.map((b: { slug: string }) => b.slug)).toEqual(['remote-book']);

    // No cache + remote invalid -> local manifest fallback.
    env.h.db.prepare(`DELETE FROM app_meta WHERE key LIKE 'wordbook.manifest.%'`).run();
    const localZip = makeWordbookZip([{ headword: 'localword', meaningZh: '本地词' }]);
    fs.writeFileSync(path.join(config.sourceBooksDir, 'local-book.zip'), localZip);
    const localBook = manifestBook({ slug: 'local-book', title: '本地词书', version: 'local-v1', zipUrl: 'data/source-books/local-book.zip', zip: localZip, sortOrder: 1, wordCount: 1 });
    fs.writeFileSync(path.join(config.sourceBooksDir, 'manifest.json'), manifestV2([localBook]), 'utf8');
    const local = await env.api.get('/api/wordbooks');
    expect(local.status).toBe(200);
    expect(local.body.manifest.source).toBe('local');
    expect(local.body.manifest.stale).toBe(true);
    expect(local.body.manifest.error).toBeTruthy();
    expect(local.body.catalog.map((b: { slug: string }) => b.slug)).toEqual(['local-book']);
    expect(local.body.catalog[0]).toMatchObject({ status: 'idle', bankId: null, version: 'local-v1', wordCount: 1, zipUrl: 'data/source-books/local-book.zip' });

    // No cache + no valid local manifest -> 503 MANIFEST_UNAVAILABLE.
    fs.rmSync(path.join(config.sourceBooksDir, 'manifest.json'));
    const unavailable = await env.api.get('/api/wordbooks');
    expect(unavailable.status).toBe(503);
    expect(unavailable.body.error.code).toBe('MANIFEST_UNAVAILABLE');
    const unavailableRefresh = await env.api.post('/api/wordbooks/refresh');
    expect(unavailableRefresh.status).toBe(503);
    expect(unavailableRefresh.body.error.code).toBe('MANIFEST_UNAVAILABLE');

    // Remote recovers -> fresh remote manifest again.
    server.state.manifestBody = manifestV2([remoteBook]);
    server.state.manifestEtag = '"recovered"';
    const recovered = await env.api.get('/api/wordbooks?refresh=1');
    expect(recovered.status).toBe(200);
    expect(recovered.body.manifest).toMatchObject({ source: 'remote', stale: false, error: null });
    expect(recovered.body.catalog.map((b: { slug: string }) => b.slug)).toEqual(['remote-book']);
  });
});

describe('POST /api/wordbooks/catalog/:slug/select', () => {
  it('downloads, verifies, caches, imports, becomes current bank, and concurrent selects share one download', async () => {
    server = await startFixtureServer();
    const zipA = makeWordbookZip([
      { headword: 'apple', meaningZh: '苹果', pos: 'n.', phoneticUs: 'ˈæpl' },
      { headword: 'banana', meaningZh: '香蕉' },
      { headword: 'cherry', meaningZh: '樱桃' },
    ]);
    const zipB = makeWordbookZip([{ headword: 'delta', meaningZh: '三角洲' }, { headword: 'echo', meaningZh: '回声' }]);
    const bookA = manifestBook({ slug: 'book-a', title: '词书 A', description: 'A 描述', sourceBookId: 'SRC-A', version: 'v1', zipUrl: 'zips/a-v1.zip', zip: zipA, sortOrder: 1, wordCount: 3 });
    const bookB = manifestBook({ slug: 'book-b', title: '词书 B', version: 'v1', zipUrl: 'files/b-v1.zip', zip: zipB, sortOrder: 2, wordCount: 2 });
    server.state.manifestBody = manifestV2([bookA, bookB]);
    server.state.files.set('/zips/a-v1.zip', zipA);
    const env = await boot({ manifestUrl: server.manifestUrl });
    server.state.files.set('/raw/files/b-v1.zip', zipB);
    server.state.fileDelays.set('/raw/files/b-v1.zip', 150);
    const aliceCustom = seedBank(env.h, { slug: 'custom-alice', kind: 'custom', ownerUserId: env.user.userId, title: '我的词库', words: makeWords(1, 'x') });
    const setCustom = await env.api.patch('/api/settings', { currentBankId: aliceCustom.bankId });
    expect(setCustom.status).toBe(200);

    const listed = await env.api.get('/api/wordbooks');
    expect(listed.status).toBe(200);
    expect(listed.body.catalog.find((b: { slug: string }) => b.slug === 'book-a')).toMatchObject({ status: 'idle', bankId: null, bankWordCount: null });

    const selected = await env.api.post('/api/wordbooks/catalog/book-a/select');
    expect(selected.status).toBe(200);
    const bank = selected.body.bank;
    const catalog = selected.body.catalog;
    expect(bank).toMatchObject({ slug: 'book-a', title: '词书 A', description: 'A 描述', wordCount: 3, kind: 'official', ownerUserId: null, version: 'v1' });
    expect(catalog).toMatchObject({
      slug: 'book-a', title: '词书 A', version: 'v1', zipUrl: 'zips/a-v1.zip', sha256: sha256Of(zipA), fileSize: zipA.length,
      wordCount: 3, status: 'ready', bankId: bank.id, lastError: null, updateAvailable: false, bankWordCount: 3,
      downloadedAt: env.h.now.toISOString(),
    });

    const bankRow = env.h.db.prepare('SELECT * FROM banks WHERE id = ?').get(bank.id) as any;
    expect(bankRow).toMatchObject({ slug: 'book-a', kind: 'official', owner_user_id: null, version: 'v1', title: '词书 A', description: 'A 描述', source_book_id: 'SRC-A', sort_order: 1 });
    const words = env.h.db.prepare('SELECT * FROM words WHERE bank_id = ? ORDER BY rank, id').all(bank.id) as any[];
    expect(words.map((w) => w.headword)).toEqual(['apple', 'banana', 'cherry']);
    expect(words[0]).toMatchObject({ normalized: 'apple', phonetic_us: 'ˈæpl', meaning_zh: '苹果', pos: 'n.', enrichment_status: 'done' });
    expect(JSON.parse(words[0].definitions_json)).toEqual([{ zh: '苹果', pos: 'n.' }]);
    const catRow = env.h.db.prepare('SELECT * FROM wordbook_catalog WHERE slug = ?').get('book-a') as any;
    expect(catRow).toMatchObject({ status: 'ready', bank_id: bank.id, version: 'v1', last_error: null, zip_url: 'zips/a-v1.zip', sha256: sha256Of(zipA), file_size: zipA.length, word_count: 3 });
    expect((await env.api.get('/api/auth/me')).body.settings.currentBankId).toBe(bank.id);

    // Cache file lives at <cacheDir>/<slug>/<version>/<basename>; the .part file is gone.
    const cacheFile = path.join(config.wordbookCacheDir, 'book-a', 'v1', 'a-v1.zip');
    expect(fs.existsSync(cacheFile)).toBe(true);
    expect(fs.readFileSync(cacheFile).equals(zipA)).toBe(true);
    expect(fs.readdirSync(path.dirname(cacheFile))).toEqual(['a-v1.zip']);

    // The newly imported bank is usable through the existing APIs.
    const home = await env.api.get(`/api/banks/${bank.id}/home`);
    expect(home.status).toBe(200);
    expect(home.body.bank).toMatchObject({ id: bank.id, slug: 'book-a', kind: 'official', ownerUserId: null, version: 'v1', wordCount: 3 });
    expect(home.body.stats.unseen).toBe(3);
    const listed2 = await env.api.get('/api/wordbooks');
    expect(listed2.body.catalog.find((b: { slug: string }) => b.slug === 'book-a')).toMatchObject({ status: 'ready', bankId: bank.id, bankWordCount: 3, updateAvailable: false });

    // Re-selecting an already current bank is idempotent and does not download again.
    const zipCount = (): number => server!.requests.filter((r) => r.pathname === '/zips/a-v1.zip').length;
    expect(zipCount()).toBe(1);
    const again = await env.api.post('/api/wordbooks/catalog/book-a/select');
    expect(again.status).toBe(200);
    expect(again.body.bank.id).toBe(bank.id);
    expect(zipCount()).toBe(1);

    // Single-flight: concurrent selects for book-b (raw-base URL, slow zip) share one download.
    const bob = await registerUser(env.h, 'bob');
    const bobApi = authed(env.h, bob.cookie);
    // Relative zipUrl with WORD_BOOK_RAW_BASE set resolves to <rawBase>/<zipUrl>.
    config.wordbookRawBase = `${server.baseUrl}/raw/`;
    const p1 = env.api.post('/api/wordbooks/catalog/book-b/select');
    const p2 = bobApi.post('/api/wordbooks/catalog/book-b/select');
    const p3 = bobApi.post('/api/wordbooks/catalog/book-b/select');
    const results = await Promise.all([p1, p2, p3]);
    for (const result of results) {
      expect(result.status).toBe(200);
      expect(result.body.bank.slug).toBe('book-b');
      expect(result.body.bank.id).toBe(results[0]!.body.bank.id);
      expect(result.body.catalog).toMatchObject({ status: 'ready', bankId: results[0]!.body.bank.id, updateAvailable: false, bankWordCount: 2 });
    }
    const bId = results[0]!.body.bank.id as number;
    expect(server.requests.filter((r) => r.pathname === '/raw/files/b-v1.zip')).toHaveLength(1);
    expect(fs.existsSync(path.join(config.wordbookCacheDir, 'book-b', 'v1', 'b-v1.zip'))).toBe(true);
    expect((await env.api.get('/api/auth/me')).body.settings.currentBankId).toBe(bId);
    expect((await bobApi.get('/api/auth/me')).body.settings.currentBankId).toBe(bId);

    // Unknown slug -> 404; missing CSRF / auth are enforced.
    const missing = await env.api.post('/api/wordbooks/catalog/no-such-book/select');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('WORD_BOOK_NOT_FOUND');
    const noCsrf = await call(env.h, 'POST', '/api/wordbooks/catalog/book-a/select', { cookie: env.user.cookie, body: {}, csrf: false });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.error.code).toBe('CSRF_HEADER_MISSING');
    const anon = await call(env.h, 'POST', '/api/wordbooks/catalog/book-a/select', { body: {} });
    expect(anon.status).toBe(401);
  });

  it('rejects bad archives and download failures without creating banks, keeps the catalog failed and cleans temp files', async () => {
    server = await startFixtureServer();
    const goodZip = makeWordbookZip([{ headword: 'ok', meaningZh: '好' }]);
    const badZipBytes = Buffer.from('this is not a zip file', 'utf8');
    const zeroWordsZip = makeWordbookZip([], ['not json', JSON.stringify({ headWord: '' })]);
    const books = [
      manifestBook({ slug: 'bad-size', version: 'v1', zipUrl: 'zips/good.zip', zip: goodZip, fileSize: goodZip.length + 1, wordCount: 1 }),
      manifestBook({ slug: 'bad-sha', version: 'v1', zipUrl: 'zips/good.zip', zip: goodZip, sha256: '0'.repeat(64), fileSize: goodZip.length, wordCount: 1 }),
      manifestBook({ slug: 'bad-zip', version: 'v1', zipUrl: 'zips/notzip.bin', zip: badZipBytes, wordCount: 1 }),
      manifestBook({ slug: 'zero-words', version: 'v1', zipUrl: 'zips/zero.zip', zip: zeroWordsZip, wordCount: 0 }),
      manifestBook({ slug: 'dl-500', version: 'v1', zipUrl: 'zips/err.zip', zip: goodZip, wordCount: 1 }),
      manifestBook({ slug: 'dl-missing', version: 'v1', zipUrl: 'zips/none.zip', zip: goodZip, wordCount: 1 }),
    ];
    server.state.manifestBody = manifestV2(books);
    server.state.files.set('/zips/good.zip', goodZip);
    server.state.files.set('/zips/notzip.bin', badZipBytes);
    server.state.files.set('/zips/zero.zip', zeroWordsZip);
    server.state.fileStatuses.set('/zips/err.zip', 500);
    const env = await boot({ manifestUrl: server.manifestUrl });

    const cases: Array<[string, string]> = [
      ['bad-size', 'WORD_BOOK_INVALID'],
      ['bad-sha', 'WORD_BOOK_INVALID'],
      ['bad-zip', 'WORD_BOOK_INVALID'],
      ['zero-words', 'WORD_BOOK_INVALID'],
      ['dl-500', 'WORD_BOOK_DOWNLOAD_FAILED'],
      ['dl-missing', 'WORD_BOOK_DOWNLOAD_FAILED'],
    ];
    for (const [slug, code] of cases) {
      const res = await env.api.post(`/api/wordbooks/catalog/${slug}/select`);
      expect(res.status, slug).toBe(502);
      expect(res.body.error.code, slug).toBe(code);
      const cat = env.h.db.prepare('SELECT * FROM wordbook_catalog WHERE slug = ?').get(slug) as any;
      expect(cat.status, slug).toBe('failed');
      expect(typeof cat.last_error, slug).toBe('string');
      expect(cat.last_error.length, slug).toBeGreaterThan(0);
      expect(cat.bank_id, slug).toBeNull();
      expect(env.h.db.prepare('SELECT id FROM banks WHERE slug = ?').get(slug), slug).toBeUndefined();
    }
    // No partial artifacts left behind by failed downloads.
    const leftovers = listFilesRecursive(config.wordbookCacheDir);
    expect(leftovers.filter((f) => f.endsWith('.part'))).toEqual([]);
    expect(leftovers.filter((f) => f.endsWith('.zip') || f.endsWith('.bin'))).toEqual([]);
    // Current bank never changed because no download/select succeeded.
    expect((await env.api.get('/api/auth/me')).body.settings.currentBankId).toBeNull();

    // A catalog row stuck in downloading without a live download is stale and reset on listing.
    env.h.db.prepare(`UPDATE wordbook_catalog SET status = 'downloading', last_error = NULL WHERE slug = 'dl-500'`).run();
    const listed = await env.api.get('/api/wordbooks');
    expect(listed.status).toBe(200);
    const stale = listed.body.catalog.find((b: { slug: string }) => b.slug === 'dl-500');
    expect(stale.status).toBe('failed');
    expect(stale.lastError).toBeTruthy();
  });

  it('marks updateAvailable after a manifest version change, keeps old data until select, and updates in place preserving ids and progress', async () => {
    server = await startFixtureServer();
    const v1Zip = makeWordbookZip([
      { headword: 'apple', meaningZh: '苹果 v1' },
      { headword: 'banana', meaningZh: '香蕉 v1' },
      { headword: 'cherry', meaningZh: '樱桃 v1' },
    ]);
    const v2Zip = makeWordbookZip([
      { headword: 'apple', meaningZh: '苹果 v2' },
      { headword: 'date', meaningZh: '枣 v2' },
      { headword: 'elder', meaningZh: '接骨木 v2' },
    ]);
    const v1Book = manifestBook({ slug: 'book-a', title: '词书 A', version: 'v1', zipUrl: 'zips/a-v1.zip', zip: v1Zip, sortOrder: 1, wordCount: 3 });
    server.state.manifestBody = manifestV2([v1Book], '2026-12-17T00:00:00.000Z');
    server.state.manifestEtag = '"v1"';
    server.state.files.set('/zips/a-v1.zip', v1Zip);
    server.state.files.set('/zips/a-v2.zip', v2Zip);
    const env = await boot({ manifestUrl: server.manifestUrl });

    const first = await env.api.post('/api/wordbooks/catalog/book-a/select');
    expect(first.status).toBe(200);
    const bankId: number = first.body.bank.id;
    const v1Words = env.h.db.prepare('SELECT id, normalized, meaning_zh FROM words WHERE bank_id = ? ORDER BY id').all(bankId) as Array<{ id: number; normalized: string; meaning_zh: string }>;
    expect(v1Words.map((w) => w.normalized)).toEqual(['apple', 'banana', 'cherry']);
    const appleId = v1Words.find((w) => w.normalized === 'apple')!.id;
    const bananaId = v1Words.find((w) => w.normalized === 'banana')!.id;
    const cherryId = v1Words.find((w) => w.normalized === 'cherry')!.id;
    seedUserWord(env.h, { userId: env.user.userId, bankId, wordId: appleId, status: 'known' });
    seedUserWord(env.h, { userId: env.user.userId, bankId, wordId: cherryId, status: 'learning', learnedOn: '2026-02-28', firstHeardAt: '2026-02-28T04:00:00.000Z' });
    const custom = seedBank(env.h, { slug: 'custom-keep', kind: 'custom', ownerUserId: env.user.userId, title: '保持当前', words: makeWords(1, 'k') });
    await env.api.patch('/api/settings', { currentBankId: custom.bankId });
    const currentBank = (): number | null => (env.h.db.prepare('SELECT current_bank_id AS id FROM user_settings WHERE user_id = ?').get(env.user.userId) as { id: number | null }).id;

    // A new manifest version is published: catalog reflects it, bank data is untouched.
    const v2Book = manifestBook({ slug: 'book-a', title: '词书 A', version: 'v2', zipUrl: 'zips/a-v2.zip', zip: v2Zip, sortOrder: 1, wordCount: 3 });
    env.h.setNow(plusMs(env.h.now, 120_000));
    server.state.manifestBody = manifestV2([v2Book], '2026-12-17T01:00:00.000Z');
    server.state.manifestEtag = '"v2"';
    const refreshed = await env.api.post('/api/wordbooks/refresh');
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.manifest.source).toBe('remote');
    expect(refreshed.body.catalog.find((b: { slug: string }) => b.slug === 'book-a')).toMatchObject({ version: 'v2', status: 'ready', bankId, updateAvailable: true, bankWordCount: 3 });
    expect((env.h.db.prepare('SELECT version FROM banks WHERE id = ?').get(bankId) as any).version).toBe('v1');
    expect((env.h.db.prepare('SELECT meaning_zh FROM words WHERE id = ?').get(appleId) as any).meaning_zh).toBe('苹果 v1');
    expect((env.h.db.prepare(`SELECT COUNT(*) AS c FROM words WHERE bank_id = ? AND normalized = 'date'`).get(bankId) as any).c).toBe(0);
    expect(currentBank()).toBe(custom.bankId);

    // Failed attempt: old data/version stays, current bank is not switched, catalog records the failure.
    server.state.fileStatuses.set('/zips/a-v2.zip', 500);
    const failed = await env.api.post('/api/wordbooks/catalog/book-a/select');
    expect(failed.status).toBe(502);
    expect(failed.body.error.code).toBe('WORD_BOOK_DOWNLOAD_FAILED');
    const failedRow = env.h.db.prepare('SELECT * FROM wordbook_catalog WHERE slug = ?').get('book-a') as any;
    expect(failedRow).toMatchObject({ status: 'failed', bank_id: bankId, version: 'v2' });
    expect(typeof failedRow.last_error).toBe('string');
    expect(failedRow.last_error.length).toBeGreaterThan(0);
    expect((env.h.db.prepare('SELECT version FROM banks WHERE id = ?').get(bankId) as any).version).toBe('v1');
    expect((env.h.db.prepare('SELECT meaning_zh FROM words WHERE id = ?').get(appleId) as any).meaning_zh).toBe('苹果 v1');
    expect((env.h.db.prepare(`SELECT COUNT(*) AS c FROM words WHERE bank_id = ? AND normalized = 'date'`).get(bankId) as any).c).toBe(0);
    expect(currentBank()).toBe(custom.bankId);
    const afterFail = await env.api.get('/api/wordbooks');
    expect(afterFail.body.catalog.find((b: { slug: string }) => b.slug === 'book-a')).toMatchObject({ status: 'failed', updateAvailable: true, bankId, bankWordCount: 3 });

    // Succeeding select updates the same bank in place: ids/progress preserved, new words appended, removed words kept.
    server.state.fileStatuses.delete('/zips/a-v2.zip');
    const updated = await env.api.post('/api/wordbooks/catalog/book-a/select');
    expect(updated.status).toBe(200);
    expect(updated.body.bank).toMatchObject({ id: bankId, version: 'v2', wordCount: 5, kind: 'official' });
    expect(updated.body.catalog).toMatchObject({ status: 'ready', version: 'v2', bankId, updateAvailable: false, bankWordCount: 5, wordCount: 3, lastError: null });
    const v2Words = env.h.db.prepare('SELECT id, normalized, meaning_zh FROM words WHERE bank_id = ? ORDER BY normalized').all(bankId) as Array<{ id: number; normalized: string; meaning_zh: string }>;
    expect(v2Words.map((w) => w.normalized)).toEqual(['apple', 'banana', 'cherry', 'date', 'elder']);
    const byNorm = new Map(v2Words.map((w) => [w.normalized, w]));
    expect(byNorm.get('apple')!.id).toBe(appleId);
    expect(byNorm.get('apple')!.meaning_zh).toBe('苹果 v2');
    expect(byNorm.get('banana')!.id).toBe(bananaId);
    expect(byNorm.get('cherry')!.id).toBe(cherryId);
    expect(byNorm.get('cherry')!.meaning_zh).toBe('樱桃 v1');
    expect(byNorm.get('date')!.id).toBeGreaterThan(cherryId);
    expect(byNorm.get('elder')!.id).toBeGreaterThan(cherryId);
    const progress = env.h.db.prepare('SELECT word_id, status FROM user_words WHERE user_id = ? AND bank_id = ? ORDER BY word_id').all(env.user.userId, bankId) as Array<{ word_id: number; status: string }>;
    expect(progress).toEqual([{ word_id: appleId, status: 'known' }, { word_id: cherryId, status: 'learning' }]);
    expect(currentBank()).toBe(bankId);
    expect(fs.existsSync(path.join(config.wordbookCacheDir, 'book-a', 'v2', 'a-v2.zip'))).toBe(true);
    // Listing now shows no update pending.
    const listed = await env.api.get('/api/wordbooks');
    expect(listed.body.catalog.find((b: { slug: string }) => b.slug === 'book-a')).toMatchObject({ version: 'v2', status: 'ready', updateAvailable: false, bankWordCount: 5 });
  });

  it('links existing official banks via the local manifest and can select local seed zips while remote is unreachable', async () => {
    const env = await boot({ manifestUrl: 'http://127.0.0.1:1/manifest.json' });
    config.wordbookDownloadTimeoutMs = 800;
    const existingZip = makeWordbookZip([
      { headword: 'keepone', meaningZh: '保留一' },
      { headword: 'keeptwo', meaningZh: '保留二' },
      { headword: 'newinzip', meaningZh: '新增词' },
    ]);
    const localZip = makeWordbookZip([{ headword: 'localone', meaningZh: '本地一' }]);
    const bank = seedBank(env.h, {
      slug: 'existing-book', title: '原有词书', description: '旧数据', sortOrder: 1,
      words: [
        { headword: 'keepone', meaningZh: '保留一 old' },
        { headword: 'keeptwo', meaningZh: '保留二 old' },
        { headword: 'oldonly', meaningZh: '仅旧版' },
      ],
    });
    const oldIds = bank.wordIds;
    seedUserWord(env.h, { userId: env.user.userId, bankId: bank.bankId, wordId: oldIds[0]!, status: 'known' });
    const books = [
      manifestBook({ slug: 'existing-book', title: '原有词书', description: '新描述', version: 'local-v1', zipUrl: 'data/source-books/existing.zip', zip: existingZip, sortOrder: 1, wordCount: 3 }),
      manifestBook({ slug: 'local-only', title: '本地新书', version: 'local-v1', zipUrl: 'data/source-books/local.zip', zip: localZip, sortOrder: 2, wordCount: 1 }),
    ];
    fs.writeFileSync(path.join(config.sourceBooksDir, 'manifest.json'), manifestV2(books), 'utf8');
    fs.writeFileSync(path.join(config.sourceBooksDir, 'existing.zip'), existingZip);
    fs.writeFileSync(path.join(config.sourceBooksDir, 'local.zip'), localZip);

    const listed = await env.api.get('/api/wordbooks');
    expect(listed.status).toBe(200);
    expect(listed.body.manifest.source).toBe('local');
    expect(listed.body.manifest.stale).toBe(true);
    expect(listed.body.manifest.error).toBeTruthy();
    const existingEntry = listed.body.catalog.find((b: { slug: string }) => b.slug === 'existing-book');
    expect(existingEntry).toMatchObject({
      status: 'ready', bankId: bank.bankId, version: 'local-v1', updateAvailable: false, bankWordCount: 3, wordCount: 3,
      downloadedAt: env.h.now.toISOString(), lastError: null,
    });
    const localEntry = listed.body.catalog.find((b: { slug: string }) => b.slug === 'local-only');
    expect(localEntry).toMatchObject({ status: 'idle', bankId: null, version: 'local-v1', updateAvailable: false, bankWordCount: null });
    // The pre-existing official bank's version is backfilled from the local manifest.
    expect((env.h.db.prepare('SELECT version FROM banks WHERE id = ?').get(bank.bankId) as any).version).toBe('local-v1');

    // Selecting the current-version bank does not download or touch its words/progress.
    const first = await env.api.post('/api/wordbooks/catalog/existing-book/select');
    expect(first.status).toBe(200);
    expect(first.body.bank).toMatchObject({ id: bank.bankId, slug: 'existing-book', version: 'local-v1', wordCount: 3 });
    expect(first.body.catalog).toMatchObject({ status: 'ready', version: 'local-v1', updateAvailable: false, bankWordCount: 3 });
    const idsAfter = (env.h.db.prepare('SELECT id FROM words WHERE bank_id = ? ORDER BY id').all(bank.bankId) as Array<{ id: number }>).map((w) => w.id);
    expect(idsAfter).toEqual(oldIds);
    expect((env.h.db.prepare('SELECT meaning_zh FROM words WHERE id = ?').get(oldIds[0]) as any).meaning_zh).toBe('保留一 old');
    expect((env.h.db.prepare(`SELECT COUNT(*) AS c FROM words WHERE bank_id = ? AND normalized = 'newinzip'`).get(bank.bankId) as any).c).toBe(0);
    expect((env.h.db.prepare('SELECT current_bank_id AS id FROM user_settings WHERE user_id = ?').get(env.user.userId) as any).id).toBe(bank.bankId);

    // Selecting a not-yet-downloaded local book uses the seed zip when the remote download fails.
    const second = await env.api.post('/api/wordbooks/catalog/local-only/select');
    expect(second.status).toBe(200);
    expect(second.body.bank).toMatchObject({ slug: 'local-only', title: '本地新书', kind: 'official', version: 'local-v1', wordCount: 1 });
    expect(second.body.catalog).toMatchObject({ status: 'ready', version: 'local-v1', bankId: second.body.bank.id, updateAvailable: false, bankWordCount: 1, lastError: null });
    expect((env.h.db.prepare('SELECT current_bank_id AS id FROM user_settings WHERE user_id = ?').get(env.user.userId) as any).id).toBe(second.body.bank.id);
    expect(fs.existsSync(path.join(config.wordbookCacheDir, 'local-only', 'local-v1', 'local.zip'))).toBe(true);
  });
  it('rolls back the import transaction when writing words fails and keeps the old version usable until a retry succeeds', async () => {
    server = await startFixtureServer();
    const v1Zip = makeWordbookZip([{ headword: 'apple', meaningZh: '苹果 v1' }, { headword: 'banana', meaningZh: '香蕉 v1' }, { headword: 'cherry', meaningZh: '樱桃 v1' }]);
    const v2Zip = makeWordbookZip([{ headword: 'apple', meaningZh: '苹果 v2' }, { headword: 'date', meaningZh: '枣 v2' }, { headword: 'elder', meaningZh: '接骨木 v2' }]);
    const v1Book = manifestBook({ slug: 'tx-book', version: 'v1', zipUrl: 'zips/tx-v1.zip', zip: v1Zip, sortOrder: 1, wordCount: 3 });
    server.state.manifestBody = manifestV2([v1Book], '2026-12-17T00:00:00.000Z');
    server.state.manifestEtag = '"tx1"';
    server.state.files.set('/zips/tx-v1.zip', v1Zip);
    server.state.files.set('/zips/tx-v2.zip', v2Zip);
    const env = await boot({ manifestUrl: server.manifestUrl });
    const first = await env.api.post('/api/wordbooks/catalog/tx-book/select');
    expect(first.status).toBe(200);
    const bankId: number = first.body.bank.id;
    const appleId = (env.h.db.prepare(`SELECT id FROM words WHERE bank_id = ? AND normalized = 'apple'`).get(bankId) as { id: number }).id;

    // A trigger forces the INSERT of the new word to fail inside the import transaction.
    env.h.db.exec(`CREATE TRIGGER fail_new_word BEFORE INSERT ON words WHEN NEW.normalized = 'date' BEGIN SELECT RAISE(ABORT, 'forced import failure'); END`);
    const v2Book = manifestBook({ slug: 'tx-book', version: 'v2', zipUrl: 'zips/tx-v2.zip', zip: v2Zip, sortOrder: 1, wordCount: 3 });
    env.h.setNow(plusMs(env.h.now, 120_000));
    server.state.manifestBody = manifestV2([v2Book], '2026-12-17T01:00:00.000Z');
    server.state.manifestEtag = '"tx2"';
    expect((await env.api.post('/api/wordbooks/refresh')).status).toBe(200);

    const failed = await env.api.post('/api/wordbooks/catalog/tx-book/select');
    expect(failed.status).toBe(502);
    expect(failed.body.error.code).toBe('WORD_BOOK_DOWNLOAD_FAILED');
    // The transaction rolled back: old version, old content, no new word, no partial rename of data.
    expect((env.h.db.prepare('SELECT version FROM banks WHERE id = ?').get(bankId) as any).version).toBe('v1');
    expect((env.h.db.prepare('SELECT meaning_zh FROM words WHERE id = ?').get(appleId) as any).meaning_zh).toBe('苹果 v1');
    expect((env.h.db.prepare(`SELECT COUNT(*) AS c FROM words WHERE bank_id = ? AND normalized IN ('date', 'elder')`).get(bankId) as any).c).toBe(0);
    expect((env.h.db.prepare('SELECT COUNT(*) AS c FROM words WHERE bank_id = ?').get(bankId) as any).c).toBe(3);
    const failedRow = env.h.db.prepare('SELECT * FROM wordbook_catalog WHERE slug = ?').get('tx-book') as any;
    expect(failedRow.status).toBe('failed');
    expect(failedRow.bank_id).toBe(bankId);
    expect(String(failedRow.last_error)).toContain('forced import failure');
    // The archive was never moved into its final cache path because the import transaction failed.
    const v2CacheFile = path.join(config.wordbookCacheDir, 'tx-book', 'v2', 'tx-v2.zip');
    expect(fs.existsSync(v2CacheFile)).toBe(false);
    // The old bank is still accessible and usable after the failed update.
    expect((await env.api.get(`/api/banks/${bankId}/home`)).status).toBe(200);

    // Remove the trigger and retry: the update succeeds and new words are appended.
    env.h.db.exec('DROP TRIGGER fail_new_word');
    const retried = await env.api.post('/api/wordbooks/catalog/tx-book/select');
    expect(retried.status).toBe(200);
    expect(retried.body.bank).toMatchObject({ id: bankId, version: 'v2', wordCount: 5 });
    expect(retried.body.catalog).toMatchObject({ status: 'ready', version: 'v2', updateAvailable: false, bankWordCount: 5, lastError: null });
    expect((env.h.db.prepare(`SELECT COUNT(*) AS c FROM words WHERE bank_id = ? AND normalized IN ('date', 'elder')`).get(bankId) as any).c).toBe(2);
    expect(fs.existsSync(v2CacheFile)).toBe(true);
    expect(fs.readdirSync(path.dirname(v2CacheFile))).toEqual(['tx-v2.zip']);
  });
});

describe('bank access control', () => {
  it('lists only accessible banks, blocks foreign custom banks on every bank-scoped route and validates settings', async () => {
    harness = await makeHarness();
    const h = harness;
    const official = seedBank(h, { slug: 'official-core', title: '官方词库', version: '2026-12-17', sortOrder: 1, words: makeWords(4, 'o') });
    const alice = await registerUser(h, 'alice');
    const bob = await registerUser(h, 'bob');
    const aliceApi = authed(h, alice.cookie);
    const bobApi = authed(h, bob.cookie);
    const aliceCustom = seedBank(h, { slug: 'custom-alice', title: 'Alice 自建', kind: 'custom', ownerUserId: alice.userId, sortOrder: 0, words: makeWords(3, 'a') });
    const bobCustom = seedBank(h, { slug: 'custom-bob', title: 'Bob 自建', kind: 'custom', ownerUserId: bob.userId, sortOrder: 0, words: makeWords(2, 'b') });

    // Bootstrap: accessible banks only, with BankApi kind/ownerUserId/version fields.
    const aliceMe = await aliceApi.get('/api/auth/me');
    expect(aliceMe.body.settings.currentBankId).toBe(official.bankId);
    expect(aliceMe.body.banks.map((b: { slug: string }) => b.slug)).toEqual(['official-core', 'custom-alice']);
    expect(aliceMe.body.banks[0]).toMatchObject({ id: official.bankId, slug: 'official-core', kind: 'official', ownerUserId: null, version: '2026-12-17', wordCount: 4 });
    expect(aliceMe.body.banks[1]).toMatchObject({ id: aliceCustom.bankId, slug: 'custom-alice', kind: 'custom', ownerUserId: alice.userId, version: null, wordCount: 3 });
    expect(aliceMe.body.banks.some((b: { id: number }) => b.id === bobCustom.bankId)).toBe(false);
    const bobMe = await bobApi.get('/api/auth/me');
    expect(bobMe.body.banks.map((b: { slug: string }) => b.slug)).toEqual(['official-core', 'custom-bob']);
    expect(bobMe.body.settings.currentBankId).toBe(official.bankId);

    // A new user's default current bank is the first accessible official bank, never someone else's custom bank.
    const charlie = await registerUser(h, 'charlie');
    expect(charlie.body.settings.currentBankId).toBe(official.bankId);
    expect(charlie.body.banks.map((b: { slug: string }) => b.slug)).toEqual(['official-core']);

    // Owner can use their own custom bank; official banks stay shared.
    const ownerHome = await aliceApi.get(`/api/banks/${aliceCustom.bankId}/home`);
    expect(ownerHome.status).toBe(200);
    expect(ownerHome.body.bank).toMatchObject({ id: aliceCustom.bankId, slug: 'custom-alice', kind: 'custom', ownerUserId: alice.userId, version: null, wordCount: 3 });
    expect((await aliceApi.get(`/api/anti/today?bankId=${aliceCustom.bankId}`)).status).toBe(200);
    expect((await aliceApi.get(`/api/anti/calendar?bankId=${aliceCustom.bankId}&from=2026-03-01&to=2026-03-03`)).status).toBe(200);
    const ownerPrint = await aliceApi.get(`/api/print/daily?bankId=${aliceCustom.bankId}&date=2026-03-01`);
    expect(ownerPrint.status).toBe(200);
    expect(ownerPrint.body.bank).toMatchObject({ id: aliceCustom.bankId, kind: 'custom', ownerUserId: alice.userId, wordCount: 3 });
    expect((await bobApi.get(`/api/banks/${official.bankId}/home`)).status).toBe(200);

    // Non-owner is blocked on every bank-scoped route with 404 BANK_NOT_FOUND.
    for (const url of [
      `/api/banks/${aliceCustom.bankId}/home`,
      `/api/anti/today?bankId=${aliceCustom.bankId}`,
      `/api/anti/calendar?bankId=${aliceCustom.bankId}&from=2026-03-01&to=2026-03-03`,
      `/api/print/daily?bankId=${aliceCustom.bankId}&date=2026-03-01`,
      `/api/print/pdf?bankId=${aliceCustom.bankId}&date=2026-03-01&ipa=1`,
    ]) {
      const res = await bobApi.get(url);
      expect(res.status, url).toBe(404);
      expect(res.body.error.code, url).toBe('BANK_NOT_FOUND');
    }
    const bobSession = await bobApi.post('/api/sessions', { kind: 'learn', bankId: aliceCustom.bankId });
    expect(bobSession.status).toBe(404);
    expect(bobSession.body.error.code).toBe('BANK_NOT_FOUND');

    // Owner creates a session on the custom bank; Bob cannot read or mutate it.
    const aliceSession = await aliceApi.post('/api/sessions', { kind: 'learn', bankId: aliceCustom.bankId });
    expect(aliceSession.status).toBe(200);
    expect(aliceSession.body.created).toBe(true);
    const aliceSessionId: number = aliceSession.body.sessionId;
    const bobRead = await bobApi.get(`/api/sessions/${aliceSessionId}`);
    expect(bobRead.status).toBe(404);
    const bobScreen = await bobApi.post(`/api/sessions/${aliceSessionId}/screen`, { wordId: aliceCustom.wordIds[0], decision: 'unknown' });
    expect(bobScreen.status).toBe(404);
    expect((await aliceApi.get(`/api/banks/${aliceCustom.bankId}/home`)).body.activeSessions.learn.id).toBe(aliceSessionId);

    // Settings: currentBankId may only be set to an accessible bank.
    const bobToAlice = await bobApi.patch('/api/settings', { currentBankId: aliceCustom.bankId });
    expect(bobToAlice.status).toBe(404);
    expect(bobToAlice.body.error.code).toBe('BANK_NOT_FOUND');
    expect((await bobApi.get('/api/auth/me')).body.settings.currentBankId).toBe(official.bankId);
    const bobToOwn = await bobApi.patch('/api/settings', { currentBankId: bobCustom.bankId });
    expect(bobToOwn.status).toBe(200);
    expect(bobToOwn.body.settings.currentBankId).toBe(bobCustom.bankId);
    const aliceToBob = await aliceApi.patch('/api/settings', { currentBankId: bobCustom.bankId });
    expect(aliceToBob.status).toBe(404);
    expect(aliceToBob.body.error.code).toBe('BANK_NOT_FOUND');
    const missingBank = await aliceApi.patch('/api/settings', { currentBankId: 99999 });
    expect(missingBank.status).toBe(404);
    expect(missingBank.body.error.code).toBe('BANK_NOT_FOUND');
    const aliceToOwn = await aliceApi.patch('/api/settings', { currentBankId: aliceCustom.bankId });
    expect(aliceToOwn.status).toBe(200);
    expect(aliceToOwn.body.settings.currentBankId).toBe(aliceCustom.bankId);

    // A session row owned by Alice but pointing at Bob's custom bank is rejected by the service guard.
    const nowIso = h.now.toISOString();
    const rogueInfo = h.db.prepare(
      `INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, revision, created_at, updated_at)
       VALUES (?, ?, 'learn', 'screening', 'active', '2026-03-01', 'Asia/Shanghai', 1, ?, ?)`,
    ).run(alice.userId, bobCustom.bankId, nowIso, nowIso);
    const rogueId = Number(rogueInfo.lastInsertRowid);
    const rogue = await aliceApi.get(`/api/sessions/${rogueId}`);
    expect(rogue.status).toBe(404);
    expect(rogue.body.error.code).toBe('BANK_NOT_FOUND');

    // A settings row corrupted to point at another user's custom bank is healed on bootstrap.
    h.db.prepare('UPDATE user_settings SET current_bank_id = ? WHERE user_id = ?').run(bobCustom.bankId, alice.userId);
    const healed = await aliceApi.get('/api/auth/me');
    expect(healed.body.settings.currentBankId).toBe(official.bankId);

    // Missing / malformed bank ids on the home route -> 404 BANK_NOT_FOUND.
    const missingHome = await aliceApi.get('/api/banks/99999/home');
    expect(missingHome.status).toBe(404);
    expect(missingHome.body.error.code).toBe('BANK_NOT_FOUND');
    const malformedHome = await aliceApi.get('/api/banks/abc/home');
    expect(malformedHome.status).toBe(404);
    expect(malformedHome.body.error.code).toBe('BANK_NOT_FOUND');
  });
});
