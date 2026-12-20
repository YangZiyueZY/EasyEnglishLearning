import type { Db } from '../db.ts';
import type { BankApi, BankRow } from '../types.ts';
import { AppError } from '../errors.ts';

/** Official banks are shared; custom banks are private to their owner. */
export async function getAccessibleBank(db: Db, userId: number, bankId: number): Promise<BankRow> {
  const row = await db.first<BankRow>('SELECT * FROM banks WHERE id = ?', [bankId]);
  if (!row) throw new AppError(404, 'BANK_NOT_FOUND', '词库不存在');
  if (row.kind === 'custom' && row.owner_user_id !== userId) {
    throw new AppError(404, 'BANK_NOT_FOUND', '词库不存在');
  }
  return row;
}

export async function listAccessibleBanks(db: Db, userId: number): Promise<BankRow[]> {
  return await db.all<BankRow>(
    `SELECT * FROM banks
     WHERE kind = 'official' OR (kind = 'custom' AND owner_user_id = ?)
     ORDER BY CASE kind WHEN 'official' THEN 0 ELSE 1 END, sort_order, id`,
    [userId],
  );
}

export async function bankWordCount(db: Db, bankId: number): Promise<number> {
  const row = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM words WHERE bank_id = ?', [bankId]);
  return Number(row?.n ?? 0);
}

export function mapBank(row: BankRow, wordCount: number): BankApi {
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

/** Accessible banks with word counts in one query. */
export async function listAccessibleBankApis(db: Db, userId: number): Promise<BankApi[]> {
  const rows = await db.all<BankRow & { word_count: number }>(
    `SELECT b.*, (SELECT COUNT(*) FROM words w WHERE w.bank_id = b.id) AS word_count
     FROM banks b
     WHERE b.kind = 'official' OR (b.kind = 'custom' AND b.owner_user_id = ?)
     ORDER BY CASE b.kind WHEN 'official' THEN 0 ELSE 1 END, b.sort_order, b.id`,
    [userId],
  );
  return rows.map((row) => mapBank(row, Number(row.word_count)));
}

export async function isBankAccessible(db: Db, userId: number, bankId: number): Promise<boolean> {
  const bank = await db.first<{ id: number; kind: string; owner_user_id: number | null }>(
    'SELECT id, kind, owner_user_id FROM banks WHERE id = ?',
    [bankId],
  );
  return Boolean(bank) && (bank!.kind !== 'custom' || bank!.owner_user_id === userId);
}

export async function firstAccessibleBankId(db: Db, userId: number): Promise<number | null> {
  const row = await db.first<{ id: number }>(
    `SELECT id FROM banks
     WHERE kind = 'official' OR (kind = 'custom' AND owner_user_id = ?)
     ORDER BY CASE kind WHEN 'official' THEN 0 ELSE 1 END, sort_order, id LIMIT 1`,
    [userId],
  );
  return row ? Number(row.id) : null;
}
