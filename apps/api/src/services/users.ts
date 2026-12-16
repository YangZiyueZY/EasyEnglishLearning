import type { DB } from '../db/client.ts';
import type { Accent, SourceChoice } from '../providers/dictionary.ts';
import type { BankRow, SettingsRow, Theme, UserRow } from '../lib/rows.ts';
import type { BankApi, BootstrapResponse, SettingsApi, UserApi } from '../lib/api-types.ts';

export const SOURCE_CHOICES: readonly SourceChoice[] = ['auto', 'iciba', 'baidu', 'youdao'];
export const ACCENT_CHOICES: readonly Accent[] = ['us', 'uk'];
export const THEME_CHOICES: readonly Theme[] = ['light', 'dark'];

export function mapUser(row: Pick<UserRow, 'id' | 'username' | 'timezone'>): UserApi {
  return { id: row.id, username: row.username, timezone: row.timezone };
}

export function mapSettings(row: SettingsRow): SettingsApi {
  return {
    currentBankId: row.current_bank_id ?? null,
    audioSource: row.audio_source,
    explainSource: row.explain_source,
    accent: row.accent,
    theme: row.theme,
  };
}

export function listBanks(db: DB): BankApi[] {
  const rows = db.prepare(
    `SELECT b.id AS id, b.slug AS slug, b.title AS title, b.description AS description,
            (SELECT COUNT(*) FROM words w WHERE w.bank_id = b.id) AS word_count
     FROM banks b ORDER BY b.sort_order ASC, b.id ASC`,
  ).all() as Array<Pick<BankRow, 'id' | 'slug' | 'title' | 'description'> & { word_count: number }>;
  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    wordCount: Number(row.word_count),
  }));
}

export function getBank(db: DB, bankId: number): BankApi | null {
  const row = db.prepare(
    `SELECT b.id AS id, b.slug AS slug, b.title AS title, b.description AS description,
            (SELECT COUNT(*) FROM words w WHERE w.bank_id = b.id) AS word_count
     FROM banks b WHERE b.id = ?`,
  ).get(bankId) as (Pick<BankRow, 'id' | 'slug' | 'title' | 'description'> & { word_count: number }) | undefined;
  if (!row) return null;
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    wordCount: Number(row.word_count),
  };
}

export function ensureSettings(db: DB, userId: number, nowIso: string): SettingsRow {
  db.prepare(
    `INSERT OR IGNORE INTO user_settings (user_id, current_bank_id, updated_at)
     VALUES (?, (SELECT id FROM banks ORDER BY sort_order ASC, id ASC LIMIT 1), ?)`,
  ).run(userId, nowIso);
  const row = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(userId) as SettingsRow | undefined;
  if (!row) throw new Error(`user_settings missing for user ${userId}`);
  return row;
}

export function getBootstrap(db: DB, userId: number, nowIso: string): BootstrapResponse {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
  if (!user) throw new Error(`user ${userId} not found`);
  const settings = ensureSettings(db, userId, nowIso);
  return { user: mapUser(user), settings: mapSettings(settings), banks: listBanks(db) };
}

export interface SettingsPatch {
  currentBankId?: number | null;
  audioSource?: SourceChoice;
  explainSource?: SourceChoice;
  accent?: Accent;
  theme?: Theme;
}

export function updateSettings(db: DB, userId: number, patch: SettingsPatch, nowIso: string): SettingsApi {
  const current = ensureSettings(db, userId, nowIso);
  const next = {
    current_bank_id: patch.currentBankId !== undefined ? patch.currentBankId : current.current_bank_id,
    audio_source: patch.audioSource ?? current.audio_source,
    explain_source: patch.explainSource ?? current.explain_source,
    accent: patch.accent ?? current.accent,
    theme: patch.theme ?? current.theme,
  };
  db.prepare(
    `UPDATE user_settings SET current_bank_id = ?, audio_source = ?, explain_source = ?, accent = ?, theme = ?, updated_at = ? WHERE user_id = ?`,
  ).run(next.current_bank_id, next.audio_source, next.explain_source, next.accent, next.theme, nowIso, userId);
  const row = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(userId) as SettingsRow;
  return mapSettings(row);
}
