import type { FastifyRequest } from 'fastify';
import type { AppContext } from '../lib/context.ts';
import type { UserRow } from '../lib/rows.ts';
import { AppError, appError } from '../lib/errors.ts';
import { findUserBySessionToken, hashSessionToken, SESSION_COOKIE } from './session.ts';

export function getSessionToken(req: FastifyRequest): string | undefined {
  const cookies = (req as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies;
  const token = cookies?.[SESSION_COOKIE];
  return typeof token === 'string' && token.length > 0 ? token : undefined;
}

export function requireUser(req: FastifyRequest, ctx: AppContext): UserRow {
  const token = getSessionToken(req);
  if (!token) throw new AppError(401, 'UNAUTHENTICATED', '请先登录');
  const user = findUserBySessionToken(ctx.db, token, ctx.now().toISOString());
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', '请先登录');
  if (user.disabled_at) {
    ctx.db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(hashSessionToken(token));
    throw appError(403, 'ACCOUNT_DISABLED');
  }
  return user;
}

/** Admin-only guard for /api/admin/* (except the dedicated login endpoint). */
export function requireAdmin(req: FastifyRequest, ctx: AppContext): UserRow {
  const user = requireUser(req, ctx);
  if (user.role !== 'admin') throw appError(403, 'ADMIN_REQUIRED');
  return user;
}
