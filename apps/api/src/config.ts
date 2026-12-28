import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Repository root: apps/api/src -> ../../.. */
export const ROOT_DIR = path.resolve(here, '../../..');

function env(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

export function resolveFromRoot(p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(ROOT_DIR, p);
}

export const config = {
  port: Number(env('PORT', '3101')),
  host: env('HOST', '127.0.0.1'),
  appOrigin: env('APP_ORIGIN', 'http://localhost:5173'),
  defaultTimezone: env('DEFAULT_TIMEZONE', 'Asia/Shanghai'),
  databasePath: resolveFromRoot(env('DATABASE_PATH', 'data/easily-english.db')),
  allowRegistration: env('ALLOW_REGISTRATION', 'true') !== 'false',
  inviteCode: env('INVITE_CODE', ''),
  chromiumPath: env('CHROMIUM_PATH', ''),
  webDistDir: path.join(ROOT_DIR, 'apps/web/dist'),
  sourceBooksDir: path.join(ROOT_DIR, 'data/source-books'),
  audioCacheDir: resolveFromRoot(env('AUDIO_CACHE_DIR', 'data/cache/audio')), 
  /** Per-account custom word fonts (uploaded via /api/settings/font). Lives under data/ so the Docker data volume persists it. */
  fontsDir: resolveFromRoot(env('FONTS_DIR', 'data/fonts')),
  wordbookManifestUrl: env(
    'WORD_BOOK_MANIFEST_URL',
    'https://raw.githubusercontent.com/YangZiyueZY/EasyEnglishLearning/main/data/source-books/manifest.json',
  ),
  wordbookRawBase: env('WORD_BOOK_RAW_BASE', ''),
  wordbookCacheDir: resolveFromRoot(env('WORDBOOK_CACHE_DIR', 'data/cache/wordbooks')), 
  wordbookManifestTtlMs: Number(env('WORD_BOOK_MANIFEST_TTL_MS', '600000')),
  wordbookDownloadTimeoutMs: Number(env('WORD_BOOK_DOWNLOAD_TIMEOUT_MS', '30000')),
  // PDF lifecycle: keep Chromium lazy and reclaim it when idle to save standby RAM.
  pdfWarmup: env('PDF_WARMUP', 'false') === 'true',
  pdfBrowserIdleMs: Number(env('PDF_BROWSER_IDLE_MS', '600000')),
  pdfMaxQueue: Number(env('PDF_MAX_QUEUE', '8')),
  pdfWorkerIsolation: env('PDF_WORKER_ISOLATION', 'true') !== 'false',
  // Wordbook import safety limits (existing largest source book is ~5.1 MiB).
  wordbookMaxZipBytes: Number(env('WORDBOOK_MAX_ZIP_BYTES', String(32 * 1024 * 1024))),
  wordbookMaxUncompressedBytes: Number(env('WORDBOOK_MAX_UNCOMPRESSED_BYTES', String(96 * 1024 * 1024))),
  wordbookImportConcurrency: Number(env('WORDBOOK_IMPORT_CONCURRENCY', '2')),
  // SQLite cache sizing in KiB (negative PRAGMA cache_size) and mmap window bytes.
  sqliteCacheKb: Number(env('SQLITE_CACHE_KB', '16384')),
  sqliteMmapBytes: Number(env('SQLITE_MMAP_BYTES', String(64 * 1024 * 1024))),
  sqliteTempStore: env('SQLITE_TEMP_STORE', 'MEMORY'),
  isTest: process.env.NODE_ENV === 'test',
};

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}
