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
  // Local/LAN workload: keep the compact wordbook tables hot and avoid
  // spilling temporary sort/search results to disk.
  db.pragma('cache_size = -65536');
  db.pragma('mmap_size = 268435456');
  db.pragma('temp_store = MEMORY');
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
  // The base schema creates these tables; ensure indexes exist for older DBs too.
  db.exec('CREATE INDEX IF NOT EXISTS idx_banks_owner ON banks(owner_user_id, kind)');
  db.exec("CREATE INDEX IF NOT EXISTS idx_words_enrichment ON words(enrichment_status) WHERE enrichment_status != 'done'");
  db.exec('CREATE INDEX IF NOT EXISTS idx_wordbook_catalog_bank ON wordbook_catalog(bank_id)');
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
