import { rowChanges, type Db, type SqlStatement } from '../db.ts';
import type { Env } from '../env.ts';
import { appError } from '../errors.ts';
import type { CatalogBook, ManifestInfo, SelectWordbookResponse, WordbooksResponse } from '../api-types.ts';
import type { BankApi, BankRow, UserRow } from '../types.ts';
import { bankWordCount, mapBank } from './bankAccess.ts';
import {
  errorMessage,
  readManifestFromR2,
  truncate,
  type LoadedManifest,
  type ManifestBook,
  type WordbookManifestV2,
} from './wordbookImport.ts';

export {
  ManifestValidationError,
  loadVerifiedWordbookZip,
  mapWordEntry,
  normalizeWord,
  parseManifest,
  readManifestFromR2,
  readWordbookZipBytes,
  wordbookZipKey,
} from './wordbookImport.ts';
export type { ManifestBook, WordbookManifestV2 } from './wordbookImport.ts';

export type CatalogStatus = 'idle' | 'downloading' | 'ready' | 'failed';

export interface CatalogRow {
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

// Lightweight manifest metadata in app_meta. The manifest body lives in R2 only.
export const META_MANIFEST_FETCHED_AT = 'wordbook.manifest.fetchedAt';
export const META_MANIFEST_UPDATED_AT = 'wordbook.manifest.updatedAt';
export const META_MANIFEST_SHA256 = 'wordbook.manifest.sha256';
export const META_MANIFEST_BODY = 'wordbook.manifest.body';
export const MANIFEST_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const STALE_DOWNLOAD_MESSAGE = '下载中断，请重试';
/** A `downloading` row untouched for this long is considered abandoned by its Workflow. */
export const STALE_DOWNLOADING_MS = 60 * 60 * 1000;
/** Cap on Workflows created by one Cron run to avoid import storms. */
export const MAX_IMPORT_CLAIMS_PER_RUN = 10;

export interface ManifestMeta {
  fetchedAt: string | null;
  updatedAt: string | null;
  sha256: string | null;
}

async function readMeta(db: Db, keys: string[]): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const placeholders = keys.map(() => '?').join(', ');
  const rows = await db.all<{ key: string; value: string }>(
    `SELECT key, value FROM app_meta WHERE key IN (${placeholders})`,
    keys,
  );
  return new Map(rows.map((row) => [row.key, row.value]));
}

export async function readManifestMeta(db: Db): Promise<ManifestMeta> {
  const meta = await readMeta(db, [META_MANIFEST_FETCHED_AT, META_MANIFEST_UPDATED_AT, META_MANIFEST_SHA256]);
  return {
    fetchedAt: meta.get(META_MANIFEST_FETCHED_AT) ?? null,
    updatedAt: meta.get(META_MANIFEST_UPDATED_AT) ?? null,
    sha256: meta.get(META_MANIFEST_SHA256) ?? null,
  };
}

/** Store only light metadata; the full manifest body is never written to D1. */
export async function writeManifestMeta(db: Db, loaded: LoadedManifest, fetchedAt: string): Promise<void> {
  const upsert = (key: string, value: string): SqlStatement => ({
    sql: 'INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    params: [key, value],
  });
  const statements: SqlStatement[] = [
    upsert(META_MANIFEST_FETCHED_AT, fetchedAt),
    upsert(META_MANIFEST_UPDATED_AT, loaded.manifest.updatedAt),
    upsert(META_MANIFEST_SHA256, loaded.sha256),
  ];
  if (loaded.etag) statements.push(upsert('wordbook.manifest.etag', loaded.etag));
  // The legacy full-body cache has been replaced by the R2 manifest object.
  statements.push({ sql: 'DELETE FROM app_meta WHERE key = ?', params: [META_MANIFEST_BODY] });
  await db.batch(statements);
}

/** Manifest info derived from D1 only (no R2 access, no writes). */
export async function manifestInfoFromCache(db: Db, now: Date): Promise<ManifestInfo> {
  const meta = await readManifestMeta(db);
  if (!meta.fetchedAt) return { source: 'none', fetchedAt: null, stale: true, error: null };
  const age = now.getTime() - Date.parse(meta.fetchedAt);
  const stale = !Number.isFinite(age) || age >= MANIFEST_CACHE_TTL_MS;
  return { source: 'cache', fetchedAt: meta.fetchedAt, stale, error: null };
}

