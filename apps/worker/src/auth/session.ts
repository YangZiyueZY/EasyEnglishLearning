import { createHash, randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Db } from '../db.ts';
import type { UserRow } from '../types.ts';
import type { AppEnv } from '../hono.ts';
import { secureCookies } from '../env.ts';

export const SESSION_COOKIE = 'ee_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function createAuthSession(db: Db, userId: number, now: Date): Promise<{ token: string; expiresAt: string }> {
  const token = randomBytes(32).toString('base64url');
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  await db.run(
    'INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    [hashSessionToken(token), userId, createdAt, expiresAt],
  );
  return { token, expiresAt };
}

export async function findUserBySessionToken(db: Db, token: string, nowIso: string): Promise<UserRow | null> {
  return await db.first<UserRow>(
    `SELECT u.*
     FROM auth_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
    [hashSessionToken(token), nowIso],
  );
}

export async function revokeSessionToken(db: Db, token: string): Promise<void> {
  await db.run('DELETE FROM auth_sessions WHERE token_hash = ?', [hashSessionToken(token)]);
}

export function getSessionToken(c: Context<AppEnv>): string | undefined {
  const token = getCookie(c, SESSION_COOKIE);
  return typeof token === 'string' && token.length > 0 ? token : undefined;
}

export function setSessionCookie(c: Context<AppEnv>, token: string): void {
  setCookie(c, SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: secureCookies(c.env),
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

export function clearSessionCookie(c: Context<AppEnv>): void {
  deleteCookie(c, SESSION_COOKIE, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: secureCookies(c.env),
  });
}
