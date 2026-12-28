import type { DB } from '../db/client.ts';
import type { Accent, AudioSourceChoice, SourceChoice } from '../providers/dictionary.ts';
import type {
  AccentPalette, BankRow, MotionLevel, SettingsRow, Theme, UserFontRow, UserRow, WordFontScale,
} from '../lib/rows.ts';
import type { BankApi, BootstrapResponse, SettingsApi, UserApi } from '../lib/api-types.ts';
import { bankWordCount, getAccessibleBank, listAccessibleBanks, mapBank } from './bankAccess.ts';
import { getFontRow, mapFontInfo } from './fonts.ts';

export const SOURCE_CHOICES: readonly SourceChoice[] = ['auto', 'iciba', 'baidu', 'youdao'];
export const AUDIO_SOURCE_CHOICES: readonly AudioSourceChoice[] = ['auto', 'iciba', 'baidu', 'youdao', 'lxznjy'];
export const ACCENT_CHOICES: readonly Accent[] = ['us', 'uk'];
export const THEME_CHOICES: readonly Theme[] = ['light', 'dark'];
export const WORD_FONT_SCALE_CHOICES: readonly WordFontScale[] = ['standard', 'large', 'xlarge', 'xxlarge'];
export const ACCENT_PALETTE_CHOICES: readonly AccentPalette[] = ['valley', 'wuling', 'ember', 'abyss', 'foundation'];
export const MOTION_LEVEL_CHOICES: readonly MotionLevel[] = ['off', 'soft', 'standard', 'lively'];

export function mapUser(row: Pick<UserRow, 'id' | 'username' | 'timezone' | 'role'>): UserApi {
  return { id: row.id, username: row.username, timezone: row.timezone, role: row.role };
}

function normalizeFontScale(value: unknown): WordFontScale {
  return (WORD_FONT_SCALE_CHOICES as readonly unknown[]).includes(value) ? (value as WordFontScale) : 'standard';
}

function normalizeAccentPalette(value: unknown): AccentPalette {
  return (ACCENT_PALETTE_CHOICES as readonly unknown[]).includes(value) ? (value as AccentPalette) : 'valley';
}

function normalizeMotionLevel(value: unknown): MotionLevel {
  return (MOTION_LEVEL_CHOICES as readonly unknown[]).includes(value) ? (value as MotionLevel) : 'standard';
}

function normalizeContourEnabled(value: unknown): boolean {
  return value !== 0 && value !== false && value !== '0';
}

export function mapSettings(row: SettingsRow, font?: UserFontRow | null): SettingsApi {
  return {
    currentBankId: row.current_bank_id ?? null,
    audioSource: row.audio_source,
    explainSource: row.explain_source,
    accent: row.accent,
    theme: row.theme,
    wordFontScale: normalizeFontScale(row.word_font_scale),
    customFont: font ? mapFontInfo(font) : null,
    accentPalette: normalizeAccentPalette(row.accent_palette),
    motionLevel: normalizeMotionLevel(row.motion_level),
    contourEnabled: normalizeContourEnabled(row.contour_enabled),
  };
}

/**
 * List banks as BankApi. With a userId, only banks accessible to that user are
 * returned (downloaded official banks + the user's own custom banks).
 * Without a userId all banks are returned (legacy helper; routes must not use it).
 */
export function listBanks(db: DB, userId?: number): BankApi[] {
  const rows = userId === undefined
    ? (db.prepare('SELECT * FROM banks ORDER BY sort_order ASC, id ASC').all() as BankRow[])
    : listAccessibleBanks(db, userId);
  return rows.map((row) => mapBank(row, bankWordCount(db, row.id)));
}

export function listAccessibleBankApis(db: DB, userId: number): BankApi[] {
  return listAccessibleBanks(db, userId).map((row) => mapBank(row, bankWordCount(db, row.id)));
}

/** Access-controlled single-bank lookup; throws 404 BANK_NOT_FOUND when missing or private. */
export function getAccessibleBankApi(db: DB, userId: number, bankId: number): BankApi {
  const row = getAccessibleBank(db, userId, bankId);
  return mapBank(row, bankWordCount(db, bankId));
}

export function getBank(db: DB, bankId: number): BankApi | null {
  const row = db.prepare('SELECT * FROM banks WHERE id = ?').get(bankId) as BankRow | undefined;
  return row ? mapBank(row, bankWordCount(db, bankId)) : null;
}

