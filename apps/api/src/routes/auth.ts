import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../lib/context.ts';
import { appError } from '../lib/errors.ts';
import { parseWith } from '../lib/validate.ts';
import type { UserRow } from '../lib/rows.ts';
import { getSessionToken, requireUser } from '../auth/guard.ts';
import { clearSessionCookie, createAuthSession, revokeSessionToken, setSessionCookie } from '../auth/session.ts';
import { hashPassword, verifyPassword } from '../auth/password.ts';
import { ensureSettings, getBootstrap } from '../services/users.ts';
import { ensureSiteSettings } from '../services/site.ts';

const USERNAME_PATTERN = /^[A-Za-z0-9_\u4e00-\u9fff]+$/;

const registerSchema = z.object({
  username: z.string().trim()
    .min(3, '用户名长度需为 3–32 个字符')
    .max(32, '用户名长度需为 3–32 个字符')
    .regex(USERNAME_PATTERN, '用户名只能包含字母、数字、下划线或中文'),
  password: z.string().min(8, '密码至少 8 位').max(200, '密码过长'),
  inviteCode: z.string().optional(),
}).strict();

const loginSchema = z.object({
  username: z.string().trim().min(1, '请输入用户名').max(64, '用户名过长'),
  password: z.string().min(1, '请输入密码').max(200, '密码过长'),
}).strict();

function safeEqualString(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post('/api/auth/register', async (req, reply) => {
    const body = parseWith(registerSchema, req.body);
    const now = ctx.now();
    const nowIso = now.toISOString();
    const site = ensureSiteSettings(ctx.db, nowIso);
    if (site.maintenanceMode) throw appError(503, 'MAINTENANCE_MODE');
    const userCount = Number((ctx.db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c);
    if (!site.registrationEnabled && userCount > 0) {
      throw appError(403, 'REGISTRATION_CLOSED');
    }
    if (site.inviteCode !== '') {
      if (typeof body.inviteCode !== 'string' || !safeEqualString(body.inviteCode, site.inviteCode)) {
        throw appError(403, 'INVITE_CODE_INVALID');
      }
    }
    const existing = ctx.db.prepare('SELECT id FROM users WHERE username = ?').get(body.username) as { id: number } | undefined;
    if (existing) throw appError(400, 'VALIDATION_ERROR', '用户名已被占用', { field: 'username' });

    const passwordHash = await hashPassword(body.password);
    let userId = 0;
    let token = '';
    try {
      const tx = ctx.db.transaction(() => {
        const info = ctx.db.prepare(
          "INSERT INTO users (username, password_hash, timezone, last_login_at, created_at) VALUES (?, ?, ?, ?, ?)",
        ).run(body.username, passwordHash, site.defaultTimezone, nowIso, nowIso);
        userId = Number(info.lastInsertRowid);
        ensureSettings(ctx.db, userId, nowIso);
        if (site.defaultTheme !== 'light') {
          ctx.db.prepare('UPDATE user_settings SET theme = ?, updated_at = ? WHERE user_id = ?').run(site.defaultTheme, nowIso, userId);
        }
        token = createAuthSession(ctx.db, userId, now).token;
      });
      tx.immediate();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('UNIQUE')) throw appError(400, 'VALIDATION_ERROR', '用户名已被占用', { field: 'username' });
      throw error;
    }
    setSessionCookie(reply, token);
    return getBootstrap(ctx.db, userId, nowIso);
  });

  app.post('/api/auth/login', async (req, reply) => {
    const body = parseWith(loginSchema, req.body);
    const now = ctx.now();
    const nowIso = now.toISOString();
    const user = ctx.db.prepare('SELECT * FROM users WHERE username = ?').get(body.username) as UserRow | undefined;
    if (!user) throw appError(401, 'INVALID_CREDENTIALS');
    const ok = await verifyPassword(body.password, user.password_hash);
    if (!ok) throw appError(401, 'INVALID_CREDENTIALS');
    if (user.disabled_at) throw appError(403, 'ACCOUNT_DISABLED');
    const site = ensureSiteSettings(ctx.db, nowIso);
    if (site.maintenanceMode && user.role !== 'admin') throw appError(503, 'MAINTENANCE_MODE');
    ctx.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso, user.id);
    const { token } = createAuthSession(ctx.db, user.id, now);
    setSessionCookie(reply, token);
    return getBootstrap(ctx.db, user.id, nowIso);
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = getSessionToken(req);
    if (token) revokeSessionToken(ctx.db, token);
    clearSessionCookie(reply);
    return reply.code(204).send();
  });

  app.get('/api/auth/me', async (req) => {
    const user = requireUser(req, ctx);
    return getBootstrap(ctx.db, user.id, ctx.now().toISOString());
  });
}
