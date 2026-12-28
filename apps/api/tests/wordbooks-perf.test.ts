import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.ts';
import { applySchema, openDb } from '../src/db/client.ts';
import { iterWordbookZipBatches, readWordbookZip, WordbookZipError } from '../src/importer/wordbooks.ts';
import { getTodayStudyWords, localDayUtcWindow } from '../src/services/aiStudy.ts';
import { listWordbooks } from '../src/services/wordbooks.ts';
import { listMarkedWords } from '../src/services/marks.ts';
import type { UserRow } from '../src/lib/rows.ts';
import { authed, call, makeHarness, makeWords, registerUser, seedBank, seedUserWord, type Harness } from './helpers.ts';

interface FixtureState {
  manifestBody: string | null;
  manifestEtag: string | null;
  files: Map<string, Buffer>;
  overrideHeaders: Map<string, Record<string, string>>;
  chunkedPaths: Set<string>;
  delays: Map<string, number>;
}

let harness: Harness | null = null;
let closeServer: (() => Promise<void>) | null = null;
let tmpRoot = '';
const savedConfig = {
  manifestUrl: config.wordbookManifestUrl,
  rawBase: config.wordbookRawBase,
  sourceBooksDir: config.sourceBooksDir,
  cacheDir: config.wordbookCacheDir,
  ttl: config.wordbookManifestTtlMs,
  timeout: config.wordbookDownloadTimeoutMs,
  maxZip: config.wordbookMaxZipBytes,
  maxUncompressed: config.wordbookMaxUncompressedBytes,
  concurrency: config.wordbookImportConcurrency,
};

afterEach(async () => {
  vi.restoreAllMocks();
  if (harness) { await harness.close(); harness = null; }
  if (closeServer) { await closeServer(); closeServer = null; }
  config.wordbookManifestUrl = savedConfig.manifestUrl;
  config.wordbookRawBase = savedConfig.rawBase;
  config.sourceBooksDir = savedConfig.sourceBooksDir;
  config.wordbookCacheDir = savedConfig.cacheDir;
  config.wordbookManifestTtlMs = savedConfig.ttl;
  config.wordbookDownloadTimeoutMs = savedConfig.timeout;
  config.wordbookMaxZipBytes = savedConfig.maxZip;
  config.wordbookMaxUncompressedBytes = savedConfig.maxUncompressed;
  config.wordbookImportConcurrency = savedConfig.concurrency;
  if (tmpRoot) { fs.rmSync(tmpRoot, { recursive: true, force: true }); tmpRoot = ''; }
});

function youdaoLine(headword: string, rank: number, meaningZh = '释义'): string {
  return JSON.stringify({
    headWord: headword,
    wordRank: rank,
    content: { word: { wordHead: headword, wordRank: rank, content: { trans: [{ tranCn: meaningZh, pos: 'n.' }] } } },
  });
}

