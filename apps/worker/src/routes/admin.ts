import type { Context } from 'hono';
import { z } from 'zod';
import type { App, AppEnv } from '../hono.ts';
import type { Db, SqlStatement } from '../db.ts';
import { rowChanges } from '../db.ts';
import { appError } from '../errors.ts';
import { parseWith } from '../lib/validate.ts';
import type { UserRow } from '../types.ts';
import { requireAdmin } from '../auth/guard.ts';
import { getSessionToken, hashSessionToken, setSessionCookie } from '../auth/session.ts';
import { hashPassword, verifyPassword } from '../auth/password.ts';
import { envDefaults } from '../env.ts';
import {
  findUserById,
  findUserByUsername,
  mapUser,
  newSessionCredentials,
  sessionInsertStatement,
} from '../services/users.ts';
import {
  getPublicSite,
  isValidTimezone,
  updateSiteSettings,
  type SiteSettingsPatch,
} from '../services/site.ts';
import {
  clearLoginFailuresStatement,
  enforceEdgeRateLimit,
  loginAttemptKey,
  loginAttemptPolicy,
  reserveLoginAttempt,
} from '../services/authAttempts.ts';
import { AUDIT_ACTIONS, writeAudit, type AuditResult } from '../services/audit.ts';

const USERNAME_PATTERN = /^[A-Za-z0-9_\u4e00-\u9fff]+$/;

const usernameSchema = z.string().trim()
  .min(3, '用户名长度需为 3–32 个字符')
  .max(32, '用户名长度需为 32 个字符')
  .regex(USERNAME_PATTERN, '用户名只能包含字母、数字、下划线或中文');
const passwordSchema = z.string().min(8, '密码至少 8 位').max(200, '密码过长');
const roleSchema = z.enum(['user', 'admin']);
const timezoneSchema = z.string().trim().min(1, '请输入时区').max(64, '时区过长');

const adminLoginSchema = z.object({
  username: z.string().trim().min(1, '请输入用户名').max(64, '用户名过长'),
  password: z.string().min(1, '请输入密码').max(200, '密码过长'),
}).strict();

const createUserSchema = z.object({
  username: usernameSchema,
  password: passwordSchema,
  role: roleSchema.optional(),
  timezone: timezoneSchema.optional(),
  disabled: z.boolean().optional(),
}).strict();

const patchUserSchema = z.object({
  username: usernameSchema.optional(),
  timezone: timezoneSchema.optional(),
  role: roleSchema.optional(),
  disabled: z.boolean().optional(),
}).strict();

const resetPasswordSchema = z.object({ password: passwordSchema }).strict();

const siteSettingsSchema = z.object({
  siteName: z.string().trim().min(1, '站点名称不能为空').max(40, '站点名称最多 40 个字符').optional(),
  siteSubtitle: z.string().trim().max(80, '站点副标题最多 80 个字符').optional(),
  announcement: z.string().trim().max(1000, '公告最多 1000 个字符').optional(),
  registrationEnabled: z.boolean().optional(),
  inviteCode: z.string().trim().max(64, '邀请码最多 64 个字符').optional(),
  maintenanceMode: z.boolean().optional(),
  defaultTheme: z.enum(['light', 'dark']).optional(),
  defaultTimezone: timezoneSchema.optional(),
  customBanksEnabled: z.boolean().optional(),
  aiImageEnabled: z.boolean().optional(),
}).strict();

interface AdminUserRow {
  id: number;
  username: string;
  role: 'user' | 'admin';
  timezone: string;
  disabled_at: string | null;
  created_at: string;
  last_login_at: string | null;
  current_bank_id: number | null;
  learned_count: number;
  known_count: number;
  learning_count: number;
  custom_bank_count: number;
  active_session_count: number;
  study_session_count: number;
}