async function runStatementBatches(db: Db, statements: SqlStatement[], batchSize = 40): Promise<void> {
  for (let index = 0; index < statements.length; index += batchSize) {
    await db.batch(statements.slice(index, index + batchSize));
  }
}

const UPSERT_CATALOG_SQL = `INSERT INTO wordbook_catalog (
  slug, title, description, source_book_id, sort_order, version, zip_url, sha256,
  file_size, word_count, status, bank_id, last_error, downloaded_at, manifest_fetched_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', NULL, NULL, NULL, ?, ?)
ON CONFLICT(slug) DO UPDATE SET
  title = excluded.title,
  description = excluded.description,
  source_book_id = excluded.source_book_id,
  sort_order = excluded.sort_order,
  version = excluded.version,
  zip_url = excluded.zip_url,
  sha256 = excluded.sha256,
  file_size = excluded.file_size,
  word_count = excluded.word_count,
  manifest_fetched_at = excluded.manifest_fetched_at,
  updated_at = CASE WHEN wordbook_catalog.status = 'downloading' THEN wordbook_catalog.updated_at ELSE excluded.updated_at END`;

const LINK_CATALOG_SQL = `UPDATE wordbook_catalog
SET bank_id = ?,
    status = CASE WHEN status IN ('idle', 'failed') THEN 'ready' ELSE status END,
    downloaded_at = COALESCE(downloaded_at, ?),
    last_error = CASE WHEN status IN ('idle', 'failed') THEN NULL ELSE last_error END,
    updated_at = CASE WHEN status = 'downloading' THEN updated_at ELSE ? END
WHERE slug = ? AND bank_id IS NULL`;

/**
 * Port of the API's reconcileLocalOfficialBanks: link official banks to catalog
 * rows. `banks.version` is only backfilled when the catalog is already ready and
 * matches the manifest, so a half-imported bank (version NULL, downloading) is
 * never advertised as current.
 */
export async function reconcileOfficialBanks(db: Db, manifest: WordbookManifestV2 | null, nowIso: string): Promise<void> {
  const bySlug = new Map<string, ManifestBook>();
  for (const book of manifest?.books ?? []) bySlug.set(book.slug, book);
  const banks = await db.all<BankRow>("SELECT * FROM banks WHERE kind = 'official' ORDER BY id");
  const catalogRows = await db.all<CatalogRow>('SELECT * FROM wordbook_catalog');
  const catalogBySlug = new Map(catalogRows.map((row) => [row.slug, row]));
  const statements: SqlStatement[] = [];

  for (const bank of banks) {
    const book = bySlug.get(bank.slug) ?? null;
    const catalog = catalogBySlug.get(bank.slug);
    if (catalog) {
      const unlinked = catalog.bank_id === null || catalog.bank_id === undefined;
      const promoted = unlinked && (catalog.status === 'idle' || catalog.status === 'failed');
      if (unlinked) {
        statements.push({
          sql: `UPDATE wordbook_catalog
                SET bank_id = ?, status = ?, downloaded_at = COALESCE(downloaded_at, ?),
                    last_error = CASE WHEN ? = 1 THEN NULL ELSE last_error END,
                    updated_at = CASE WHEN status = 'downloading' THEN updated_at ELSE ? END
                WHERE slug = ?`,
          params: [bank.id, promoted ? 'ready' : catalog.status, nowIso, promoted ? 1 : 0, nowIso, bank.slug],
        });
      }
      const effectiveStatus = promoted ? 'ready' : catalog.status;
      if ((bank.version === null || bank.version === undefined) && effectiveStatus === 'ready') {
        if (book && catalog.version === book.version) {
          statements.push({ sql: 'UPDATE banks SET version = ? WHERE id = ? AND version IS NULL', params: [book.version, bank.id] });
        } else if (!book && catalog.version) {
          statements.push({ sql: 'UPDATE banks SET version = ? WHERE id = ? AND version IS NULL', params: [catalog.version, bank.id] });
        }
      }
      // Heal a stale marker once the bank already carries the catalog version.
      if (
        bank.version !== null && bank.version !== undefined && bank.version === catalog.version
        && (catalog.status === 'idle' || catalog.status === 'failed')
      ) {
        statements.push({
          sql: `UPDATE wordbook_catalog SET status = 'ready', last_error = NULL, bank_id = ?,
                      downloaded_at = COALESCE(downloaded_at, ?), updated_at = ?
                WHERE slug = ? AND status IN ('idle', 'failed')`,
          params: [bank.id, nowIso, nowIso, bank.slug],
        });
      }
    } else {
      const actualWordCount = await bankWordCount(db, bank.id);
      const version = book?.version ?? bank.version ?? 'local';
      statements.push({
        sql: `INSERT INTO wordbook_catalog (
               slug, title, description, source_book_id, sort_order, version, zip_url, sha256,
               file_size, word_count, status, bank_id, last_error, downloaded_at, manifest_fetched_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, NULL, ?, ?, ?)`,
        params: [
          bank.slug, bank.title, bank.description, bank.source_book_id ?? null, Number(bank.sort_order), version,
          book?.zipUrl ?? '', book?.sha256 ?? '', book?.fileSize ?? 0, book?.wordCount ?? actualWordCount,
          bank.id, nowIso, book ? nowIso : null, nowIso,
        ],
      });
      if ((bank.version === null || bank.version === undefined) && book) {
        statements.push({ sql: 'UPDATE banks SET version = ? WHERE id = ? AND version IS NULL', params: [book.version, bank.id] });
      }
    }
  }
  await runStatementBatches(db, statements);
}