function makeZip(words: Array<{ headword: string; meaningZh?: string }>): Buffer {
  const zip = new AdmZip();
  const lines = words.map((w, i) => youdaoLine(w.headword, i + 1, w.meaningZh ?? '释义'));
  zip.addFile('words.json', Buffer.from(lines.join('\n') + '\n', 'utf8'));
  return zip.toBuffer();
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function manifestEntry(slug: string, zip: Buffer, zipUrl?: string) {
  return {
    slug,
    title: '词书 ' + slug,
    description: slug + ' desc',
    sourceBookId: null,
    sortOrder: 1,
    version: 'v1',
    zipUrl: zipUrl ?? ('zips/' + slug + '.zip'),
    sha256: sha256(zip),
    fileSize: zip.length,
    wordCount: 2,
  };
}

async function startServer() {
  const state: FixtureState = {
    manifestBody: null,
    manifestEtag: null,
    files: new Map(),
    overrideHeaders: new Map(),
    chunkedPaths: new Set(),
    delays: new Map(),
  };
  let activeZips = 0;
  let maxConcurrentZips = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/manifest.json') {
      if (!state.manifestBody) { res.writeHead(404); res.end(); return; }
      if (req.headers['if-none-match'] && req.headers['if-none-match'] === state.manifestEtag && state.manifestEtag) {
        res.writeHead(304, { ETag: state.manifestEtag });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', ...(state.manifestEtag ? { ETag: state.manifestEtag } : {}) });
      res.end(state.manifestBody);
      return;
    }
    const body = state.files.get(url.pathname);
    if (!body) { res.writeHead(404); res.end(); return; }
    activeZips += 1;
    if (activeZips > maxConcurrentZips) maxConcurrentZips = activeZips;
    let settled = false;
    const done = () => { if (!settled) { settled = true; activeZips -= 1; } };
    res.on('close', done);
    res.on('finish', done);
    const delay = state.delays.get(url.pathname) ?? 80;
    setTimeout(() => {
      if (res.destroyed) { done(); return; }
      const headers: Record<string, string> = { ...(state.overrideHeaders.get(url.pathname) ?? {}) };
      if (state.chunkedPaths.has(url.pathname)) {
        headers['transfer-encoding'] = 'chunked';
        res.writeHead(200, headers);
        let sent = 0;
        const step = () => {
          if (res.destroyed) return;
          for (let i = 0; i < 4 && sent < body.length; i += 1) {
            res.write(body.subarray(sent, sent + 1024));
            sent += 1024;
          }
          if (sent >= body.length) {
            res.end();
          } else {
            setTimeout(step, 20);
          }
        };
        step();
        return;
      }
      if (headers['content-length'] === undefined) headers['content-length'] = String(body.length);
      res.writeHead(200, headers);
      res.end(body);
    }, delay);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server bind failed');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  closeServer = close;
  return {
    baseUrl,
    manifestUrl: baseUrl + '/manifest.json',
    state,
    close,
    stats: {
      get maxConcurrentZips() { return maxConcurrentZips; },
    },
  };
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

async function bootPerf(manifestUrl: string) {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-wbperf-'));
  config.sourceBooksDir = path.join(tmpRoot, 'source-books');
  fs.mkdirSync(config.sourceBooksDir, { recursive: true });
  config.wordbookCacheDir = path.join(tmpRoot, 'cache');
  config.wordbookManifestUrl = manifestUrl;
  config.wordbookRawBase = '';
  config.wordbookManifestTtlMs = 60_000;
  config.wordbookDownloadTimeoutMs = 5_000;
  config.wordbookMaxZipBytes = 32 * 1024 * 1024;
  config.wordbookMaxUncompressedBytes = 96 * 1024 * 1024;
  config.wordbookImportConcurrency = 2;
  harness = await makeHarness('2026-03-01T04:00:00.000Z');
  const user = await registerUser(harness, 'alice');
  return { h: harness, user, api: authed(harness, user.cookie) };
}

describe('SQLite pragma convergence', () => {
  it('applies configured cache_size, mmap_size and temp_store with safe fallback', () => {
    const prev = { kb: config.sqliteCacheKb, mmap: config.sqliteMmapBytes, ts: config.sqliteTempStore };
    try {
      config.sqliteCacheKb = 8192;
      config.sqliteMmapBytes = 32 * 1024 * 1024;
      config.sqliteTempStore = 'MEMORY';
      const db1 = openDb(':memory:');
      expect(Number((db1.pragma('cache_size', { simple: true })))).toBe(-8192);
      const mmapRows = db1.pragma('mmap_size') as Array<{ mmap_size: number }>;
      if (mmapRows.length > 0 && mmapRows[0]!.mmap_size > 0) {
        expect(Number(mmapRows[0]!.mmap_size)).toBe(32 * 1024 * 1024);
      }
      expect(Number((db1.pragma('temp_store', { simple: true })))).toBe(2);
      db1.close();

      config.sqliteTempStore = 'FILE';
      const db2 = openDb(':memory:');
      expect(Number((db2.pragma('temp_store', { simple: true })))).toBe(1);
      db2.close();

      config.sqliteTempStore = 'OFF; DROP TABLE users--';
      config.sqliteCacheKb = 10;
      const db3 = openDb(':memory:');
      applySchema(db3);
      expect(Number((db3.pragma('temp_store', { simple: true })))).toBe(2);
      expect(Number((db3.pragma('cache_size', { simple: true })))).toBe(-1024);
      expect((db3.prepare('PRAGMA index_list(dictionary_cache)').all() as Array<{ name: string }>).some((r) => r.name === 'idx_dictionary_cache_expires_at')).toBe(true);
      db3.close();
    } finally {
      config.sqliteCacheKb = prev.kb;
      config.sqliteMmapBytes = prev.mmap;
      config.sqliteTempStore = prev.ts;
    }
  });
});

describe('manifest TTL write avoidance and change-only sync', () => {
  it('performs zero row writes inside TTL, keeps updated_at stable on unchanged refresh, updates on change', async () => {
    const srv = await startServer();
    const zip = makeZip([{ headword: 'apple' }, { headword: 'banana' }]);
    srv.state.files.set('/zips/book-a.zip', zip);
    const book = manifestEntry('book-a', zip);
    srv.state.manifestBody = JSON.stringify({ schemaVersion: 2, updatedAt: '2026-12-17T00:00:00.000Z', books: [book] });
    srv.state.manifestEtag = '"e1"';
    const { h } = await bootPerf(srv.manifestUrl);
    const userRow = h.db.prepare('SELECT * FROM users WHERE username = ?').get('alice') as UserRow;
    const t0 = new Date('2026-03-01T04:00:00.000Z');

    await listWordbooks(h.db, userRow, t0, false);
    const rowAfterFirst = h.db.prepare('SELECT * FROM wordbook_catalog WHERE slug = ?').get('book-a') as { updated_at: string; manifest_fetched_at: string };
    expect(rowAfterFirst.updated_at).toBe(t0.toISOString());

    const totalChanges = (): number => Number((h.db.prepare('SELECT total_changes() AS c').get() as { c: number }).c);
    for (let i = 1; i <= 5; i += 1) {
      const before = totalChanges();
      const res = await listWordbooks(h.db, userRow, new Date(t0.getTime() + i * 10_000), false);
      expect(res.manifest.source).toBe('cache');
      expect(totalChanges()).toBe(before);
    }
    const rowAfterTtlReads = h.db.prepare('SELECT * FROM wordbook_catalog WHERE slug = ?').get('book-a') as { updated_at: string };
    expect(rowAfterTtlReads.updated_at).toBe(t0.toISOString());

    // Unchanged manifest fetched again (force=1, server returns 200): catalog content unchanged -> updated_at must not move.
    h.db.prepare("UPDATE wordbook_catalog SET status = 'failed', last_error = 'previous transient error' WHERE slug = 'book-a'").run();
    const tLater = new Date(t0.getTime() + 120_000);
    await listWordbooks(h.db, userRow, tLater, true);
    const rowUnchangedRefresh = h.db.prepare('SELECT updated_at, manifest_fetched_at, status, last_error FROM wordbook_catalog WHERE slug = ?').get('book-a') as { updated_at: string; manifest_fetched_at: string; status: string; last_error: string };
    expect(rowUnchangedRefresh.manifest_fetched_at).toBe(tLater.toISOString());
    expect(rowUnchangedRefresh.updated_at).toBe(t0.toISOString());
    expect(rowUnchangedRefresh.status).toBe('failed');

    // 304 revalidation: manifest_fetched_at advances, updated_at stays.
    const t304 = new Date(tLater.getTime() + 120_000);
    await listWordbooks(h.db, userRow, t304, true);
    const row304 = h.db.prepare('SELECT updated_at, manifest_fetched_at FROM wordbook_catalog WHERE slug = ?').get('book-a') as { updated_at: string; manifest_fetched_at: string };
    expect(row304.manifest_fetched_at).toBe(t304.toISOString());
    expect(row304.updated_at).toBe(t0.toISOString());

    // Actual title/version change -> UPDATE happens and updated_at changes.
    const tChange = new Date(t304.getTime() + 120_000);
    srv.state.manifestBody = JSON.stringify({ schemaVersion: 2, updatedAt: '2026-12-18T00:00:00.000Z', books: [{ ...book, title: '词书 book-a 改版', version: 'v2' }] });
    srv.state.manifestEtag = '"e2"';
    await listWordbooks(h.db, userRow, tChange, true);
    const rowChanged = h.db.prepare('SELECT title, version, updated_at FROM wordbook_catalog WHERE slug = ?').get('book-a') as { title: string; version: string; updated_at: string };
    expect(rowChanged.title).toBe('词书 book-a 改版');
    expect(rowChanged.version).toBe('v2');
    expect(rowChanged.updated_at).toBe(tChange.toISOString());
  });
});

describe('zip size limits, zip bomb guard and .part cleanup', () => {
  it('aborts Content-Length oversize before streaming and cleans .part', async () => {
    const srv = await startServer();
    const zip = makeZip([{ headword: 'apple' }]);
    srv.state.files.set('/zips/big.zip', zip);
    srv.state.overrideHeaders.set('/zips/big.zip', { 'content-length': '99999999' });
    const book = manifestEntry('big', zip);
    book.fileSize = 99999999;
    srv.state.manifestBody = JSON.stringify({ schemaVersion: 2, updatedAt: '2026-12-17T00:00:00.000Z', books: [book] });
    const { api } = await bootPerf(srv.manifestUrl);
    config.wordbookMaxZipBytes = 64 * 1024;

    const res = await api.post('/api/wordbooks/catalog/big/select');
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('WORD_BOOK_INVALID');
    const files = listFilesRecursive(config.wordbookCacheDir);
    expect(files.filter((f) => f.endsWith('.part') || f.endsWith('.zip'))).toEqual([]);
  });

  it('aborts chunked (no Content-Length) stream mid-transfer when cumulative bytes exceed limit', async () => {
    const srv = await startServer();
    const zip = Buffer.concat([makeZip([{ headword: 'apple' }]), crypto.randomBytes(128 * 1024)]);
    srv.state.files.set('/zips/chunk.zip', zip);
    srv.state.chunkedPaths.add('/zips/chunk.zip');
    const book = { ...manifestEntry('chunk', zip), fileSize: zip.length, sha256: '0'.repeat(64) };
    srv.state.manifestBody = JSON.stringify({ schemaVersion: 2, updatedAt: '2026-12-17T00:00:00.000Z', books: [book] });
    const { h, api } = await bootPerf(srv.manifestUrl);
    config.wordbookMaxZipBytes = 16 * 1024;

    const tStart = Date.now();
    const res = await api.post('/api/wordbooks/catalog/chunk/select');
    const elapsedMs = Date.now() - tStart;
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('WORD_BOOK_INVALID');
    const catRow = h.db.prepare('SELECT last_error FROM wordbook_catalog WHERE slug = ?').get('chunk') as { last_error: string };
    expect(catRow.last_error).toContain('过大');
    // Rejected early at 16 KiB, well before the full 128 KiB chunked body could finish (~640ms schedule).
    expect(elapsedMs).toBeLessThan(600);
    await new Promise((r) => setTimeout(r, 60));
    expect(listFilesRecursive(config.wordbookCacheDir).filter((f) => f.endsWith('.part') || f.endsWith('.zip'))).toEqual([]);
    const cat = h.db.prepare('SELECT status, bank_id FROM wordbook_catalog WHERE slug = ?').get('chunk') as { status: string; bank_id: number | null };
    expect(cat).toEqual({ status: 'failed', bank_id: null });
    expect(h.db.prepare("SELECT id FROM banks WHERE slug = 'chunk'").get()).toBeUndefined();
  });

  it('checks local fallback size via stat before copying and leaves no temp file', async () => {
    const zip = makeZip([{ headword: 'localword' }]);
    const { h, api } = await bootPerf('http://127.0.0.1:1/manifest.json');
    fs.writeFileSync(path.join(config.sourceBooksDir, 'local-big.zip'), zip);
    const book = { ...manifestEntry('local-big', zip, 'data/source-books/local-big.zip'), title: '本地大词书' };
    fs.writeFileSync(path.join(config.sourceBooksDir, 'manifest.json'), JSON.stringify({ schemaVersion: 2, updatedAt: '2026-12-17T00:00:00.000Z', books: [book] }));
    config.wordbookMaxZipBytes = zip.length - 1;

    const res = await api.post('/api/wordbooks/catalog/local-big/select');
    expect(res.status).toBe(502);
    expect(listFilesRecursive(config.wordbookCacheDir).filter((f) => f.endsWith('.part'))).toEqual([]);
    expect(h.db.prepare("SELECT status FROM wordbook_catalog WHERE slug = 'local-big'").get()).toEqual({ status: 'failed' });
  });

  it('rejects zip bombs whose uncompressed JSON exceeds wordbookMaxUncompressedBytes', async () => {
    const zip = new AdmZip();
    // Highly compressible ~512KB of valid JSONL lines compresses to a few KB.
    const line = youdaoLine('apple', 1, '苹果'.repeat(50));
    const content = Buffer.from(Array(2500).fill(line).join('\n'), 'utf8');
    zip.addFile('words.json', content);
    const zipBuf = zip.toBuffer();
    expect(content.length).toBeGreaterThan(256 * 1024);
    expect(zipBuf.length).toBeLessThan(64 * 1024);

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-zipbomb-'));
    const zipPath = path.join(tmpRoot, 'bomb.zip');
    fs.writeFileSync(zipPath, zipBuf);
    const prevMax = config.wordbookMaxUncompressedBytes;
    try {
      config.wordbookMaxUncompressedBytes = 32 * 1024;
      expect(() => readWordbookZip(zipPath)).toThrow(WordbookZipError);
      expect(() => [...iterWordbookZipBatches(zipPath, 100)]).toThrow(/超过限制/);
    } finally {
      config.wordbookMaxUncompressedBytes = prevMax;
    }

    const srv = await startServer();
    srv.state.files.set('/zips/bomb.zip', zipBuf);
    srv.state.manifestBody = JSON.stringify({ schemaVersion: 2, updatedAt: '2026-12-17T00:00:00.000Z', books: [manifestEntry('bomb', zipBuf)] });
    const { h, api } = await bootPerf(srv.manifestUrl);
    config.wordbookMaxUncompressedBytes = 32 * 1024;

    const res = await api.post('/api/wordbooks/catalog/bomb/select');
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('WORD_BOOK_INVALID');
    expect(listFilesRecursive(config.wordbookCacheDir).filter((f) => f.endsWith('.part') || f.endsWith('.zip'))).toEqual([]);
    expect(h.db.prepare("SELECT status, bank_id FROM wordbook_catalog WHERE slug = 'bomb'").get()).toEqual({ status: 'failed', bank_id: null });
  });
});

describe('global wordbook import concurrency semaphore', () => {
  it('caps concurrent downloads/imports of distinct slugs at wordbookImportConcurrency while keeping singleflight', async () => {
    const srv = await startServer();
    const books = Array.from({ length: 6 }, (_, i) => {
      const zip = makeZip([{ headword: 'w' + i + 'a' }, { headword: 'w' + i + 'b' }]);
      const slug = 'conc-' + i;
      srv.state.files.set('/zips/' + slug + '.zip', zip);
      srv.state.delays.set('/zips/' + slug + '.zip', 150);
      return manifestEntry(slug, zip);
    });
    srv.state.manifestBody = JSON.stringify({ schemaVersion: 2, updatedAt: '2026-12-17T00:00:00.000Z', books });
    const { api } = await bootPerf(srv.manifestUrl);
    config.wordbookImportConcurrency = 2;

    const results = await Promise.all(books.map((b) => api.post('/api/wordbooks/catalog/' + b.slug + '/select')));
    for (const r of results) expect(r.status).toBe(200);
    expect(srv.stats.maxConcurrentZips).toBeLessThanOrEqual(2);
    expect(srv.stats.maxConcurrentZips).toBe(2);
  }, 30_000);
});

describe('aiStudy SQL day window and dedupe', () => {
  it('computes DST-correct UTC windows and filters/dedupes in SQL with a 300-word cap', async () => {
    expect(localDayUtcWindow('2026-03-08', 'America/New_York')).toEqual({
      startIso: '2026-03-08T05:00:00.000Z',
      endIso: '2026-03-09T04:00:00.000Z',
    });
    expect(localDayUtcWindow('2026-11-01', 'America/New_York')).toEqual({
      startIso: '2026-11-01T04:00:00.000Z',
      endIso: '2026-11-02T05:00:00.000Z',
    });

    harness = await makeHarness('2026-03-08T12:00:00.000Z');
    const h = harness;
    const bank = seedBank(h, { slug: 'tzbank', words: makeWords(360, 'tzw') });
    const reg = await registerUser(h, 'tzuser');
    h.db.prepare('UPDATE users SET timezone = ? WHERE id = ?').run('America/New_York', reg.userId);
    const userRow = h.db.prepare('SELECT * FROM users WHERE id = ?').get(reg.userId) as UserRow;
    for (const wordId of bank.wordIds) {
      seedUserWord(h, { userId: userRow.id, bankId: bank.bankId, wordId, status: 'learning' });
    }
    // Create several sessions to bypass per-session active-word uniqueness so duplicates exist across sessions.
    const sessionIds = Array.from({ length: 18 }, () => Number(h.db.prepare(
      "INSERT INTO study_sessions (user_id, bank_id, kind, phase, status, local_date, timezone, revision, created_at, updated_at) VALUES (?, ?, 'learn', 'completed', 'completed', '2026-03-08', 'America/New_York', 1, ?, ?)",
    ).run(userRow.id, bank.bankId, '2026-03-08T12:00:00.000Z', '2026-03-08T12:00:00.000Z').lastInsertRowid));
    const insertStep = h.db.prepare('INSERT INTO session_filter_steps (session_id, step_no, word_id, decision, created_at) VALUES (?, ?, ?, ?, ?)');
    const insMany = h.db.transaction(() => {
      // 4000 distinct active historical steps in sessions 2..17, well outside the local day.
      for (let s = 2; s < 18; s += 1) {
        for (let j = 0; j < 250; j += 1) {
          insertStep.run(sessionIds[s], 10000 + j, bank.wordIds[j], 'unknown', '2026-02-10T00:00:00.000Z');
        }
      }
      // Yesterday late night in NY (2026-03-08 04:59:59Z = 2026-03-07 23:59:59 EST) -> excluded.
      insertStep.run(sessionIds[0], 1, bank.wordIds[359], 'unknown', '2026-03-08T04:59:59.000Z');
      // Today local midnight exactly (05:00:00Z) -> included first.
      insertStep.run(sessionIds[0], 2, bank.wordIds[0], 'unknown', '2026-03-08T05:00:00.000Z');
      // 350 distinct words within the day (duplicated across another session).
      for (let i = 1; i < 350; i += 1) {
        insertStep.run(sessionIds[0], 10 + i, bank.wordIds[i], 'unknown', new Date(Date.parse('2026-03-08T05:00:01.000Z') + i * 1000).toISOString());
        insertStep.run(sessionIds[1], 10 + i, bank.wordIds[i], 'unknown', new Date(Date.parse('2026-03-08T05:00:01.500Z') + i * 1000).toISOString());
      }
      // Next local midnight exactly (2026-03-09T04:00:00Z) -> excluded.
      insertStep.run(sessionIds[0], 9999, bank.wordIds[358], 'unknown', '2026-03-09T04:00:00.000Z');
    });
    insMany();

    const start = performance.now();
    const words = getTodayStudyWords(h.db, userRow.id, bank.bankId, '2026-03-08', 'America/New_York');
    const elapsed = performance.now() - start;
    expect(words).toHaveLength(300);
    expect(words[0]).toMatchObject({ id: bank.wordIds[0], headword: 'tzw001' });
    expect(words[1]).toMatchObject({ id: bank.wordIds[1] });
    expect(words.some((w) => w.id === bank.wordIds[359])).toBe(false);
    expect(words.some((w) => w.id === bank.wordIds[358])).toBe(false);
    expect(new Set(words.map((w) => w.id)).size).toBe(300);
    expect(Object.keys(words[0]!).sort()).toEqual(['headword', 'id', 'meaning_zh', 'phonetic_uk', 'phonetic_us', 'pos']);
    expect(elapsed).toBeLessThan(500);
  });
});

describe('marks listMarkedWords column boundary', () => {
  it('returns complete mapped fields without reading large JSON columns', async () => {
    harness = await makeHarness();
    const h = harness;
    const bank = seedBank(h, { slug: 'markbank', words: [
      { headword: 'alpha', meaningZh: '阿尔法', phoneticUs: 'a1', phoneticUk: 'b1', pos: 'n.' },
      { headword: 'bravo', meaningZh: '布拉沃', phoneticUs: 'a2', phoneticUk: 'b2', pos: 'v.' },
    ] });
    h.db.prepare('UPDATE words SET definitions_json = ?, synonyms_json = ? WHERE id = ?').run('x'.repeat(50000), 'y'.repeat(50000), bank.wordIds[0]);
    const reg = await registerUser(h, 'markuser');
    const userRow = h.db.prepare('SELECT * FROM users WHERE id = ?').get(reg.userId) as UserRow;
    for (const id of bank.wordIds) seedUserWord(h, { userId: userRow.id, bankId: bank.bankId, wordId: id, status: 'learning' });

    await call(h, 'PUT', '/api/words/' + bank.wordIds[0] + '/mark', { cookie: reg.cookie, body: { marked: true } });
    await call(h, 'PUT', '/api/words/' + bank.wordIds[1] + '/mark', { cookie: reg.cookie, body: { marked: true } });

    let sqlSeen = '';
    const origPrepare = h.db.prepare.bind(h.db);
    vi.spyOn(h.db, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('user_word_marks m')) sqlSeen = sql;
      return origPrepare(sql);
    });
    const result = listMarkedWords(h.db, userRow, bank.bankId);
    expect(sqlSeen).not.toContain('w.*');
    expect(sqlSeen).not.toContain('definitions_json');
    expect(sqlSeen).not.toContain('synonyms_json');
    expect(result.bankId).toBe(bank.bankId);
    expect(result.count).toBe(2);
    expect(result.words).toEqual([
      { id: bank.wordIds[0], headword: 'alpha', phoneticUs: 'a1', phoneticUk: 'b1', meaningZh: '阿尔法', pos: 'n.', marked: true },
      { id: bank.wordIds[1], headword: 'bravo', phoneticUs: 'a2', phoneticUk: 'b2', meaningZh: '布拉沃', pos: 'v.', marked: true },
    ]);
  });
});
