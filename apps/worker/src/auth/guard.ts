import type { Context } from 'hono';
import type { AppEnv } from '../hono.ts';
import type { UserRow } from '../types.ts';
import { AppError, appError } from '../errors.ts';
import { getSessionToken, findUserBySessionToken, revokeSessionToken } from './session.ts';

export { getSessionToken } from './session.ts';

async function findUser(c: Context<AppEnv>, token: string): Promise<UserRow | null> {
  const ctx = c.get('ctx');
  const db = ctx.primaryDb();
  return await findUserBySessionToken(db, token, ctx.nowIso);
}

export async function optionalUser(c: Context<AppEnv>): Promise<UserRow | null> {
  const cached = c.get('user') as UserRow | undefined;
  if (cached) return cached;
  const token = getSessionToken(c);
  if (!token) return null;
  return await findUser(c, token);
}

export async function requireUser(c: Context<AppEnv>): Promise<UserRow> {
  const token = getSessionToken(c);
  if (!token) throw new AppError(401, 'UNAUTHENTICATED', '请先登录');
  const user = await findUser(c, token);
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', '请先登录');
  if (user.disabled_at) {
    await revokeSessionToken(c.get('ctx').primaryDb(), token);
    throw appError(403, 'ACCOUNT_DISABLED');
  }
  c.set('user', user);
  return user;
}

export async function requireAdmin(c: Context<AppEnv>): Promise<UserRow> {
  const user = await requireUser(c);
  if (user.role !== 'admin') throw appError(403, 'ADMIN_REQUIRED');
  return user;
}
