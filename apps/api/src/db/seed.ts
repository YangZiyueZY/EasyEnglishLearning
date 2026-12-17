import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.ts';
import { initDb } from './client.ts';
import { importWordbooks, type ImportResult } from '../importer/wordbooks.ts';

export interface BankCount {
  id: number;
  slug: string;
  title: string;
  wordCount: number;
}

export interface SeedSummary {
  dbPath: string;
  result: ImportResult;
  totalWords: number;
  banks: BankCount[];
}

/**
 * Initialise the database schema, import all source wordbooks and print
 * per-bank counts. Safe to run repeatedly (idempotent import).
 */
export function seedDatabase(dbPath: string = config.databasePath): SeedSummary {
  const db = initDb(dbPath);
  try {
    const result = importWordbooks(db);

    const banks = db
      .prepare(
        `SELECT b.id AS id, b.slug AS slug, b.title AS title, COUNT(w.id) AS wordCount
         FROM banks b
         LEFT JOIN words w ON w.bank_id = b.id
         WHERE b.kind = 'official'
         GROUP BY b.id
         ORDER BY b.sort_order ASC, b.id ASC`,
      )
      .all() as BankCount[];

    const totalWords = banks.reduce((sum, b) => sum + b.wordCount, 0);
    const totalInserted = result.words;
    const totalSkipped = result.perBank.reduce((sum, b) => sum + b.skipped, 0);

    const perBankBySlug = new Map(result.perBank.map((b) => [b.slug, b]));
    console.log(`[seed] database: ${dbPath}`);
    for (const bank of banks) {
      const stats = perBankBySlug.get(bank.slug);
      console.log(
        `[seed] ${bank.title} (${bank.slug}): 本次新增 ${stats?.inserted ?? 0}，跳过 ${stats?.skipped ?? 0}，库内共 ${bank.wordCount} 词`,
      );
    }
    console.log(
      `[seed] done: ${result.banks} 个词库，本次新增 ${totalInserted} 词，跳过 ${totalSkipped}，库内共 ${totalWords} 词`,
    );

    return { dbPath, result, totalWords, banks };
  } finally {
    db.close();
  }
}

function isMainModule(): boolean {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    seedDatabase();
  } catch (err) {
    console.error('[seed] failed:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  }
}