/** Port of syncCatalogFromManifest: upsert light catalog metadata; never touches banks.version. */
export async function syncCatalogFromManifest(
  db: Db,
  manifest: WordbookManifestV2,
  manifestFetchedAt: string,
  nowIso: string,
): Promise<void> {
  const officialBanks = await db.all<{ id: number; slug: string }>("SELECT id, slug FROM banks WHERE kind = 'official'");
  const bankIdBySlug = new Map(officialBanks.map((bank) => [bank.slug, numberId(bank.id)]));
  const statements: SqlStatement[] = [];
  for (const book of manifest.books) {
    statements.push({
      sql: UPSERT_CATALOG_SQL,
      params: [
        book.slug, book.title, book.description ?? '', book.sourceBookId ?? null, book.sortOrder ?? 0,
        book.version, book.zipUrl, book.sha256, book.fileSize, book.wordCount, manifestFetchedAt, nowIso,
      ],
    });
    const bankId = bankIdBySlug.get(book.slug);
    if (bankId !== undefined) {
      statements.push({ sql: LINK_CATALOG_SQL, params: [bankId, nowIso, nowIso, book.slug] });
    }
  }
  await runStatementBatches(db, statements);

  // Never-downloaded ghost rows no longer listed by the manifest are dropped;
  // rows linked to a downloaded bank stay so old/offline banks keep working.
  const unlinkedRows = await db.all<{ slug: string }>('SELECT slug FROM wordbook_catalog WHERE bank_id IS NULL');
  const listed = new Set(manifest.books.map((book) => book.slug));
  const ghosts = unlinkedRows.filter((row) => !listed.has(row.slug));
  if (ghosts.length > 0) {
    await runStatementBatches(
      db,
      ghosts.map((ghost) => ({ sql: 'DELETE FROM wordbook_catalog WHERE slug = ? AND bank_id IS NULL', params: [ghost.slug] })),
    );
  }
}

function numberId(value: number | string): number {
  return Number(value);
}

export async function calibrateCatalogFromManifest(
  db: Db,
  manifest: WordbookManifestV2,
  manifestFetchedAt: string,
  nowIso: string,
): Promise<void> {
  await reconcileOfficialBanks(db, manifest, nowIso);
  await syncCatalogFromManifest(db, manifest, manifestFetchedAt, nowIso);
}

/** Read R2 manifest, persist light metadata and calibrate the D1 catalog (no zip access). */
export async function calibrateCatalogFromStorage(env: Env, db: Db, now: Date): Promise<LoadedManifest> {
  const loaded = await readManifestFromR2(env.STORAGE);
  const nowIso = now.toISOString();
  await writeManifestMeta(db, loaded, nowIso);
  await calibrateCatalogFromManifest(db, loaded.manifest, nowIso, nowIso);
  return loaded;
}