const ADMIN_USER_SELECT = [
  'SELECT u.id, u.username, u.role, u.timezone, u.disabled_at, u.created_at, u.last_login_at,',
  '  us.current_bank_id AS current_bank_id,',
  "  (SELECT COUNT(*) FROM user_words uw WHERE uw.user_id = u.id AND uw.status IN ('learning','learned')) AS learned_count,",
  "  (SELECT COUNT(*) FROM user_words uw WHERE uw.user_id = u.id AND uw.status = 'known') AS known_count,",
  "  (SELECT COUNT(*) FROM user_words uw WHERE uw.user_id = u.id AND uw.status = 'learning') AS learning_count,",
  "  (SELECT COUNT(*) FROM banks b WHERE b.kind = 'custom' AND b.owner_user_id = u.id) AS custom_bank_count,",
  '  (SELECT COUNT(*) FROM auth_sessions a WHERE a.user_id = u.id AND a.expires_at > ?) AS active_session_count,',
  '  (SELECT COUNT(*) FROM study_sessions s WHERE s.user_id = u.id) AS study_session_count',
  'FROM users u',
  'LEFT JOIN user_settings us ON us.user_id = u.id',
].join('\n');

function mapAdminUser(row: AdminUserRow) {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    disabled: row.disabled_at !== null,
    disabledAt: row.disabled_at,
    timezone: row.timezone,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    currentBankId: row.current_bank_id,
    learnedCount: Number(row.learned_count),
    knownCount: Number(row.known_count),
    learningCount: Number(row.learning_count),
    customBankCount: Number(row.custom_bank_count),
    activeSessionCount: Number(row.active_session_count),
    studySessionCount: Number(row.study_session_count),
  };
}

function parseUserId(value: unknown): number {
  const raw = Array.isArray(value) ? value[0] : value;
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw appError(404, 'USER_NOT_FOUND');
  return id;
}

async function adminUserById(db: Db, id: number, nowIso: string) {
  const row = await db.first<AdminUserRow>(ADMIN_USER_SELECT + ' WHERE u.id = ?', [nowIso, id]);
  if (!row) throw appError(404, 'USER_NOT_FOUND');
  return mapAdminUser(row);
}

async function countOtherEnabledAdmins(db: Db, excludeId: number): Promise<number> {
  const row = await db.first<{ c: number }>(
    "SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND disabled_at IS NULL AND id != ?",
    [excludeId],
  );
  return Number(row?.c ?? 0);
}

async function assertUsernameFree(db: Db, username: string, exceptId?: number): Promise<void> {
  const row = exceptId === undefined
    ? await db.first<{ id: number }>('SELECT id FROM users WHERE username = ?', [username])
    : await db.first<{ id: number }>('SELECT id FROM users WHERE username = ? AND id != ?', [username, exceptId]);
  if (row) throw appError(400, 'VALIDATION_ERROR', '用户名已被占用', { field: 'username' });
}

function validateTimezoneOrThrow(value: string): void {
  // Intl also accepts some offset-like/false positives; require IANA-style names.
  if (value !== 'UTC' && !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+.-]+)+$/.test(value)) {
    throw appError(400, 'INVALID_TIMEZONE', '时区无效，请填写 IANA 时区名，例如 Asia/Shanghai');
  }
  if (!isValidTimezone(value)) {
    throw appError(400, 'INVALID_TIMEZONE', '时区无效，请填写 IANA 时区名，例如 Asia/Shanghai');
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : '';
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE/i.test(`${message} ${cause}`);
}

/** Append an audit row best-effort through the primary session. */
async function audit(
  c: Context<AppEnv>,
  operatorUserId: number | null,
  targetType: string,
  targetId: string | null,
  action: string,
  result: AuditResult,
  nowIso: string,
): Promise<void> {
  const ctx = c.get('ctx');
  await writeAudit(ctx.writeDb(), { operatorUserId, targetType, targetId, action, result }, nowIso);
}

