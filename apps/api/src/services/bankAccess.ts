import type { DB } from '../db/client.ts';
import type { BankRow } from '../lib/rows.ts';
import { AppError } from '../lib/errors.ts';

/**
 * Official banks are shared and available once downloaded (a banks row exists).
 * Custom banks are private to their owner. Non-owners get a 404 so private
 * bank ids are not disclosed.
 */
export function getAccessibleBank(db: DB, userId: number, bankId: number): BankRow {
  const row = db.prepare('SELECT * FROM banks WHERE id = ?').get(bankId) as BankRow | undefined;
  if (!row) throw new AppError(404, 'BANK_NOT_FOUND', '词库不存在');
  if (row.kind === 'custom' && row.owner_user_id !== userId) {
    throw new AppError(404, 'BANK_NOT_FOUND', '词库不存在');
  }
  return row;
}

export function listAccessibleBanks(db: DB, userId: number): BankRow[] {
  return db
    .prepare(
      `SELECT * FROM banks
       WHERE kind = 'official' OR (kind = 'custom' AND owner_user_id = ?)
       ORDER BY CASE kind WHEN 'official' THEN 0 ELSE 1 END, sort_order, id`,
    )
    .all(userId) as BankRow[];
}

export function bankWordCount(db: DB, bankId: number): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM words WHERE bank_id = ?').get(bankId) as { n: number };
  return row.n;
}

/** Map a BankRow to the public BankApi shape (wordCount must be supplied). */
export function mapBank(row: BankRow, wordCount: number) {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    wordCount,
    kind: row.kind,
    ownerUserId: row.owner_user_id,
    version: row.version,
  };
}
