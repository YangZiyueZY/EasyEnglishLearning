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
  return db;
}

export function applySchema(db: DB): void {
  db.exec(fs.readFileSync(SCHEMA_PATH, 'utf8'));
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