export function registerAdminRoutes(app: App): void {
  // Dedicated admin login: only enabled admin-role accounts are admitted.
  app.post('/api/admin/login', async (c) => {
    const body = parseWith(adminLoginSchema, await c.req.json());
    const ctx = c.get('ctx');
    const now = ctx.now();
    const nowIso = now.toISOString();
    await enforceEdgeRateLimit(ctx, 'admin.login');

    const policy = loginAttemptPolicy(ctx.env);
    const key = loginAttemptKey(body.username, ctx.clientIp);
    // Atomically reserve one verification slot before the password is checked;
    // the reservation caps concurrent verifications per username+IP and window.
    const reservation = await reserveLoginAttempt(ctx.writeDb(), key, now, policy);
    if (!reservation.admitted) {
      // Already locked (active lock or exhausted window): keep this out of the
      // audit log, which would otherwise grow without bound under retries, and
      // only log the rejection.
      console.warn(`[admin-login] rejected locked attempt for ${body.username} from ${ctx.clientIp}`);
      throw appError(429, 'TOO_MANY_ATTEMPTS');
    }
    const checkDb = ctx.primaryDb();
    const user = await findUserByUsername(checkDb, body.username);
    if (!user) {
      // The reserved slot already records this failure.
      await audit(c, null, 'user', body.username, AUDIT_ACTIONS.adminLogin, 'failure', nowIso);
      throw appError(401, 'INVALID_CREDENTIALS');
    }
    const ok = await verifyPassword(body.password, user.password_hash);
    if (!ok) {
      // The reserved slot already records this failure (and locked the key when
      // it was the last slot in the window).
      await audit(c, null, 'user', body.username, AUDIT_ACTIONS.adminLogin, 'failure', nowIso);
      throw appError(401, 'INVALID_CREDENTIALS');
    }
    if (user.role !== 'admin') {
      await audit(c, null, 'user', body.username, AUDIT_ACTIONS.adminLogin, 'failure', nowIso);
      throw appError(403, 'ADMIN_REQUIRED');
    }
    if (user.disabled_at) {
      await audit(c, null, 'user', body.username, AUDIT_ACTIONS.adminLogin, 'failure', nowIso);
      throw appError(403, 'ACCOUNT_DISABLED');
    }
    const session = newSessionCredentials(now);
    const writeDb = ctx.writeDb();
    await writeDb.batch([
      { sql: 'UPDATE users SET last_login_at = ? WHERE id = ?', params: [nowIso, user.id] },
      clearLoginFailuresStatement(key),
      sessionInsertStatement(session, user.id),
    ]);
    await audit(c, user.id, 'user', user.username, AUDIT_ACTIONS.adminLogin, 'success', nowIso);
    setSessionCookie(c, session.token);
    return c.json({ user: mapUser(user) });
  });

  app.get('/api/admin/overview', async (c) => {
    await requireAdmin(c);
    const ctx = c.get('ctx');
    const nowIso = ctx.nowIso;
    // Admin dashboards read the primary so recent account changes are visible immediately.
    const db = ctx.primaryDb();
    const userCounts = await db.first<{ total: number; admins: number | null; enabled_admins: number | null; disabled: number | null }>(
      "SELECT COUNT(*) AS total, SUM(role = 'admin') AS admins, SUM(role = 'admin' AND disabled_at IS NULL) AS enabled_admins, SUM(disabled_at IS NOT NULL) AS disabled FROM users",
    );
    const learned = await db.first<{ c: number }>(
      "SELECT COUNT(*) AS c FROM user_words WHERE status IN ('learning','learned')",
    );
    const sessions = await db.first<{ c: number }>('SELECT COUNT(*) AS c FROM study_sessions');
    const activeSessions = await db.first<{ c: number }>('SELECT COUNT(*) AS c FROM auth_sessions WHERE expires_at > ?', [nowIso]);
    const banks = await db.first<{ official: number | null; custom: number | null }>(
      "SELECT SUM(kind = 'official') AS official, SUM(kind = 'custom') AS custom FROM banks",
    );
    const catalog = await db.first<{ total: number; ready: number | null; idle: number | null; failed: number | null; downloading: number | null }>(
      "SELECT COUNT(*) AS total, SUM(status = 'ready') AS ready, SUM(status = 'idle') AS idle, SUM(status = 'failed') AS failed, SUM(status = 'downloading') AS downloading FROM wordbook_catalog",
    );
    const recentUsers = (await db.all<AdminUserRow>(ADMIN_USER_SELECT + ' ORDER BY u.id DESC LIMIT 5', [nowIso])).map(mapAdminUser);
    const settings = await ctx.siteSettings();
    return c.json({
      users: {
        total: Number(userCounts?.total ?? 0),
        admins: Number(userCounts?.admins ?? 0),
        enabledAdmins: Number(userCounts?.enabled_admins ?? 0),
        disabled: Number(userCounts?.disabled ?? 0),
      },
      learning: { learnedWords: Number(learned?.c ?? 0), studySessions: Number(sessions?.c ?? 0) },
      banks: { official: Number(banks?.official ?? 0), custom: Number(banks?.custom ?? 0) },
      catalog: {
        total: Number(catalog?.total ?? 0),
        ready: Number(catalog?.ready ?? 0),
        idle: Number(catalog?.idle ?? 0),
        failed: Number(catalog?.failed ?? 0),
        downloading: Number(catalog?.downloading ?? 0),
      },
      activeSessions: Number(activeSessions?.c ?? 0),
      recentUsers,
      site: {
        siteName: settings.siteName,
        maintenanceMode: settings.maintenanceMode,
        registrationEnabled: settings.registrationEnabled,
        customBanksEnabled: settings.customBanksEnabled,
        aiImageEnabled: settings.aiImageEnabled,
      },
    });
  });

  app.get('/api/admin/users', async (c) => {
    await requireAdmin(c);
    const ctx = c.get('ctx');
    const nowIso = ctx.nowIso;
    const db = ctx.primaryDb();
    const qRaw = c.req.query('q');
    const q = typeof qRaw === 'string' ? qRaw.trim().slice(0, 80) : '';
    const roleRaw = c.req.query('role');
    const role = roleRaw === 'admin' || roleRaw === 'user' ? roleRaw : '';
    const statusRaw = c.req.query('status');
    const status = statusRaw === 'enabled' || statusRaw === 'disabled' ? statusRaw : '';
    const pageRaw = Number(c.req.query('page'));
    const page = Number.isSafeInteger(pageRaw) ? Math.min(1_000_000, Math.max(1, pageRaw)) : 1;
    const limit = Math.min(100, Math.max(1, Math.floor(Number(c.req.query('limit')) || 20)));
    const where: string[] = ['1 = 1'];
    const params: unknown[] = [];
    if (q) {
      // '~' is the LIKE escape character; escape the user's own wildcard/escape chars.
      const escaped = q.replace(/[~%_]/g, (char) => '~' + char);
      where.push("u.username LIKE ? ESCAPE '~'");
      params.push('%' + escaped + '%');
    }
    if (role) { where.push('u.role = ?'); params.push(role); }
    if (status === 'enabled') where.push('u.disabled_at IS NULL');
    if (status === 'disabled') where.push('u.disabled_at IS NOT NULL');
    const whereSql = where.join(' AND ');
    const totalRow = await db.first<{ c: number }>('SELECT COUNT(*) AS c FROM users u WHERE ' + whereSql, params);
    const total = Number(totalRow?.c ?? 0);
    const offset = (page - 1) * limit;
    const rows = await db.all<AdminUserRow>(
      ADMIN_USER_SELECT + ' WHERE ' + whereSql + " ORDER BY (u.role = 'admin') DESC, u.id ASC LIMIT ? OFFSET ?",
      [nowIso, ...params, limit, offset],
    );
    const global = await db.first<{ total: number; admins: number | null; disabled: number | null }>(
      "SELECT COUNT(*) AS total, SUM(role = 'admin') AS admins, SUM(disabled_at IS NOT NULL) AS disabled FROM users",
    );
    return c.json({
      users: rows.map(mapAdminUser),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      summary: {
        totalUsers: Number(global?.total ?? 0),
        admins: Number(global?.admins ?? 0),
        disabledUsers: Number(global?.disabled ?? 0),
      },
      filters: { q, role, status },
    });
  });

  app.get('/api/admin/users/:id', async (c) => {
    await requireAdmin(c);
    const ctx = c.get('ctx');
    const id = parseUserId(c.req.param('id'));
    return c.json({ user: await adminUserById(ctx.primaryDb(), id, ctx.nowIso) });
  });

  app.post('/api/admin/users', async (c) => {
    const admin = await requireAdmin(c);
    const body = parseWith(createUserSchema, await c.req.json());
    const ctx = c.get('ctx');
    const nowIso = ctx.nowIso;
    const site = await ctx.siteSettings();
    const db = ctx.writeDb();
    await assertUsernameFree(db, body.username);
    const timezone = body.timezone ?? site.defaultTimezone;
    validateTimezoneOrThrow(timezone);
    const passwordHash = await hashPassword(body.password);
    const firstBank = await db.first<{ id: number }>(
      "SELECT id FROM banks WHERE kind = 'official' ORDER BY sort_order ASC, id ASC LIMIT 1",
    );
    const firstBankId = firstBank ? Number(firstBank.id) : null;
    let results: Awaited<ReturnType<typeof db.batch>>;
    try {
      results = await db.batch([
        {
          sql: `INSERT INTO users (username, password_hash, timezone, role, disabled_at, created_at)
                VALUES (?, ?, ?, ?, ?, ?)`,
          params: [body.username, passwordHash, timezone, body.role ?? 'user', body.disabled ? nowIso : null, nowIso],
        },
        {
          sql: `INSERT OR IGNORE INTO user_settings (user_id, current_bank_id, theme, updated_at)
                SELECT id, ?, ?, ? FROM users WHERE username = ?`,
          params: [firstBankId, site.defaultTheme, nowIso, body.username],
        },
      ]);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw appError(400, 'VALIDATION_ERROR', '用户名已被占用', { field: 'username' });
      }
      throw error;
    }
    const created = await db.first<{ id: number }>('SELECT id FROM users WHERE username = ?', [body.username]);
    if (!created || rowChanges(results[0]!) === 0) throw new Error('created user not found');
    const userId = Number(created.id);
    await audit(c, admin.id, 'user', String(userId), AUDIT_ACTIONS.userCreate, 'success', nowIso);
    return c.json({ user: await adminUserById(db, userId, nowIso) }, 201);
  });

  app.patch('/api/admin/users/:id', async (c) => {
    const admin = await requireAdmin(c);
    const id = parseUserId(c.req.param('id'));
    const body = parseWith(patchUserSchema, await c.req.json());
    const ctx = c.get('ctx');
    const nowIso = ctx.nowIso;
    const db = ctx.writeDb();
    const target = await findUserById(db, id);
    if (!target) throw appError(404, 'USER_NOT_FOUND');
    const nextUsername = body.username ?? target.username;
    const nextTimezone = body.timezone ?? target.timezone;
    const nextRole = body.role ?? target.role;
    if (body.username !== undefined && nextUsername !== target.username) {
      await assertUsernameFree(db, nextUsername, id);
    }
    if (body.timezone !== undefined) validateTimezoneOrThrow(nextTimezone);
    if (target.id === admin.id) {
      if (nextRole !== 'admin') throw appError(409, 'SELF_PROTECTED');
      if (body.disabled === true) throw appError(409, 'SELF_PROTECTED');
    }
    const removingAdmin = target.role === 'admin' && target.disabled_at === null
      && (nextRole === 'user' || body.disabled === true);
    if (removingAdmin && (await countOtherEnabledAdmins(db, id)) === 0) {
      throw appError(409, 'LAST_ADMIN_REQUIRED');
    }
    let disabledAt = target.disabled_at;
    if (body.disabled === true && disabledAt === null) disabledAt = nowIso;
    if (body.disabled === false) disabledAt = null;
    // Conditional guard inside the UPDATE closes the race between two admins
    // concurrently demoting/disabling each other: the last enabled admin can
    // never be removed, even when both requests pass the pre-check.
    const guard = removingAdmin ? 1 : 0;
    const statements: SqlStatement[] = [{
      sql: `UPDATE users SET username = ?, timezone = ?, role = ?, disabled_at = ?
            WHERE id = ?
              AND (? = 0 OR EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND disabled_at IS NULL AND id != ?))`,
      params: [nextUsername, nextTimezone, nextRole, disabledAt, id, guard, id],
    }];
    if (body.disabled === true) {
      statements.push({
        sql: `DELETE FROM auth_sessions WHERE user_id = ?
              AND (? = 0 OR EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND disabled_at IS NULL AND id != ?))`,
        params: [id, guard, id],
      });
    }
    let results: Awaited<ReturnType<typeof db.batch>>;
    try {
      results = await db.batch(statements);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw appError(400, 'VALIDATION_ERROR', '用户名已被占用', { field: 'username' });
      }
      throw error;
    }
    if (rowChanges(results[0]!) === 0) {
      const still = await findUserById(db, id);
      if (!still) throw appError(404, 'USER_NOT_FOUND');
      throw appError(409, 'LAST_ADMIN_REQUIRED');
    }
    await audit(c, admin.id, 'user', String(id), AUDIT_ACTIONS.userUpdate, 'success', nowIso);
    return c.json({ user: await adminUserById(db, id, nowIso) });
  });

  app.post('/api/admin/users/:id/reset-password', async (c) => {
    const admin = await requireAdmin(c);
    const id = parseUserId(c.req.param('id'));
    const body = parseWith(resetPasswordSchema, await c.req.json());
    const ctx = c.get('ctx');
    const nowIso = ctx.nowIso;
    const db = ctx.writeDb();
    const target = await findUserById(db, id);
    if (!target) throw appError(404, 'USER_NOT_FOUND');
    const passwordHash = await hashPassword(body.password);
    const statements: SqlStatement[] = [
      { sql: 'UPDATE users SET password_hash = ? WHERE id = ?', params: [passwordHash, id] },
    ];
    if (id === admin.id) {
      // Resetting your own password keeps the current session but revokes every other one.
      const token = getSessionToken(c);
      const tokenHash = token ? hashSessionToken(token) : '';
      statements.push({ sql: 'DELETE FROM auth_sessions WHERE user_id = ? AND token_hash != ?', params: [id, tokenHash] });
    } else {
      statements.push({ sql: 'DELETE FROM auth_sessions WHERE user_id = ?', params: [id] });
    }
    const results = await db.batch(statements);
    const revoked = rowChanges(results[1]!);
    await audit(c, admin.id, 'user', String(id), AUDIT_ACTIONS.passwordReset, 'success', nowIso);
    return c.json({ ok: true, revokedSessions: revoked });
  });

  app.post('/api/admin/users/:id/logout', async (c) => {
    const admin = await requireAdmin(c);
    const id = parseUserId(c.req.param('id'));
    const ctx = c.get('ctx');
    const nowIso = ctx.nowIso;
    const db = ctx.writeDb();
    const target = await findUserById(db, id);
    if (!target) throw appError(404, 'USER_NOT_FOUND');
    if (id === admin.id) throw appError(409, 'SELF_PROTECTED');
    const result = await db.run('DELETE FROM auth_sessions WHERE user_id = ?', [id]);
    await audit(c, admin.id, 'user', String(id), AUDIT_ACTIONS.forceLogout, 'success', nowIso);
    return c.json({ ok: true, revokedSessions: rowChanges(result) });
  });

  app.delete('/api/admin/users/:id', async (c) => {
    const admin = await requireAdmin(c);
    const id = parseUserId(c.req.param('id'));
    const ctx = c.get('ctx');
    const nowIso = ctx.nowIso;
    const db = ctx.writeDb();
    const target = await findUserById(db, id);
    if (!target) throw appError(404, 'USER_NOT_FOUND');
    if (id === admin.id) throw appError(409, 'SELF_PROTECTED');
    const removingAdmin = target.role === 'admin' && target.disabled_at === null;
    if (removingAdmin && (await countOtherEnabledAdmins(db, id)) === 0) {
      throw appError(409, 'LAST_ADMIN_REQUIRED');
    }
    const result = await db.run(
      `DELETE FROM users WHERE id = ?
        AND (? = 0 OR EXISTS (SELECT 1 FROM users WHERE role = 'admin' AND disabled_at IS NULL AND id != ?))`,
      [id, removingAdmin ? 1 : 0, id],
    );
    if (rowChanges(result) === 0) {
      const still = await findUserById(db, id);
      if (!still) throw appError(404, 'USER_NOT_FOUND');
      throw appError(409, 'LAST_ADMIN_REQUIRED');
    }
    await audit(c, admin.id, 'user', String(id), AUDIT_ACTIONS.userDelete, 'success', nowIso);
    return c.json({ ok: true });
  });

  app.get('/api/admin/settings', async (c) => {
    await requireAdmin(c);
    const ctx = c.get('ctx');
    return c.json({ settings: await ctx.siteSettings() });
  });

  app.patch('/api/admin/settings', async (c) => {
    await requireAdmin(c);
    const body = parseWith(siteSettingsSchema, await c.req.json()) as SiteSettingsPatch;
    const ctx = c.get('ctx');
    const nowIso = ctx.nowIso;
    if (body.defaultTimezone !== undefined) validateTimezoneOrThrow(body.defaultTimezone);
    const settings = await updateSiteSettings(ctx.writeDb(), body, nowIso, envDefaults(ctx.env));
    ctx.invalidateSiteSettings();
    await audit(c, c.get('user').id, 'site_settings', '1', AUDIT_ACTIONS.siteSettingsUpdate, 'success', nowIso);
    return c.json({ settings });
  });

  // Convenience for admin pages: same shape as the public site payload.
  app.get('/api/admin/site', async (c) => {
    await requireAdmin(c);
    const ctx = c.get('ctx');
    const site = await getPublicSite(ctx.primaryDb(), ctx.nowIso, envDefaults(ctx.env));
    return c.json({ site });
  });
}
