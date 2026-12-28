import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { config, ensureDir } from '../config.ts';

export type DB = Database.Database;

const here = path.dirname(fileURLToPath(import.meta.url));
export const SCHEMA_PATH = path.join(here, 'schema.sql');

export function openDb(dbPath: string = config.databasePath): DB {
  if (dbPath !== ':memory:') ensureDir(path.dirname(dbPath));
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  // Local/LAN workload: keep cache/mmap bounded via config instead of a fixed
  // 64 MiB page cache + 256 MiB mmap window per connection.
  const cacheKb = Number.isFinite(config.sqliteCacheKb) ? Math.max(1024, Math.trunc(config.sqliteCacheKb)) : 16384;
  const mmapBytes = Number.isFinite(config.sqliteMmapBytes) && config.sqliteMmapBytes >= 0
    ? Math.trunc(config.sqliteMmapBytes)
    : 64 * 1024 * 1024;
  const tempStoreRaw = String(config.sqliteTempStore ?? '').trim().toUpperCase();
  const tempStore = tempStoreRaw === 'FILE' ? 'FILE' : 'MEMORY';
  db.pragma(`cache_size = -${cacheKb}`);
  db.pragma(`mmap_size = ${mmapBytes}`);
  db.pragma(`temp_store = ${tempStore}`);
  return db;
}

export function applySchema(db: DB): void {
  db.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'));
  migrateSchema(db);
}

function hasColumn(db: DB, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

/**
 * Idempotent additive migrations for databases created before the wordbook /
 * custom-bank / AI feature phase. Fresh databases already have every column.
 */
export function migrateSchema(db: DB): void {
  if (!hasColumn(db, 'banks', 'kind')) {
    db.exec("ALTER TABLE banks ADD COLUMN kind TEXT NOT NULL DEFAULT 'official'");
  }
  if (!hasColumn(db, 'banks', 'owner_user_id')) {
    db.exec('ALTER TABLE banks ADD COLUMN owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE');
  }
  if (!hasColumn(db, 'banks', 'version')) {
    db.exec('ALTER TABLE banks ADD COLUMN version TEXT');
  }
  if (!hasColumn(db, 'words', 'enrichment_status')) {
    db.exec("ALTER TABLE words ADD COLUMN enrichment_status TEXT NOT NULL DEFAULT 'done'");
  }
  if (!hasColumn(db, 'words', 'enriched_at')) {
    db.exec('ALTER TABLE words ADD COLUMN enriched_at TEXT');
  }
  if (!hasColumn(db, 'users', 'role')) {
    db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'");
  }
  if (!hasColumn(db, 'users', 'disabled_at')) {
    db.exec('ALTER TABLE users ADD COLUMN disabled_at TEXT');
  }
  if (!hasColumn(db, 'users', 'last_login_at')) {
    db.exec('ALTER TABLE users ADD COLUMN last_login_at TEXT');
  }
  if (!hasColumn(db, 'study_sessions', 'test_stage')) {
    db.exec("ALTER TABLE study_sessions ADD COLUMN test_stage TEXT NOT NULL DEFAULT 'initial'");
  }
  if (!hasColumn(db, 'session_filter_steps', 'superseded_by')) {
    db.exec('ALTER TABLE session_filter_steps ADD COLUMN superseded_by INTEGER');
  }
  // The base schema creates these tables; ensure indexes exist for older DBs too.
  db.exec('CREATE INDEX IF NOT EXISTS idx_banks_owner ON banks(owner_user_id, kind)');
  db.exec("CREATE INDEX IF NOT EXISTS idx_words_enrichment ON words(enrichment_status) WHERE enrichment_status != 'done'");
  db.exec('CREATE INDEX IF NOT EXISTS idx_wordbook_catalog_bank ON wordbook_catalog(bank_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_dictionary_cache_expires_at ON dictionary_cache(expires_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_filter_steps_created_at ON session_filter_steps(created_at)');

  // Older databases only allow the three online audio sources. Rebuild the
  // table once so the new lxznjy (wordbook audio) source can be saved.
  const userSettings = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'user_settings'")
    .get() as { sql: string } | undefined;
  if (userSettings && !userSettings.sql.includes("'lxznjy'")) {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS user_settings_migrated');
      db.exec(`
        CREATE TABLE user_settings_migrated (
          user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          current_bank_id INTEGER REFERENCES banks(id),
          audio_source TEXT NOT NULL DEFAULT 'auto' CHECK(audio_source IN ('auto','iciba','baidu','youdao','lxznjy')),
          explain_source TEXT NOT NULL DEFAULT 'auto' CHECK(explain_source IN ('auto','iciba','baidu','youdao')),
          accent TEXT NOT NULL DEFAULT 'us' CHECK(accent IN ('us','uk')),
          theme TEXT NOT NULL DEFAULT 'light' CHECK(theme IN ('light','dark')),
          word_font_scale TEXT NOT NULL DEFAULT 'standard' CHECK(word_font_scale IN ('standard','large','xlarge','xxlarge')),
          accent_palette TEXT NOT NULL DEFAULT 'valley' CHECK(accent_palette IN ('valley','wuling','ember','abyss','foundation')),
          motion_level TEXT NOT NULL DEFAULT 'standard' CHECK(motion_level IN ('off','soft','standard','lively')),
          contour_enabled INTEGER NOT NULL DEFAULT 1 CHECK(contour_enabled IN (0,1)),
          updated_at TEXT NOT NULL
        )
      `);
      db.exec(`
        INSERT INTO user_settings_migrated (user_id, current_bank_id, audio_source, explain_source, accent, theme, updated_at)
        SELECT user_id, current_bank_id, audio_source, explain_source, accent, theme, updated_at FROM user_settings
      `);
      db.exec('DROP TABLE user_settings');
      db.exec('ALTER TABLE user_settings_migrated RENAME TO user_settings');
    })();
  }
  // Older databases may predate the appearance settings; add them additively.
  if (!hasColumn(db, 'user_settings', 'word_font_scale')) {
    db.exec("ALTER TABLE user_settings ADD COLUMN word_font_scale TEXT NOT NULL DEFAULT 'standard'");
  }
  if (!hasColumn(db, 'user_settings', 'accent_palette')) {
    db.exec("ALTER TABLE user_settings ADD COLUMN accent_palette TEXT NOT NULL DEFAULT 'valley'");
  }
  if (!hasColumn(db, 'user_settings', 'motion_level')) {
    db.exec("ALTER TABLE user_settings ADD COLUMN motion_level TEXT NOT NULL DEFAULT 'standard'");
  }
  if (!hasColumn(db, 'user_settings', 'contour_enabled')) {
    db.exec('ALTER TABLE user_settings ADD COLUMN contour_enabled INTEGER NOT NULL DEFAULT 1');
  }
}

export function initDb(dbPath: string = config.databasePath): DB {
  const db = openDb(dbPath);
  applySchema(db);
  return db;
}

let sharedDb: DB | null = null;

export function getDb(): DB {
  if (!sharedDb) sharedDb = initDb();
  return sharedDb;
}

export function closeDb(): void {
  if (sharedDb) {
    sharedDb.close();
    sharedDb = null;
  }
}