// ---------------------------------------------------------------------------
// Catalog / response mapping
// ---------------------------------------------------------------------------

interface CatalogListRow extends CatalogRow {
  bank_ref_id: number | null;
  bank_version: string | null;
  bank_word_count: number | null;
}

const CATALOG_LIST_SQL = `SELECT c.*, b.id AS bank_ref_id, b.version AS bank_version,
  CASE WHEN b.id IS NULL THEN NULL ELSE (SELECT COUNT(*) FROM words w WHERE w.bank_id = b.id) END AS bank_word_count
  FROM wordbook_catalog c
  LEFT JOIN banks b ON b.id = c.bank_id
  ORDER BY c.sort_order ASC, c.slug ASC`;

function mapCatalogListRow(row: CatalogListRow): CatalogBook {
  // A partially imported initial book has a bank row with version=NULL. It is
  // not selectable until finalize writes a version; do not expose it as usable.
  const hasBank = row.bank_ref_id !== null
    && row.bank_ref_id !== undefined
    && row.bank_version !== null
    && row.bank_version !== undefined;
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
    bankId: hasBank ? Number(row.bank_ref_id) : null,
    downloadedAt: row.downloaded_at ?? null,
    lastError: row.last_error ?? null,
    updateAvailable: hasBank ? row.bank_version !== row.version : false,
    bankWordCount: hasBank ? Number(row.bank_word_count ?? 0) : null,
  };
}

function mapCatalogBook(row: CatalogRow, bank: BankRow | null, wordCount: number | null): CatalogBook {
  const usableBank = bank !== null && bank.version !== null ? bank : null;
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
    bankId: usableBank ? Number(usableBank.id) : null,
    downloadedAt: row.downloaded_at ?? null,
    lastError: row.last_error ?? null,
    updateAvailable: usableBank ? usableBank.version !== row.version : false,
    bankWordCount: usableBank ? wordCount : null,
  };
}

export async function listCatalogRows(db: Db): Promise<CatalogRow[]> {
  return await db.all<CatalogRow>('SELECT * FROM wordbook_catalog ORDER BY sort_order ASC, slug ASC');
}

export async function getCatalogRow(db: Db, slug: string): Promise<CatalogRow | null> {
  return await db.first<CatalogRow>('SELECT * FROM wordbook_catalog WHERE slug = ?', [slug]);
}

async function listCustomBankApis(db: Db, userId: number): Promise<BankApi[]> {
  const rows = await db.all<BankRow & { word_count: number }>(
    `SELECT b.*, (SELECT COUNT(*) FROM words w WHERE w.bank_id = b.id) AS word_count
     FROM banks b WHERE b.kind = 'custom' AND b.owner_user_id = ? ORDER BY b.id DESC`,
    [userId],
  );
  return rows.map((row) => mapBank(row, Number(row.word_count)));
}

export async function listWordbooksResponse(db: Db, user: UserRow, manifestInfo: ManifestInfo): Promise<WordbooksResponse> {
  const rows = await db.all<CatalogListRow>(CATALOG_LIST_SQL);
  const catalog = rows.map(mapCatalogListRow);
  const customBanks = await listCustomBankApis(db, user.id);
  return { manifest: manifestInfo, catalog, customBanks };
}

/**
 * GET /api/wordbooks (read-only).
 * - always D1 catalog + the caller's custom banks; no stale cleanup, no writes.
 * - `refresh: true` re-reads the R2 manifest only to compare/report, never writes D1
 *   and never starts a Workflow.
 */
export async function listWordbooks(
  env: Env,
  db: Db,
  user: UserRow,
  now: Date,
  refresh: boolean,
): Promise<WordbooksResponse> {
  const nowIso = now.toISOString();
  let manifestInfo: ManifestInfo;
  if (refresh) {
    try {
      // Compare against the published R2 manifest; this branch is strictly read-only.
      await readManifestFromR2(env.STORAGE);
      manifestInfo = { source: 'remote', fetchedAt: nowIso, stale: false, error: null };
    } catch (error) {
      const meta = await readManifestMeta(db);
      if (!meta.fetchedAt) {
        throw appError(503, 'MANIFEST_UNAVAILABLE', undefined, { reason: truncate(errorMessage(error), 500) });
      }
      manifestInfo = {
        source: 'cache',
        fetchedAt: meta.fetchedAt,
        stale: true,
        error: truncate(errorMessage(error), 500),
      };
    }
  } else {
    manifestInfo = await manifestInfoFromCache(db, now);
  }
  return await listWordbooksResponse(db, user, manifestInfo);
}

