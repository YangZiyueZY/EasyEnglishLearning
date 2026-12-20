import { randomBytes } from 'node:crypto';
import type { Db, SqlStatement } from '../db.ts';
import type { Accent, BootstrapResponse, SettingsApi, SourceChoice, Theme, UserApi } from '../api-types.ts';
import type { SettingsRow, UserRow } from '../types.ts';
import { hashSessionToken, SESSION_TTL_MS } from '../auth/session.ts';
import { firstAccessibleBankId, isBankAccessible, listAccessibleBankApis } from './bankAccess.ts';

export const SOURCE_CHOICES: readonly SourceChoice[] = ['auto', 'iciba', 'baidu', 'youdao'];
export const ACCENT_CHOICES: readonly Accent[] = ['us', 'uk'];
export const THEME_CHOICES: readonly Theme[] = ['light', 'dark'];

export function mapUser(row: Pick<UserRow, 'id' | 'username' | 'timezone' | 'role'>): UserApi {
  return { id: row.id, username: row.username, timezone: row.timezone, role: row.role };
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

export async function findUserById(db: Db, id: number): Promise<UserRow | null> {
  return await db.first<UserRow>('SELECT * FROM users WHERE id = ?', [id]);
}

export async function findUserByUsername(db: Db, username: string): Promise<UserRow | null> {
  return await db.first<UserRow>('SELECT * FROM users WHERE username = ?', [username]);
}

/**
 * Read (and if necessary create/heal) the settings row for a user.
 * The current bank must be accessible to the user; a stale pointer (deleted bank
 * or another user's custom bank) falls back to the first accessible bank.
 */
export async function ensureSettings(db: Db, userId: number, nowIso: string): Promise<SettingsRow> {
  let row = await db.first<SettingsRow>('SELECT * FROM user_settings WHERE user_id = ?', [userId]);
  if (!row) {
    const first = await firstAccessibleBankId(db, userId);
    await db.run(
      'INSERT OR IGNORE INTO user_settings (user_id, current_bank_id, updated_at) VALUES (?, ?, ?)',
      [userId, first, nowIso],
    );
    row = await db.first<SettingsRow>('SELECT * FROM user_settings WHERE user_id = ?', [userId]);
    if (!row) throw new Error(`user_settings missing for user ${userId}`);
    return row;
  }
  if (row.current_bank_id !== null && !(await isBankAccessible(db, userId, row.current_bank_id))) {
    const fallback = await firstAccessibleBankId(db, userId);
    // Conditional update: only heal the exact stale pointer we observed.
    await db.run(
      'UPDATE user_settings SET current_bank_id = ?, updated_at = ? WHERE user_id = ? AND current_bank_id = ?',
      [fallback, nowIso, userId, row.current_bank_id],
    );
    const healed = await db.first<SettingsRow>('SELECT * FROM user_settings WHERE user_id = ?', [userId]);
    if (healed) row = healed;
  }
  return row;
}

export async function getBootstrap(db: Db, userId: number, nowIso: string): Promise<BootstrapResponse> {
  const user = await findUserById(db, userId);
  if (!user) throw new Error(`user ${userId} not found`);
  const settings = await ensureSettings(db, userId, nowIso);
  const banks = await listAccessibleBankApis(db, userId);
  return { user: mapUser(user), settings: mapSettings(settings), banks };
}

export interface SettingsPatch {
  currentBankId?: number | null;
  audioSource?: SourceChoice;
  explainSource?: SourceChoice;
  accent?: Accent;
  theme?: Theme;
}

/** Whitelisted patch field -> column mapping; unknown keys can never reach the SET clause. */
const USER_SETTINGS_COLUMNS: Record<keyof SettingsPatch, string> = {
  currentBankId: 'current_bank_id',
  audioSource: 'audio_source',
  explainSource: 'explain_source',
  accent: 'accent',
  theme: 'theme',
};

export async function updateSettings(db: Db, userId: number, patch: SettingsPatch, nowIso: string): Promise<SettingsApi> {
  await ensureSettings(db, userId, nowIso);
  // Dynamic SET: only the columns named by this patch are written, so two
  // concurrent PATCH requests for different fields cannot lose each other's
  // updates. The full row is then re-read for the response.
  const assignments: string[] = [];
  const params: unknown[] = [];
  for (const field of Object.keys(USER_SETTINGS_COLUMNS) as Array<keyof SettingsPatch>) {
    if (patch[field] === undefined) continue;
    assignments.push(`${USER_SETTINGS_COLUMNS[field]} = ?`);
    params.push(patch[field]);
  }
  assignments.push('updated_at = ?');
  params.push(nowIso);
  await db.run(`UPDATE user_settings SET ${assignments.join(', ')} WHERE user_id = ?`, [...params, userId]);
  const row = await db.first<SettingsRow>('SELECT * FROM user_settings WHERE user_id = ?', [userId]);
  if (!row) throw new Error(`user_settings missing for user ${userId}`);
  return mapSettings(row);
}

/**
 * Session credentials shaped for inclusion in a D1 batch. Token generation and
 * hashing reuse the shared auth/session primitives; only the INSERT is inlined
 * so it can be committed atomically with the surrounding login/registration writes.
 */
export interface SessionCredentials {
  token: string;
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
}

export function newSessionCredentials(now: Date): SessionCredentials {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    tokenHash: hashSessionToken(token),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
  };
}

export function sessionInsertStatement(session: SessionCredentials, userId: number): SqlStatement {
  return {
    sql: 'INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    params: [session.tokenHash, userId, session.createdAt, session.expiresAt],
  };
}
