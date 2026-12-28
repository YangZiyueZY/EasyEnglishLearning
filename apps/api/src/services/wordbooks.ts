import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import type { DB } from '../db/client.ts';
import { config, ensureDir, resolveFromRoot } from '../config.ts';
import { AppError, appError } from '../lib/errors.ts';
import type { BankRow, UserRow } from '../lib/rows.ts';
import type { BankApi, CatalogBook, ManifestInfo, SelectWordbookResponse, WordbooksResponse } from '../lib/api-types.ts';
import { bankWordCount, getAccessibleBank, mapBank } from './bankAccess.ts';
import { ensureSettings } from './users.ts';
import {
  iterWordbookZipBatches,
  parseManifest,
  readManifest,
  WordbookZipError,
  type ManifestBook,
  type MappedWord,
  type WordbookManifestV2,
} from '../importer/wordbooks.ts';

const META_MANIFEST_BODY = 'wordbook.manifest.body';
const META_MANIFEST_ETAG = 'wordbook.manifest.etag';
const META_MANIFEST_FETCHED_AT = 'wordbook.manifest.fetchedAt';
const MAX_MANIFEST_BYTES = 1024 * 1024;
const DEFAULT_MAX_ZIP_BYTES = 32 * 1024 * 1024;
const WORD_IMPORT_BATCH_SIZE = 500;
const STALE_DOWNLOAD_MESSAGE = '下载中断，请重试';

function maxZipBytes(): number {
  const value = Number(config.wordbookMaxZipBytes);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_ZIP_BYTES;
}

function importConcurrencyLimit(): number {
  const value = Number(config.wordbookImportConcurrency);
  return Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : 2;
}

/**
 * Process-wide bounded semaphore for wordbook download + import jobs across
 * different slugs. Permits are handed off directly in releaseImportPermit()
 * (active count is not decremented on handoff), preventing over-admission races.
 */
const importSemaphore: { active: number; queue: Array<() => void> } = { active: 0, queue: [] };

async function acquireImportPermit(): Promise<void> {
  if (importSemaphore.active < importConcurrencyLimit()) {
    importSemaphore.active += 1;
    return;
  }
  await new Promise<void>((resolve) => importSemaphore.queue.push(resolve));
}

function releaseImportPermit(): void {
  const next = importSemaphore.queue.shift();
  if (next) next();
  else importSemaphore.active -= 1;
}

async function withImportPermit<T>(fn: () => Promise<T>): Promise<T> {
  await acquireImportPermit();
  try {
    return await fn();
  } finally {
    releaseImportPermit();
  }
}

type ManifestSource = 'remote' | 'cache' | 'local';
type CatalogStatus = 'idle' | 'downloading' | 'ready' | 'failed';

interface ManifestCache {
  body: string;
  etag: string | null;
  fetchedAt: string;
}

interface ResolvedManifest {
  manifest: WordbookManifestV2;
  info: ManifestInfo;
  manifestUrl: string;
  source: ManifestSource;
}

interface CatalogRow {
  slug: string;
  title: string;
  description: string;
  source_book_id: string | null;
  sort_order: number;
  version: string;
  zip_url: string;
  sha256: string;
  file_size: number;
  word_count: number;
  status: CatalogStatus;
  bank_id: number | null;
  last_error: string | null;
  downloaded_at: string | null;
  manifest_fetched_at: string | null;
  updated_at: string;
}

interface DownloadResult {
  bankId: number;
}

type InFlightMap = Map<string, Promise<DownloadResult>>;
const inFlightByDb = new WeakMap<DB, InFlightMap>();

function getInFlight(db: DB): InFlightMap {
  let map = inFlightByDb.get(db);
  if (!map) {
    map = new Map<string, Promise<DownloadResult>>();
    inFlightByDb.set(db, map);
  }
  return map;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'AbortError' || /aborted/i.test(error.message)) return '请求超时';
    return error.message;
  }
  return String(error);
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function downloadTimeoutMs(): number {
  const value = Number(config.wordbookDownloadTimeoutMs);
  return Number.isFinite(value) && value > 0 ? value : 30_000;
}

/**
 * Some networks reset Node's TLS connections to raw.githubusercontent.com even
 * though curl works (observed in the deployment environment). Use curl as a
 * last-resort HTTP transport for remote manifest/zip downloads. Arguments are
 * passed directly (no shell), so URLs are not interpreted by a shell.
 */
function curlFetchBuffer(url: string, timeoutMs: number, maxBytes: number, accept: string): Promise<Buffer> {
  const args = [
    '-fsSL',
    '--max-time', String(Math.max(1, Math.ceil(timeoutMs / 1000))),
    '--max-filesize', String(maxBytes),
    '-H', `Accept: ${accept}`,
    '-H', 'User-Agent: EasilyEnglish/0.1',
    url,
  ];
  return new Promise((resolve, reject) => {
    execFile(
      'curl',
      args,
      { timeout: timeoutMs + 5_000, maxBuffer: maxBytes + 1024 * 1024, encoding: 'buffer' },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout as unknown as string));
      },
    );
  });
}

/**
 * Stream curl output into a file (-o) so multi-megabyte zip archives are never
 * buffered in stdout memory. Still passes an argv array (no shell).
 */
function curlFetchToFile(url: string, destPath: string, timeoutMs: number, maxBytes: number, accept: string): Promise<void> {
  const args = [
    '-fsSL',
    '--max-time', String(Math.max(1, Math.ceil(timeoutMs / 1000))),
    '--max-filesize', String(maxBytes),
    '-H', `Accept: ${accept}`,
    '-H', 'User-Agent: EasilyEnglish/0.1',
    '-o', destPath,
    url,
  ];
  return new Promise((resolve, reject) => {
    execFile(
      'curl',
      args,
      { timeout: timeoutMs + 5_000, maxBuffer: 256 * 1024, encoding: 'utf8' },
      (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      },
    );
  });
}