/**
 * POST /api/wordbooks/refresh: calibrate catalog light metadata/version markers from
 * the R2 manifest using the primary DB. Never reads zip objects, never imports words
 * and never triggers a Workflow.
 */
export async function refreshWordbooks(env: Env, db: Db, user: UserRow, now: Date): Promise<WordbooksResponse> {
  const nowIso = now.toISOString();
  try {
    await calibrateCatalogFromStorage(env, db, now);
    return await listWordbooksResponse(db, user, { source: 'remote', fetchedAt: nowIso, stale: false, error: null });
  } catch (error) {
    const meta = await readManifestMeta(db);
    if (!meta.fetchedAt) {
      throw appError(503, 'MANIFEST_UNAVAILABLE', undefined, { reason: truncate(errorMessage(error), 500) });
    }
    return await listWordbooksResponse(db, user, {
      source: 'cache',
      fetchedAt: meta.fetchedAt,
      stale: true,
      error: truncate(errorMessage(error), 500),
    });
  }
}

async function setCurrentBank(db: Db, userId: number, bankId: number, nowIso: string): Promise<void> {
  await db.run(
    `INSERT INTO user_settings (user_id, current_bank_id, audio_source, explain_source, accent, theme, updated_at)
     VALUES (?, ?, 'auto', 'auto', 'us', 'light', ?)
     ON CONFLICT(user_id) DO UPDATE SET current_bank_id = excluded.current_bank_id, updated_at = excluded.updated_at`,
    [userId, bankId, nowIso],
  );
}

/**
 * POST /api/wordbooks/catalog/:slug/select.
 * - Latest ready version: select it directly (and repair a stale catalog marker).
 * - Old version still usable while a newer version is idle/downloading/failed:
 *   select the old bank and return the current catalog row; Cron owns the update.
 * - Nothing usable yet: report in-progress/failed; never download or start a Workflow.
 */
export async function selectWordbook(
  db: Db,
  user: UserRow,
  rawSlug: string,
  now: Date,
): Promise<SelectWordbookResponse> {
  const nowIso = now.toISOString();
  const slug = typeof rawSlug === 'string' ? rawSlug.trim() : '';
  if (!slug) throw appError(404, 'WORD_BOOK_NOT_FOUND');

  const catalog = await getCatalogRow(db, slug);
  if (!catalog) throw appError(404, 'WORD_BOOK_NOT_FOUND');
  const bank = catalog.bank_id !== null && catalog.bank_id !== undefined
    ? await db.first<BankRow>('SELECT * FROM banks WHERE id = ?', [catalog.bank_id])
    : null;

  let selectedBank: BankRow;
  if (bank && bank.kind !== 'official') {
    throw appError(502, 'WORD_BOOK_INVALID', '词库标识与现有自建词库冲突');
  }
  const usableVersion = bank && bank.version !== null && bank.version !== undefined;
  if (bank && usableVersion && bank.version === catalog.version) {
    selectedBank = bank;
    if (catalog.status !== 'ready' || catalog.last_error !== null || catalog.downloaded_at === null) {
      await db.run(
        `UPDATE wordbook_catalog SET status = 'ready', last_error = NULL, bank_id = ?,
                    downloaded_at = COALESCE(downloaded_at, ?), updated_at = ?
         WHERE slug = ?`,
        [bank.id, nowIso, nowIso, slug],
      );
    }
  } else if (bank && usableVersion) {
    // Previous version is still usable while the catalog advertises a newer version.
    selectedBank = bank;
  } else if (catalog.status === 'failed') {
    throw appError(502, 'WORD_BOOK_DOWNLOAD_FAILED', undefined, catalog.last_error ? { reason: truncate(catalog.last_error, 300) } : undefined);
  } else {
    throw appError(409, 'WORD_BOOK_IN_PROGRESS');
  }

  await setCurrentBank(db, user.id, selectedBank.id, nowIso);
  const finalCatalog = await getCatalogRow(db, slug);
  if (!finalCatalog) throw appError(404, 'WORD_BOOK_NOT_FOUND');
  const finalBank = await db.first<BankRow>('SELECT * FROM banks WHERE id = ?', [selectedBank.id]);
  if (!finalBank) throw appError(404, 'WORD_BOOK_NOT_FOUND');
  const wordCount = await bankWordCount(db, finalBank.id);
  return {
    bank: mapBank(finalBank, wordCount),
    catalog: mapCatalogBook(finalCatalog, finalBank, wordCount),
  };
}