function firstAccessibleBankId(db: DB, userId: number): number | null {
  const first = listAccessibleBanks(db, userId)[0];
  return first ? first.id : null;
}

function isBankAccessible(db: DB, userId: number, bankId: number): boolean {
  const bank = db.prepare('SELECT id, kind, owner_user_id FROM banks WHERE id = ?').get(bankId) as
    | { id: number; kind: string; owner_user_id: number | null }
    | undefined;
  if (!bank) return false;
  return bank.kind !== 'custom' || bank.owner_user_id === userId;
}

export function ensureSettings(db: DB, userId: number, nowIso: string): SettingsRow {
  let row = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(userId) as SettingsRow | undefined;
  if (!row) {
    const first = firstAccessibleBankId(db, userId);
    db.prepare(
      'INSERT OR IGNORE INTO user_settings (user_id, current_bank_id, updated_at) VALUES (?, ?, ?)',
    ).run(userId, first, nowIso);
    row = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(userId) as SettingsRow | undefined;
    if (!row) throw new Error(`user_settings missing for user ${userId}`);
    return row;
  }
  // Defensive: a current bank that was deleted or belongs to another user's custom
  // bank must not leak into bootstrap / defaults.
  if (row.current_bank_id !== null && !isBankAccessible(db, userId, row.current_bank_id)) {
    const fallback = firstAccessibleBankId(db, userId);
    db.prepare('UPDATE user_settings SET current_bank_id = ?, updated_at = ? WHERE user_id = ?').run(fallback, nowIso, userId);
    row = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(userId) as SettingsRow;
  }
  return row;
}

export function getBootstrap(db: DB, userId: number, nowIso: string): BootstrapResponse {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
  if (!user) throw new Error(`user ${userId} not found`);
  const settings = ensureSettings(db, userId, nowIso);
  return {
    user: mapUser(user),
    settings: mapSettings(settings, getFontRow(db, userId)),
    banks: listAccessibleBankApis(db, userId),
  };
}

/** Settings API payload for a user, including the account custom-font metadata. */
export function getSettings(db: DB, userId: number, nowIso: string): SettingsApi {
  const settings = ensureSettings(db, userId, nowIso);
  return mapSettings(settings, getFontRow(db, userId));
}

export interface SettingsPatch {
  currentBankId?: number | null;
  audioSource?: AudioSourceChoice;
  explainSource?: SourceChoice;
  accent?: Accent;
  theme?: Theme;
  wordFontScale?: WordFontScale;
  accentPalette?: AccentPalette;
  motionLevel?: MotionLevel;
  contourEnabled?: boolean;
}

export function updateSettings(db: DB, userId: number, patch: SettingsPatch, nowIso: string): SettingsApi {
  const current = ensureSettings(db, userId, nowIso);
  const next = {
    current_bank_id: patch.currentBankId !== undefined ? patch.currentBankId : current.current_bank_id,
    audio_source: patch.audioSource ?? current.audio_source,
    explain_source: patch.explainSource ?? current.explain_source,
    accent: patch.accent ?? current.accent,
    theme: patch.theme ?? current.theme,
    word_font_scale: patch.wordFontScale ?? normalizeFontScale(current.word_font_scale),
    accent_palette: patch.accentPalette ?? normalizeAccentPalette(current.accent_palette),
    motion_level: patch.motionLevel ?? normalizeMotionLevel(current.motion_level),
    contour_enabled: patch.contourEnabled !== undefined
      ? (patch.contourEnabled ? 1 : 0)
      : (normalizeContourEnabled(current.contour_enabled) ? 1 : 0),
  };
  db.prepare(
    `UPDATE user_settings SET current_bank_id = ?, audio_source = ?, explain_source = ?, accent = ?, theme = ?,
            word_font_scale = ?, accent_palette = ?, motion_level = ?, contour_enabled = ?, updated_at = ?
     WHERE user_id = ?`,
  ).run(
    next.current_bank_id, next.audio_source, next.explain_source, next.accent, next.theme,
    next.word_font_scale, next.accent_palette, next.motion_level, next.contour_enabled, nowIso, userId,
  );
  const row = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(userId) as SettingsRow;
  return mapSettings(row, getFontRow(db, userId));
}
