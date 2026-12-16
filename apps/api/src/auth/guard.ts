import type { FastifyRequest } from 'fastify';
import type { AppContext } from '../lib/context.ts';
import type { UserRow } from '../lib/rows.ts';
import { AppError } from '../lib/errors.ts';
import { findUserBySessionToken, SESSION_COOKIE } from './session.ts';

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
  return user;
}
