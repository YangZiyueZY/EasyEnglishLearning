import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply } from 'fastify';
import type { DB } from '../db/client.ts';
import type { UserRow } from '../lib/rows.ts';

export const SESSION_COOKIE = 'ee_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createAuthSession(db: DB, userId: number, now: Date): { token: string; expiresAt: string } {
  const token = randomBytes(32).toString('base64url');
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  db.prepare('INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    hashSessionToken(token),
    userId,
    createdAt,
    expiresAt,
  );
  return { token, expiresAt };
}

export function findUserBySessionToken(db: DB, token: string, nowIso: string): UserRow | null {
  const row = db.prepare(
    `SELECT u.id AS id, u.username AS username, u.password_hash AS password_hash, u.timezone AS timezone, u.created_at AS created_at
     FROM auth_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  ).get(hashSessionToken(token), nowIso) as UserRow | undefined;
  return row ?? null;
}

export function revokeSessionToken(db: DB, token: string): void {
  db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(hashSessionToken(token));
}

export function setSessionCookie(reply: FastifyReply, token: string): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'lax' });
}
