import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { App } from '../hono.ts';
import { appError } from '../errors.ts';
import { parseWith } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import { clearSessionCookie, getSessionToken, revokeSessionToken, setSessionCookie } from '../auth/session.ts';
import { hashPassword, verifyPassword } from '../auth/password.ts';
import { rowChanges } from '../db.ts';
import {
  findUserByUsername,
  getBootstrap,
  newSessionCredentials,
  sessionInsertStatement,
} from '../services/users.ts';
import {
  enforceEdgeRateLimit,
  loginAttemptKey,
  loginAttemptPolicy,
  reserveLoginAttempt,
} from '../services/authAttempts.ts';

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

/** Constant-time invitation-code comparison (same as the Fastify implementation). */
function safeEqualString(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.message} ${error.cause instanceof Error ? error.cause.message : ''}` : String(error);
  return /UNIQUE/i.test(message);
}

export function registerAuthRoutes(app: App): void {
  app.post('/api/auth/register', async (c) => {
    const body = parseWith(registerSchema, await c.req.json());
    const ctx = c.get('ctx');
    const now = ctx.now();
    const nowIso = now.toISOString();

    await enforceEdgeRateLimit(ctx, 'auth.register');

    // Security decisions read the primary: closing registration or enabling
    // maintenance must take effect immediately, not after replica lag.
    const site = await ctx.siteSettings();
    if (site.maintenanceMode) throw appError(503, 'MAINTENANCE_MODE');
    const countRow = await ctx.primaryFirst<{ c: number }>('SELECT COUNT(*) AS c FROM users');
    if (!site.registrationEnabled && Number(countRow?.c ?? 0) > 0) {
      throw appError(403, 'REGISTRATION_CLOSED');
    }
    if (site.inviteCode !== '') {
      if (typeof body.inviteCode !== 'string' || !safeEqualString(body.inviteCode, site.inviteCode)) {
        throw appError(403, 'INVITE_CODE_INVALID');
      }
    }
    const existing = await ctx.primaryFirst<{ id: number }>('SELECT id FROM users WHERE username = ?', [body.username]);
    if (existing) throw appError(400, 'VALIDATION_ERROR', '用户名已被占用', { field: 'username' });

    const passwordHash = await hashPassword(body.password);
    const writeDb = ctx.writeDb();
    // Resolve the default bank before the account exists; a brand new user owns
    // no custom banks, so only the first accessible official bank can apply.
    const firstBank = await writeDb.first<{ id: number }>(
      "SELECT id FROM banks WHERE kind = 'official' ORDER BY sort_order ASC, id ASC LIMIT 1",
    );
    const firstBankId = firstBank ? Number(firstBank.id) : null;
    const session = newSessionCredentials(now);
    let results: Awaited<ReturnType<typeof writeDb.batch>>;
    try {
      // One D1 batch: user + settings + session commit together. The conditional
      // INSERT still lets the first account register while public registration is
      // closed, and serializes concurrent first registrations at the primary.
      results = await writeDb.batch([
        {
          sql: `INSERT INTO users (username, password_hash, timezone, last_login_at, created_at)
                SELECT ?, ?, ?, ?, ?
                WHERE ? = 1 OR NOT EXISTS (SELECT 1 FROM users)`,
          params: [body.username, passwordHash, site.defaultTimezone, nowIso, nowIso, site.registrationEnabled ? 1 : 0],
        },
        {
          sql: `INSERT OR IGNORE INTO user_settings (user_id, current_bank_id, theme, updated_at)
                SELECT id, ?, ?, ? FROM users WHERE username = ?`,
          params: [firstBankId, site.defaultTheme, nowIso, body.username],
        },
        {
          sql: `INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at)
                SELECT ?, id, ?, ? FROM users WHERE username = ?`,
          params: [session.tokenHash, nowIso, session.expiresAt, body.username],
        },
      ]);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw appError(400, 'VALIDATION_ERROR', '用户名已被占用', { field: 'username' });
      }
      throw error;
    }
    if (rowChanges(results[0]!) === 0) throw appError(403, 'REGISTRATION_CLOSED');

    const created = await writeDb.first<{ id: number }>('SELECT id FROM users WHERE username = ?', [body.username]);
    if (!created) throw new Error('registered user not found');
    const userId = Number(created.id);
    setSessionCookie(c, session.token);
    return c.json(await getBootstrap(writeDb, userId, nowIso));
  });

  app.post('/api/auth/login', async (c) => {
    const body = parseWith(loginSchema, await c.req.json());
    const ctx = c.get('ctx');
    const now = ctx.now();
    const nowIso = now.toISOString();

    await enforceEdgeRateLimit(ctx, 'auth.login');

    const policy = loginAttemptPolicy(ctx.env);
    const key = loginAttemptKey(body.username, ctx.clientIp);
    // Atomically reserve one verification slot before the password is checked.
    // The reservation both counts the attempt and caps how many concurrent
    // verifications (and failures) a username+IP pair can use per window.
    const reservation = await reserveLoginAttempt(ctx.writeDb(), key, now, policy);
    if (!reservation.admitted) throw appError(429, 'TOO_MANY_ATTEMPTS');

    const checkDb = ctx.primaryDb();

    // Unknown username, wrong password and lookup errors all return the same
    // generic error; failures are counted for unknown usernames too, so the
    // lockout behaviour cannot be used to enumerate accounts.
    const user = await findUserByUsername(checkDb, body.username);
    if (!user) {
      // The reserved slot already records this failure.
      throw appError(401, 'INVALID_CREDENTIALS');
    }
    const ok = await verifyPassword(body.password, user.password_hash);
    if (!ok) {
      // The reserved slot already records this failure (and locked the key when
      // it was the last slot in the window).
      throw appError(401, 'INVALID_CREDENTIALS');
    }
    if (user.disabled_at) throw appError(403, 'ACCOUNT_DISABLED');

    const site = await ctx.siteSettings();
    if (site.maintenanceMode && user.role !== 'admin') throw appError(503, 'MAINTENANCE_MODE');

    const session = newSessionCredentials(now);
    const writeDb = ctx.writeDb();
    await writeDb.batch([
      { sql: 'UPDATE users SET last_login_at = ? WHERE id = ?', params: [nowIso, user.id] },
      { sql: 'DELETE FROM auth_attempts WHERE key = ?', params: [key] },
      sessionInsertStatement(session, user.id),
    ]);
    setSessionCookie(c, session.token);
    return c.json(await getBootstrap(writeDb, user.id, nowIso));
  });

  app.post('/api/auth/logout', async (c) => {
    const ctx = c.get('ctx');
    const token = getSessionToken(c);
    if (token) await revokeSessionToken(ctx.writeDb(), token);
    clearSessionCookie(c);
    return c.body(null, 204);
  });

  app.get('/api/auth/me', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    // Bootstrap may heal a missing settings row or a stale current-bank pointer,
    // so it runs on the primary session.
    return c.json(await getBootstrap(ctx.writeDb(), user.id, ctx.nowIso));
  });
}