// ---------------------------------------------------------------------------
// Cron helpers: stale cleanup, import candidate scan and conditional claim
// ---------------------------------------------------------------------------

/** Reset abandoned `downloading` rows to failed. Cron calls this before calibration. */
export async function cleanupStaleWordbookDownloads(
  db: Db,
  nowIso: string,
  staleAfterMs: number = STALE_DOWNLOADING_MS,
): Promise<number> {
  const cutoff = new Date(Date.parse(nowIso) - staleAfterMs).toISOString();
  const result = await db.run(
    `UPDATE wordbook_catalog SET status = 'failed', last_error = ?, updated_at = ?
     WHERE status = 'downloading' AND updated_at <= ?`,
    [STALE_DOWNLOAD_MESSAGE, nowIso, cutoff],
  );
  return rowChanges(result);
}

export interface ImportCandidate {
  slug: string;
  reason: 'import' | 'update' | 'retry';
  expectedStatus: CatalogStatus;
  expectedVersion: string;
  expectedUpdatedAt: string;
}

interface CandidateRow {
  slug: string;
  status: CatalogStatus;
  version: string;
  sort_order: number;
  updated_at: string;
  bank_pk: number | null;
  bank_kind: string | null;
  bank_version: string | null;
}

/**
 * Rows that need an import/update and are not currently downloading, in catalog order:
 * - initial import: catalog row without an official bank (idle/failed/ready)
 * - retry: official bank with version NULL (previously failed first import)
 * - update: official bank exists but bank.version !== catalog.version (updateAvailable)
 */
export async function listImportCandidates(db: Db, limit: number = MAX_IMPORT_CLAIMS_PER_RUN): Promise<ImportCandidate[]> {
  const rows = await db.all<CandidateRow>(
    `SELECT c.slug, c.status, c.version, c.sort_order, c.updated_at,
            b.id AS bank_pk, b.kind AS bank_kind, b.version AS bank_version
     FROM wordbook_catalog c LEFT JOIN banks b ON b.id = c.bank_id
     WHERE c.status <> 'downloading'
     ORDER BY c.sort_order ASC, c.slug ASC`,
  );
  const candidates: ImportCandidate[] = [];
  for (const row of rows) {
    const hasBank = row.bank_pk !== null && row.bank_pk !== undefined;
    let reason: ImportCandidate['reason'] | null = null;
    if (!hasBank) {
      reason = row.status === 'failed' ? 'retry' : 'import';
    } else if (row.bank_kind === 'official') {
      if (row.bank_version === null || row.bank_version === undefined) reason = 'retry';
      else if (row.bank_version !== row.version) reason = 'update';
    }
    if (!reason) continue;
    candidates.push({
      slug: row.slug,
      reason,
      expectedStatus: row.status,
      expectedVersion: row.version,
      expectedUpdatedAt: row.updated_at,
    });
    if (candidates.length >= limit) break;
  }
  return candidates;
}

/** CAS-claim a catalog row for import (conditioned on the snapshot Cron just read). */
export async function claimCatalogForImport(db: Db, candidate: ImportCandidate, nowIso: string): Promise<boolean> {
  const result = await db.run(
    `UPDATE wordbook_catalog SET status = 'downloading', last_error = NULL, updated_at = ?
     WHERE slug = ? AND status = ? AND version = ? AND updated_at = ? AND status <> 'downloading'`,
    [nowIso, candidate.slug, candidate.expectedStatus, candidate.expectedVersion, candidate.expectedUpdatedAt],
  );
  return rowChanges(result) === 1;
}