/**
 * Only retry with curl for transport-level failures (the raw.githubusercontent
 * TLS reset case). HTTP errors, aborted requests and invalid payloads should
 * keep their existing failure/fallback semantics (cache/local manifest).
 */
function shouldTryCurlFallback(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError' || /aborted/i.test(error.message)) return false;
  const cause = (error as { cause?: { code?: string } }).cause;
  const code = cause?.code;
  if (code) {
    return ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code);
  }
  return /fetch failed/i.test(error.message);
}

// ---------------------------------------------------------------------------
// app_meta helpers (manifest cache)
// ---------------------------------------------------------------------------

function getMeta(db: DB, key: string): string | null {
  const row = db.prepare('SELECT value FROM app_meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

function setMeta(db: DB, key: string, value: string | null): void {
  if (value === null) {
    db.prepare('DELETE FROM app_meta WHERE key = ?').run(key);
    return;
  }
  db.prepare('INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

function readManifestCache(db: DB): ManifestCache | null {
  const body = getMeta(db, META_MANIFEST_BODY);
  const fetchedAt = getMeta(db, META_MANIFEST_FETCHED_AT);
  if (!body || !fetchedAt) return null;
  return { body, etag: getMeta(db, META_MANIFEST_ETAG), fetchedAt };
}

function writeManifestCache(db: DB, body: string, etag: string | null, fetchedAt: string): void {
  setMeta(db, META_MANIFEST_BODY, body);
  setMeta(db, META_MANIFEST_ETAG, etag);
  setMeta(db, META_MANIFEST_FETCHED_AT, fetchedAt);
}

async function fetchRemoteManifest(
  url: string,
  etag: string | null,
  timeoutMs: number,
): Promise<{ status: 200 | 304; body?: string; etag: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    try {
      const headers: Record<string, string> = { accept: 'application/json' };
      if (etag) headers['if-none-match'] = etag;
      const response = await fetch(url, { headers, signal: controller.signal, redirect: 'follow' });
      const responseEtag = response.headers.get('etag');
      if (response.status === 304) {
        return { status: 304, etag: responseEtag ?? etag };
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.text();
      if (body.length > MAX_MANIFEST_BYTES) throw new Error('manifest 过大');
      return { status: 200, body, etag: responseEtag };
    } catch (fetchError) {
      // Last-resort transport: curl (no conditional request; always fetch body).
      if (!shouldTryCurlFallback(fetchError)) throw fetchError;
      try {
        const buffer = await curlFetchBuffer(url, timeoutMs, MAX_MANIFEST_BYTES, 'application/json');
        if (buffer.length > MAX_MANIFEST_BYTES) throw new Error('manifest 过大');
        return { status: 200, body: buffer.toString('utf8'), etag: null };
      } catch (curlError) {
        if (!config.isTest) {
          console.error('[wordbooks] curl fallback failed', { url, error: errorMessage(curlError) });
        }
        throw fetchError;
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Catalog reconciliation / sync
// ---------------------------------------------------------------------------

interface CatalogSyncFields {
  title: string;
  description: string;
  source_book_id: string | null;
  sort_order: number;
  version: string;
  zip_url: string;
  sha256: string;
  file_size: number;
  word_count: number;
}

function catalogSyncFields(book: ManifestBook): CatalogSyncFields {
  return {
    title: book.title,
    description: book.description ?? '',
    source_book_id: book.sourceBookId ?? null,
    sort_order: book.sortOrder ?? 0,
    version: book.version,
    zip_url: book.zipUrl,
    sha256: book.sha256,
    file_size: book.fileSize,
    word_count: book.wordCount,
  };
}

function catalogFieldsDiffer(row: CatalogRow, fields: CatalogSyncFields): boolean {
  return (
    row.title !== fields.title
    || row.description !== fields.description
    || (row.source_book_id ?? null) !== fields.source_book_id
    || Number(row.sort_order) !== fields.sort_order
    || row.version !== fields.version
    || row.zip_url !== fields.zip_url
    || row.sha256 !== fields.sha256
    || Number(row.file_size) !== fields.file_size
    || Number(row.word_count) !== fields.word_count
  );
}

function getLocalBySlugLazy(): Map<string, ManifestBook> {
  const map = new Map<string, ManifestBook>();
  try {
    const local = readManifest();
    for (const book of local.books) map.set(book.slug, book);
  } catch {
    /* local manifest optional */
  }
  return map;
}

function reconcileLocalOfficialBanks(db: DB, nowIso: string): void {
  const banks = db.prepare("SELECT * FROM banks WHERE kind = 'official'").all() as BankRow[];
  if (banks.length === 0) return;
  const selectCatalog = db.prepare('SELECT * FROM wordbook_catalog WHERE slug = ?');
  let localBySlug: Map<string, ManifestBook> | null = null;
  const localMap = (): Map<string, ManifestBook> => {
    if (!localBySlug) localBySlug = getLocalBySlugLazy();
    return localBySlug;
  };
  for (const bank of banks) {
    const catalog = selectCatalog.get(bank.slug) as CatalogRow | undefined;
    if (catalog) {
      if (catalog.bank_id === null) {
        const promote = catalog.status === 'idle' || catalog.status === 'failed';
        db.prepare(
          `UPDATE wordbook_catalog
           SET bank_id = ?, status = ?, downloaded_at = COALESCE(downloaded_at, ?),
               last_error = CASE WHEN ? = 1 THEN NULL ELSE last_error END, updated_at = ?
           WHERE slug = ? AND bank_id IS NULL`,
        ).run(bank.id, promote ? 'ready' : catalog.status, nowIso, promote ? 1 : 0, nowIso, bank.slug);
      }
      if (bank.version === null || bank.version === undefined) {
        const book = localMap().get(bank.slug);
        if (book) db.prepare('UPDATE banks SET version = ? WHERE id = ? AND version IS NULL').run(book.version, bank.id);
      }
    } else {
      const book = localMap().get(bank.slug);
      const actual = bankWordCount(db, bank.id);
      const version = book?.version ?? bank.version ?? 'local';
      db.prepare(
        `INSERT INTO wordbook_catalog (
           slug, title, description, source_book_id, sort_order, version, zip_url, sha256,
           file_size, word_count, status, bank_id, last_error, downloaded_at, manifest_fetched_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, NULL, ?, ?, ?)`,
      ).run(
        bank.slug, bank.title, bank.description, bank.source_book_id ?? null, bank.sort_order, version,
        book?.zipUrl ?? '', book?.sha256 ?? '', book?.fileSize ?? 0, book?.wordCount ?? actual,
        bank.id, nowIso, book ? nowIso : null, nowIso,
      );
      if ((bank.version === null || bank.version === undefined) && book) {
        db.prepare('UPDATE banks SET version = ? WHERE id = ?').run(book.version, bank.id);
      }
    }
  }
}

function syncCatalogFromManifest(db: DB, manifest: WordbookManifestV2, manifestFetchedAt: string, nowIso: string): void {
  const selectRow = db.prepare('SELECT * FROM wordbook_catalog WHERE slug = ?');
  const insertRow = db.prepare(
    `INSERT INTO wordbook_catalog (
       slug, title, description, source_book_id, sort_order, version, zip_url, sha256,
       file_size, word_count, status, bank_id, last_error, downloaded_at, manifest_fetched_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', NULL, NULL, NULL, ?, ?)`,
  );
  const updateFull = db.prepare(
    `UPDATE wordbook_catalog
     SET title = ?, description = ?, source_book_id = ?, sort_order = ?, version = ?,
         zip_url = ?, sha256 = ?, file_size = ?, word_count = ?,
         manifest_fetched_at = ?, updated_at = ?
     WHERE slug = ?`,
  );
  const updateFetchedAtOnly = db.prepare(
    'UPDATE wordbook_catalog SET manifest_fetched_at = ? WHERE slug = ?',
  );
  const selectBank = db.prepare("SELECT id FROM banks WHERE slug = ? AND kind = 'official'");
  const link = db.prepare(
    `UPDATE wordbook_catalog
     SET bank_id = ?, status = CASE WHEN status IN ('idle', 'failed') THEN 'ready' ELSE status END,
         downloaded_at = COALESCE(downloaded_at, ?),
         last_error = CASE WHEN status IN ('idle', 'failed') THEN NULL ELSE last_error END,
         updated_at = ?
     WHERE slug = ? AND bank_id IS NULL`,
  );
  for (const book of manifest.books) {
    const fields = catalogSyncFields(book);
    const existing = selectRow.get(book.slug) as CatalogRow | undefined;
    if (!existing) {
      insertRow.run(
        book.slug, fields.title, fields.description, fields.source_book_id, fields.sort_order,
        fields.version, fields.zip_url, fields.sha256, fields.file_size, fields.word_count,
        manifestFetchedAt, nowIso,
      );
    } else if (catalogFieldsDiffer(existing, fields)) {
      updateFull.run(
        fields.title, fields.description, fields.source_book_id, fields.sort_order, fields.version,
        fields.zip_url, fields.sha256, fields.file_size, fields.word_count,
        manifestFetchedAt, nowIso, book.slug,
      );
    } else if (existing.manifest_fetched_at !== manifestFetchedAt) {
      // Only the fetch timestamp moved (e.g. 304 revalidation): keep updated_at stable.
      updateFetchedAtOnly.run(manifestFetchedAt, book.slug);
    }
    if (!existing || existing.bank_id === null || existing.bank_id === undefined) {
      const bank = selectBank.get(book.slug) as { id: number } | undefined;
      if (bank) link.run(bank.id, nowIso, nowIso, book.slug);
    }
  }
  // Drop never-downloaded ghost rows that are no longer listed by the active manifest;
  // rows linked to a downloaded bank are kept so old/offline banks stay usable.
  const slugs = manifest.books.map((book) => book.slug);
  if (slugs.length > 0) {
    const keep = new Set(slugs);
    const stale = (db.prepare('SELECT slug FROM wordbook_catalog WHERE bank_id IS NULL').all() as Array<{ slug: string }>)
      .map((row) => row.slug)
      .filter((slug) => !keep.has(slug));
    if (stale.length > 0) {
      const placeholders = stale.map(() => '?').join(', ');
      db.prepare(`DELETE FROM wordbook_catalog WHERE bank_id IS NULL AND slug IN (${placeholders})`).run(...stale);
    }
  }
}

/**
 * Read-only check: does prepareCatalog have any actual row write to perform?
 * When false, callers skip opening even an IMMEDIATE write transaction.
 */
function catalogNeedsSync(db: DB, manifest: WordbookManifestV2, manifestFetchedAt: string): boolean {
  const selectRow = db.prepare('SELECT * FROM wordbook_catalog WHERE slug = ?');
  const selectBank = db.prepare("SELECT id FROM banks WHERE slug = ? AND kind = 'official'");

  const officialBanks = db.prepare('SELECT slug, version FROM banks WHERE kind = ?').all('official') as Array<{ slug: string; version: string | null }>;
  let localMap: Map<string, ManifestBook> | null = null;
  for (const bank of officialBanks) {
    const cat = selectRow.get(bank.slug) as CatalogRow | undefined;
    if (!cat || cat.bank_id === null || cat.bank_id === undefined) return true;
    if (bank.version === null || bank.version === undefined) {
      if (!localMap) localMap = getLocalBySlugLazy();
      if (localMap.has(bank.slug)) return true;
    }
  }

  for (const book of manifest.books) {
    const cat = selectRow.get(book.slug) as CatalogRow | undefined;
    if (!cat) return true;
    if (catalogFieldsDiffer(cat, catalogSyncFields(book))) return true;
    if (cat.manifest_fetched_at !== manifestFetchedAt) return true;
    if ((cat.bank_id === null || cat.bank_id === undefined) && selectBank.get(book.slug)) return true;
  }

  const slugs = manifest.books.map((book) => book.slug);
  if (slugs.length > 0) {
    const keep = new Set(slugs);
    const unlinked = db.prepare('SELECT slug FROM wordbook_catalog WHERE bank_id IS NULL').all() as Array<{ slug: string }>;
    if (unlinked.some((row) => !keep.has(row.slug))) return true;
  }
  return false;
}

function prepareCatalog(db: DB, manifest: WordbookManifestV2, manifestFetchedAt: string, nowIso: string): void {
  if (!catalogNeedsSync(db, manifest, manifestFetchedAt)) return;
  const tx = db.transaction(() => {
    reconcileLocalOfficialBanks(db, nowIso);
    syncCatalogFromManifest(db, manifest, manifestFetchedAt, nowIso);
  });
  tx.immediate();
}

// ---------------------------------------------------------------------------
// Module-level parsed manifest cache (at most 2 parsed manifests resident)
// ---------------------------------------------------------------------------

interface ParsedManifestCacheEntry {
  key: string;
  manifest: WordbookManifestV2;
}

const parsedManifestCache: ParsedManifestCacheEntry[] = [];

function manifestCacheKey(body: string, etag: string | null, fetchedAt: string): string {
  // FNV-1a hash avoids re-hashing with crypto overhead while still detecting
  // same-length body edits if etag/fetchedAt were reused.
  let h = 0x811c9dc5;
  for (let i = 0; i < body.length; i += 1) {
    h ^= body.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${etag ?? ''}|${fetchedAt}|${body.length}|${(h >>> 0).toString(16)}`;
}

function rememberParsedManifest(key: string, manifest: WordbookManifestV2): void {
  const existingIndex = parsedManifestCache.findIndex((entry) => entry.key === key);
  if (existingIndex >= 0) parsedManifestCache.splice(existingIndex, 1);
  parsedManifestCache.unshift({ key, manifest });
  if (parsedManifestCache.length > 2) parsedManifestCache.length = 2;
}

function getParsedCachedManifest(body: string, etag: string | null, fetchedAt: string): WordbookManifestV2 | null {
  const key = manifestCacheKey(body, etag, fetchedAt);
  const cached = parsedManifestCache.find((entry) => entry.key === key);
  if (cached) return cached.manifest;
  try {
    const parsed = parseManifest(body);
    rememberParsedManifest(key, parsed);
    return parsed;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Manifest resolution (TTL cache, ETag, fallbacks)
// ---------------------------------------------------------------------------

export async function resolveManifest(db: DB, now: Date, force: boolean): Promise<ResolvedManifest> {
  const nowIso = now.toISOString();
  const manifestUrl = (config.wordbookManifestUrl ?? '').trim();
  const cache = readManifestCache(db);
  let cachedManifest: WordbookManifestV2 | null = null;
  if (cache) {
    cachedManifest = getParsedCachedManifest(cache.body, cache.etag, cache.fetchedAt);
  }
  const ttl = Number.isFinite(config.wordbookManifestTtlMs) ? Math.max(0, config.wordbookManifestTtlMs) : 0;
  const age = cache ? now.getTime() - Date.parse(cache.fetchedAt) : Number.NaN;
  if (!force && cache && cachedManifest && Number.isFinite(age) && age >= 0 && age < ttl) {
    prepareCatalog(db, cachedManifest, cache.fetchedAt, nowIso);
    return {
      manifest: cachedManifest,
      info: { source: 'cache', fetchedAt: cache.fetchedAt, stale: false, error: null },
      manifestUrl,
      source: 'cache',
    };
  }

  let remoteError: string | null = null;
  if (!manifestUrl) {
    remoteError = '未配置词库清单地址';
  } else {
    try {
      const response = await fetchRemoteManifest(manifestUrl, cache?.etag ?? null, downloadTimeoutMs());
      if (response.status === 304) {
        if (!cache || !cachedManifest) throw new Error('远程返回 304 但没有可用缓存');
        if (response.etag) setMeta(db, META_MANIFEST_ETAG, response.etag);
        setMeta(db, META_MANIFEST_FETCHED_AT, nowIso);
        rememberParsedManifest(manifestCacheKey(cache.body, response.etag ?? cache.etag, nowIso), cachedManifest);
        prepareCatalog(db, cachedManifest, nowIso, nowIso);
        return {
          manifest: cachedManifest,
          info: { source: 'cache', fetchedAt: nowIso, stale: false, error: null },
          manifestUrl,
          source: 'cache',
        };
      }
      const body = response.body ?? '';
      const manifest = parseManifest(body);
      writeManifestCache(db, body, response.etag, nowIso);
      rememberParsedManifest(manifestCacheKey(body, response.etag, nowIso), manifest);
      prepareCatalog(db, manifest, nowIso, nowIso);
      return {
        manifest,
        info: { source: 'remote', fetchedAt: nowIso, stale: false, error: null },
        manifestUrl,
        source: 'remote',
      };
    } catch (error) {
      remoteError = errorMessage(error);
    }
  }

  // Remote failed: prefer the last known manifest cache (marked stale).
  if (cache && cachedManifest) {
    prepareCatalog(db, cachedManifest, cache.fetchedAt, nowIso);
    return {
      manifest: cachedManifest,
      info: { source: 'cache', fetchedAt: cache.fetchedAt, stale: true, error: remoteError },
      manifestUrl,
      source: 'cache',
    };
  }

  // No usable cache: fall back to the local manifest seed.
  try {
    const local = readManifest();
    prepareCatalog(db, local, nowIso, nowIso);
    return {
      manifest: local,
      info: { source: 'local', fetchedAt: nowIso, stale: true, error: remoteError },
      manifestUrl,
      source: 'local',
    };
  } catch (localError) {
    const reason = truncate(
      [remoteError, `本地清单不可用：${errorMessage(localError)}`].filter((part): part is string => Boolean(part)).join('；'),
      500,
    );
    throw appError(503, 'MANIFEST_UNAVAILABLE', undefined, { reason });
  }
}

// ---------------------------------------------------------------------------
// Catalog / response mapping
// ---------------------------------------------------------------------------

export function listCatalogRows(db: DB): CatalogRow[] {
  return db.prepare('SELECT * FROM wordbook_catalog ORDER BY sort_order ASC, slug ASC').all() as CatalogRow[];
}

function getCatalogRow(db: DB, slug: string): CatalogRow | undefined {
  return db.prepare('SELECT * FROM wordbook_catalog WHERE slug = ?').get(slug) as CatalogRow | undefined;
}

function mapCatalogBook(db: DB, row: CatalogRow): CatalogBook {
  let bank: BankRow | undefined;
  if (row.bank_id !== null && row.bank_id !== undefined) {
    bank = db.prepare('SELECT * FROM banks WHERE id = ?').get(row.bank_id) as BankRow | undefined;
  }
  return {
    slug: row.slug,
    title: row.title,
    description: row.description,
    sourceBookId: row.source_book_id ?? null,
    sortOrder: Number(row.sort_order),
    version: row.version,
    zipUrl: row.zip_url,
    sha256: row.sha256,
    fileSize: Number(row.file_size),
    wordCount: Number(row.word_count),
    status: row.status,
    bankId: bank ? bank.id : null,
    downloadedAt: row.downloaded_at ?? null,
    lastError: row.last_error ?? null,
    updateAvailable: bank ? bank.version !== row.version : false,
    bankWordCount: bank ? bankWordCount(db, bank.id) : null,
  };
}

function listCustomBankApis(db: DB, userId: number): BankApi[] {
  const rows = db.prepare("SELECT * FROM banks WHERE kind = 'custom' AND owner_user_id = ? ORDER BY id DESC").all(userId) as BankRow[];
  return rows.map((row) => mapBank(row, bankWordCount(db, row.id)));
}

/**
 * Any catalog row left in `downloading` without a live in-process download is
 * stale (previous crash / restart) and is reset to failed so the user can retry.
 */
export function cleanupStaleWordbookDownloads(db: DB, nowIso: string): number {
  const inFlight = getInFlight(db);
  const rows = db.prepare("SELECT slug FROM wordbook_catalog WHERE status = 'downloading'").all() as Array<{ slug: string }>;
  let changed = 0;
  for (const row of rows) {
    if (inFlight.has(row.slug)) continue;
    db.prepare(
      "UPDATE wordbook_catalog SET status = 'failed', last_error = ?, updated_at = ? WHERE slug = ? AND status = 'downloading'",
    ).run(STALE_DOWNLOAD_MESSAGE, nowIso, row.slug);
    changed += 1;
  }
  return changed;
}

export async function listWordbooks(db: DB, user: UserRow, now: Date, force: boolean): Promise<WordbooksResponse> {
  const resolved = await resolveManifest(db, now, force);
  const nowIso = now.toISOString();
  cleanupStaleWordbookDownloads(db, nowIso);
  const catalog = listCatalogRows(db).map((row) => mapCatalogBook(db, row));
  return { manifest: resolved.info, catalog, customBanks: listCustomBankApis(db, user.id) };
}

/**
 * Resolve the wordbook manifest in the background at API startup. The first
 * /api/wordbooks request otherwise waits for the remote manifest (or its
 * timeout/fallback), which is noticeable on local/LAN startup.
 */
export async function warmUpWordbookManifest(db: DB): Promise<boolean> {
  try {
    await resolveManifest(db, new Date(), false);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Download / import
// ---------------------------------------------------------------------------

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
  return cleaned.length > 0 ? cleaned : '_';
}

function zipFileName(zipUrl: string): string {
  try {
    const withoutQuery = zipUrl.split('?')[0] ?? zipUrl;
    const pathname = /^https?:\/\//i.test(withoutQuery) ? new URL(withoutQuery).pathname : withoutQuery;
    const base = path.posix.basename(pathname.replace(/\\/g, '/'));
    let decoded = base;
    try {
      decoded = decodeURIComponent(base);
    } catch {
      decoded = base;
    }
    const cleaned = decoded.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
    return cleaned.length > 0 ? cleaned : 'wordbook.zip';
  } catch {
    return 'wordbook.zip';
  }
}

function joinUrl(base: string, relative: string): string {
  return `${base.replace(/\/+$/, '')}/${relative.replace(/^\/+/, '')}`;
}

function localZipCandidates(zipUrl: string): string[] {
  const clean = zipUrl.split('?')[0] ?? zipUrl;
  const sourceDir = path.resolve(config.sourceBooksDir);
  const candidates: string[] = [];
  const byBasename = path.resolve(sourceDir, path.basename(clean));
  if (byBasename.startsWith(sourceDir + path.sep)) candidates.push(byBasename);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(clean)) {
    try {
      const byRepo = path.resolve(resolveFromRoot(clean));
      if (byRepo.startsWith(sourceDir + path.sep) && !candidates.includes(byRepo)) candidates.push(byRepo);
    } catch {
      /* ignore */
    }
  }
  return candidates;
}

interface ZipTarget {
  kind: 'url' | 'file';
  value: string;
}

function resolveZipTarget(zipUrl: string, manifestUrl: string): ZipTarget {
  if (/^https?:\/\//i.test(zipUrl)) return { kind: 'url', value: zipUrl };
  const rawBase = (config.wordbookRawBase ?? '').trim();
  if (rawBase) return { kind: 'url', value: joinUrl(rawBase, zipUrl) };
  if (/^https?:\/\//i.test(manifestUrl)) {
    try {
      return { kind: 'url', value: resolveRelativeZipUrl(zipUrl, manifestUrl) };
    } catch {
      /* fall through to local */
    }
  }
  return { kind: 'file', value: localZipCandidates(zipUrl)[0] ?? '' };
}

/**
 * zipUrl is relative to the repository root in the production manifest
 * (manifest lives at .../data/source-books/manifest.json, zipUrl is
 * "data/source-books/file.zip"). Test/other manifests may instead use paths
 * relative to the manifest directory ("zips/a.zip"). Support both: when the
 * zip path repeats a trailing part of the manifest directory, resolve it
 * against the ancestor directory before that overlap.
 */
export function resolveRelativeZipUrl(zipUrl: string, manifestUrl: string): string {
  const manifest = new URL(manifestUrl);
  const zipParts = zipUrl.replace(/^\.?\//, '').split('/').filter((part) => part.length > 0);
  const dirParts = manifest.pathname.split('/').filter((part) => part.length > 0);
  dirParts.pop(); // drop manifest file name
  let overlap = 0;
  for (let n = Math.min(dirParts.length, zipParts.length - 1); n >= 1; n -= 1) {
    if (dirParts.slice(dirParts.length - n).join('/') === zipParts.slice(0, n).join('/')) {
      overlap = n;
      break;
    }
  }
  if (overlap > 0 && zipParts.length > overlap) {
    const rootParts = dirParts.slice(0, dirParts.length - overlap);
    return new URL(`/${[...rootParts, ...zipParts].join('/')}`, manifest.origin).toString();
  }
  return new URL(zipUrl, manifestUrl).toString();
}

class ZipSizeLimitError extends Error {
  constructor(message = '词库文件过大') {
    super(message);
    this.name = 'ZipSizeLimitError';
  }
}

interface FileIntegrity {
  size: number;
  sha256: string;
}

async function hashLocalFileStream(filePath: string, maxBytes: number): Promise<FileIntegrity> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buf.length;
    if (size > maxBytes) throw new ZipSizeLimitError();
    hash.update(buf);
  }
  return { size, sha256: hash.digest('hex') };
}

async function copyAndHashLocalFile(srcPath: string, partPath: string, maxBytes: number): Promise<FileIntegrity> {
  const stat = fs.statSync(srcPath);
  if (stat.size > maxBytes) throw new ZipSizeLimitError();
  const hash = createHash('sha256');
  let size = 0;
  const fd = fs.openSync(partPath, 'w');
  try {
    for await (const chunk of fs.createReadStream(srcPath, { highWaterMark: 1024 * 1024 })) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      size += buf.length;
      if (size > maxBytes) throw new ZipSizeLimitError();
      hash.update(buf);
      fs.writeSync(fd, buf);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { size, sha256: hash.digest('hex') };
}

/**
 * Stream a remote zip straight into its .part file while hashing SHA-256 and
 * enforcing maxBytes incrementally. Never holds the archive in memory.
 */
async function fetchZipToFile(url: string, partPath: string, timeoutMs: number, maxBytes: number): Promise<FileIntegrity> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        redirect: 'follow',
        headers: { accept: 'application/zip, application/octet-stream, */*' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const lengthHeader = response.headers.get('content-length');
      if (lengthHeader !== null) {
        const declared = Number(lengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) throw new ZipSizeLimitError();
      }
      if (!response.body) throw new Error('词库响应内容为空');
      const hash = createHash('sha256');
      let size = 0;
      const fd = fs.openSync(partPath, 'w');
      try {
        const stream = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>);
        for await (const chunk of stream) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          size += buf.length;
          if (size > maxBytes) throw new ZipSizeLimitError();
          hash.update(buf);
          fs.writeSync(fd, buf);
        }
      } finally {
        fs.closeSync(fd);
      }
      return { size, sha256: hash.digest('hex') };
    } catch (fetchError) {
      try {
        fs.rmSync(partPath, { force: true });
      } catch {
        /* ignore */
      }
      if (fetchError instanceof ZipSizeLimitError) {
        controller.abort();
        throw fetchError;
      }
      if (!shouldTryCurlFallback(fetchError)) throw fetchError;
      try {
        await curlFetchToFile(url, partPath, timeoutMs, maxBytes, 'application/zip, application/octet-stream, */*');
        return await hashLocalFileStream(partPath, maxBytes);
      } catch (curlError) {
        try {
          fs.rmSync(partPath, { force: true });
        } catch {
          /* ignore */
        }
        if (curlError instanceof ZipSizeLimitError) throw curlError;
        if (!config.isTest) {
          console.error('[wordbooks] manifest curl fallback failed', { url, error: errorMessage(curlError) });
        }
        throw fetchError;
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

async function obtainZipToFile(book: ManifestBook, resolved: ResolvedManifest, partPath: string): Promise<FileIntegrity> {
  const maxBytes = maxZipBytes();
  if (book.fileSize > maxBytes) throw new ZipSizeLimitError();
  const target = resolveZipTarget(book.zipUrl, resolved.manifestUrl);
  let downloadError: string | null = null;
  if (target.kind === 'url') {
    try {
      return await fetchZipToFile(target.value, partPath, downloadTimeoutMs(), maxBytes);
    } catch (error) {
      try {
        fs.rmSync(partPath, { force: true });
      } catch {
        /* ignore */
      }
      downloadError = errorMessage(error);
    }
  }
  // Local seed fallback (also covers offline/development with a cached remote manifest).
  for (const candidate of localZipCandidates(book.zipUrl)) {
    try {
      if (!fs.existsSync(candidate)) continue;
      return await copyAndHashLocalFile(candidate, partPath, maxBytes);
    } catch (error) {
      try {
        fs.rmSync(partPath, { force: true });
      } catch {
        /* ignore */
      }
      downloadError = errorMessage(error);
    }
  }
  throw appError(502, 'WORD_BOOK_DOWNLOAD_FAILED', undefined, {
    reason: truncate(downloadError ?? '未找到可用的词库文件', 300),
  });
}

function importBookIntoBank(db: DB, book: ManifestBook, zipPath: string, nowIso: string): number {
  const tx = db.transaction((): number => {
    const existingBank = db.prepare('SELECT * FROM banks WHERE slug = ?').get(book.slug) as BankRow | undefined;
    if (existingBank && existingBank.kind !== 'official') {
      throw appError(502, 'WORD_BOOK_INVALID', '词库标识与现有自建词库冲突');
    }
    let bankId: number;
    if (existingBank) {
      // Keep the bank id (and therefore all user progress); update metadata/version only.
      db.prepare(
        `UPDATE banks SET title = ?, description = ?, source_book_id = ?, sort_order = ?, kind = 'official', owner_user_id = NULL, version = ? WHERE id = ?`,
      ).run(book.title, book.description ?? '', book.sourceBookId ?? null, book.sortOrder ?? 0, book.version, existingBank.id);
      bankId = existingBank.id;
    } else {
      const info = db.prepare(
        `INSERT INTO banks (slug, title, description, source_book_id, sort_order, kind, owner_user_id, version, created_at)
         VALUES (?, ?, ?, ?, ?, 'official', NULL, ?, ?)`,
      ).run(book.slug, book.title, book.description ?? '', book.sourceBookId ?? null, book.sortOrder ?? 0, book.version, nowIso);
      bankId = Number(info.lastInsertRowid);
    }

    const idByNormalized = new Map<string, number>();
    for (const row of db.prepare('SELECT id, normalized FROM words WHERE bank_id = ?').all(bankId) as Array<{ id: number; normalized: string }>) {
      idByNormalized.set(row.normalized, row.id);
    }
    const insertWord = db.prepare(
      `INSERT INTO words (
         bank_id, rank, headword, normalized, phonetic_us, phonetic_uk, meaning_zh, pos,
         definitions_json, examples_json, synonyms_json, phrases_json, memory_note,
         audio_us_param, audio_uk_param, enrichment_status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', ?)`,
    );
    const updateWord = db.prepare(
      `UPDATE words SET rank = ?, headword = ?, phonetic_us = ?, phonetic_uk = ?, meaning_zh = ?, pos = ?,
         definitions_json = ?, examples_json = ?, synonyms_json = ?, phrases_json = ?,
         memory_note = ?, audio_us_param = ?, audio_uk_param = ? WHERE id = ?`,
    );
    const seen = new Set<string>();
    let mappedTotal = 0;
    const batches = iterWordbookZipBatches(zipPath, WORD_IMPORT_BATCH_SIZE);
    let step = batches.next();
    while (!step.done) {
      const words: MappedWord[] = step.value;
      for (const word of words) {
        mappedTotal += 1;
        if (seen.has(word.normalized)) continue;
        seen.add(word.normalized);
        const definitionsJson = JSON.stringify(word.definitions ?? []);
        const examplesJson = JSON.stringify(word.examples ?? []);
        const synonymsJson = JSON.stringify(word.synonyms ?? []);
        const phrasesJson = JSON.stringify(word.phrases ?? []);
        const existingId = idByNormalized.get(word.normalized);
        if (existingId !== undefined) {
          // Upsert by normalized headword: keep word id, progress and enrichment fields.
          updateWord.run(
            word.rank, word.headword, word.phoneticUs, word.phoneticUk, word.meaningZh, word.pos,
            definitionsJson, examplesJson, synonymsJson, phrasesJson, word.memoryNote,
            word.audioUsParam, word.audioUkParam, existingId,
          );
        } else {
          const info = insertWord.run(
            bankId, word.rank, word.headword, word.normalized, word.phoneticUs, word.phoneticUk,
            word.meaningZh, word.pos, definitionsJson, examplesJson, synonymsJson, phrasesJson,
            word.memoryNote, word.audioUsParam, word.audioUkParam, nowIso,
          );
          idByNormalized.set(word.normalized, Number(info.lastInsertRowid));
        }
      }
      step = batches.next();
    }
    if (mappedTotal === 0) {
      throw appError(502, 'WORD_BOOK_INVALID', '词库压缩包中没有有效单词');
    }
    // Words that existed before but are absent from the new source are intentionally kept.

    // Catalog metadata is committed together with the words, but `status` stays
    // 'downloading' until the validated archive has been renamed into the cache.
    const updated = db.prepare(
      `UPDATE wordbook_catalog SET title = ?, description = ?, source_book_id = ?, sort_order = ?,
         version = ?, zip_url = ?, sha256 = ?, file_size = ?, word_count = ?,
         bank_id = ?, last_error = NULL, manifest_fetched_at = COALESCE(manifest_fetched_at, ?), updated_at = ?
       WHERE slug = ?`,
    ).run(
      book.title, book.description ?? '', book.sourceBookId ?? null, book.sortOrder ?? 0,
      book.version, book.zipUrl, book.sha256, book.fileSize, book.wordCount, bankId, nowIso, nowIso, book.slug,
    );
    if (updated.changes === 0) {
      db.prepare(
        `INSERT INTO wordbook_catalog (
           slug, title, description, source_book_id, sort_order, version, zip_url, sha256,
           file_size, word_count, status, bank_id, last_error, downloaded_at, manifest_fetched_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'downloading', ?, NULL, NULL, ?, ?)`,
      ).run(
        book.slug, book.title, book.description ?? '', book.sourceBookId ?? null, book.sortOrder ?? 0,
        book.version, book.zipUrl, book.sha256, book.fileSize, book.wordCount, bankId, nowIso, nowIso,
      );
    }
    return bankId;
  });
  return tx.immediate();
}

async function downloadAndImport(
  db: DB,
  book: ManifestBook,
  resolved: ResolvedManifest,
  slug: string,
  now: Date,
): Promise<DownloadResult> {
  const nowIso = now.toISOString();
  const cacheDir = path.join(config.wordbookCacheDir, safeSegment(slug), safeSegment(book.version));
  const finalPath = path.join(cacheDir, zipFileName(book.zipUrl));
  const partPath = `${finalPath}.part`;
  try {
    db.prepare("UPDATE wordbook_catalog SET status = 'downloading', last_error = NULL, updated_at = ? WHERE slug = ?").run(nowIso, slug);
    try {
      ensureDir(cacheDir);
      fs.rmSync(partPath, { force: true });
    } catch (error) {
      throw appError(502, 'WORD_BOOK_DOWNLOAD_FAILED', '无法创建词库缓存目录', { reason: truncate(errorMessage(error), 300) });
    }
    let integrity: FileIntegrity;
    try {
      integrity = await obtainZipToFile(book, resolved, partPath);
    } catch (error) {
      if (error instanceof ZipSizeLimitError) {
        throw appError(502, 'WORD_BOOK_INVALID', '词库文件过大', { reason: errorMessage(error) });
      }
      throw error;
    }

    // Validate size + SHA-256 before touching the database.
    if (integrity.size !== book.fileSize) {
      throw appError(502, 'WORD_BOOK_INVALID', `词库文件大小不符（期望 ${book.fileSize}，实际 ${integrity.size}）`);
    }
    if (integrity.sha256.toLowerCase() !== book.sha256.toLowerCase()) {
      throw appError(502, 'WORD_BOOK_INVALID', '词库文件 SHA-256 校验失败');
    }
    // 1) Transactional import/update of banks + words in batches; a failure rolls back and keeps the previous bank data.
    const bankId = importBookIntoBank(db, book, partPath, nowIso);
    // 2) Atomically move the validated archive into its final cache path.
    try {
      fs.renameSync(partPath, finalPath);
    } catch (error) {
      throw appError(502, 'WORD_BOOK_DOWNLOAD_FAILED', '词库文件保存失败', { reason: truncate(errorMessage(error), 300) });
    }
    // 3) Only now mark the catalog entry ready.
    db.prepare(
      `UPDATE wordbook_catalog SET status = 'ready', last_error = NULL, downloaded_at = ?,
         manifest_fetched_at = COALESCE(manifest_fetched_at, ?), updated_at = ? WHERE slug = ?`,
    ).run(nowIso, nowIso, nowIso, slug);
    return { bankId };
  } catch (error) {
    try {
      fs.rmSync(partPath, { force: true });
    } catch {
      /* ignore */
    }
    try {
      db.prepare("UPDATE wordbook_catalog SET status = 'failed', last_error = ?, updated_at = ? WHERE slug = ?").run(
        truncate(errorMessage(error), 500), nowIso, slug,
      );
    } catch {
      /* ignore catalog update errors */
    }
    if (error instanceof WordbookZipError) {
      throw appError(502, 'WORD_BOOK_INVALID', '词库压缩包无法解析', { reason: truncate(errorMessage(error), 300) });
    }
    if (error instanceof AppError) throw error;
    // Unexpected import/fs failure: keep the contract's 502 code and expose the reason in details.
    throw appError(502, 'WORD_BOOK_DOWNLOAD_FAILED', undefined, { reason: truncate(errorMessage(error), 300) });
  }
}

function catalogBookFromRow(row: CatalogRow): ManifestBook {
  return {
    slug: row.slug,
    title: row.title,
    description: row.description,
    sourceBookId: row.source_book_id ?? null,
    sortOrder: Number(row.sort_order),
    version: row.version,
    zipUrl: row.zip_url,
    sha256: row.sha256,
    fileSize: Number(row.file_size),
    wordCount: Number(row.word_count),
  };
}

export async function selectWordbook(db: DB, user: UserRow, slug: string, now: Date): Promise<SelectWordbookResponse> {
  const nowIso = now.toISOString();
  const resolved = await resolveManifest(db, now, false);
  cleanupStaleWordbookDownloads(db, nowIso);

  const catalogRow = getCatalogRow(db, slug);
  if (!catalogRow) throw appError(404, 'WORD_BOOK_NOT_FOUND');
  const book = resolved.manifest.books.find((item) => item.slug === slug) ?? catalogBookFromRow(catalogRow);

  const existingBank = catalogRow.bank_id !== null && catalogRow.bank_id !== undefined
    ? (db.prepare('SELECT * FROM banks WHERE id = ?').get(catalogRow.bank_id) as BankRow | undefined)
    : undefined;

  let bankId: number;
  if (existingBank && existingBank.kind === 'official' && existingBank.version === catalogRow.version) {
    bankId = existingBank.id;
    // The data is already current; repair a stale failed/idle catalog marker.
    if (catalogRow.status !== 'ready' || catalogRow.last_error !== null || catalogRow.downloaded_at === null) {
      db.prepare(
        "UPDATE wordbook_catalog SET status = 'ready', last_error = NULL, bank_id = ?, downloaded_at = COALESCE(downloaded_at, ?), updated_at = ? WHERE slug = ?",
      ).run(existingBank.id, nowIso, nowIso, slug);
    }
  } else {
    const inFlight = getInFlight(db);
    let pending = inFlight.get(slug);
    if (!pending) {
      // Same-slug singleflight sits outside the global import semaphore: callers
      // for the same slug share one queued/running job and one permit.
      pending = withImportPermit(() => downloadAndImport(db, book, resolved, slug, now));
      inFlight.set(slug, pending);
      const clear = (): void => {
        if (inFlight.get(slug) === pending) inFlight.delete(slug);
      };
      pending.then(clear, clear);
    }
    const result = await pending;
    bankId = result.bankId;
  }

  // Selecting a catalog entry makes it the user's current bank.
  ensureSettings(db, user.id, nowIso);
  db.prepare('UPDATE user_settings SET current_bank_id = ?, updated_at = ? WHERE user_id = ?').run(bankId, nowIso, user.id);

  const bankRow = getAccessibleBank(db, user.id, bankId);
  const finalCatalog = getCatalogRow(db, slug);
  if (!finalCatalog) throw appError(404, 'WORD_BOOK_NOT_FOUND');
  return {
    bank: mapBank(bankRow, bankWordCount(db, bankId)),
    catalog: mapCatalogBook(db, finalCatalog),
  };
}
