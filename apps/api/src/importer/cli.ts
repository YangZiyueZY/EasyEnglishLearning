import path from 'node:path';
import { seedDatabase } from '../db/seed.ts';

/**
 * CLI entry: `pnpm import:wordbooks [dbPath]`
 * Without an explicit path the configured DATABASE_PATH is used.
 */
try {
  const arg = process.argv[2];
  const dbPath = arg ? path.resolve(arg) : undefined;
  const summary = seedDatabase(dbPath);
  if (summary.totalWords === 0) {
    console.error('[import] no words were imported');
    process.exitCode = 1;
  }
} catch (err) {
  console.error('[import] failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
