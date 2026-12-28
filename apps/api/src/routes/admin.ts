import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../lib/context.ts';
import { appError } from '../lib/errors.ts';
import { parseWith } from '../lib/validate.ts';
import type { UserRow } from '../lib/rows.ts';
import { getSessionToken, requireAdmin } from '../auth/guard.ts';
import {
  createAuthSession, hashSessionToken, setSessionCookie,
} from '../auth/session.ts';
import { hashPassword, verifyPassword } from '../auth/password.ts';
import { ensureSettings, mapUser } from '../services/users.ts';
import { deleteUserFont } from '../services/fonts.ts';
import {
  ensureSiteSettings, getPublicSite, isValidTimezone, updateSiteSettings, type SiteSettingsPatch,
} from '../services/site.ts';
import {
  isAiProviderId, getAdminAiSettings, updateAiSettings, type AiProviderId,
} from '../services/aiSettings.ts';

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

const aiSettingsPatchSchema = z.object({
  enabled: z.boolean().optional(),
  // Do not use z.enum here: Zod includes the received value in enum issues, which could echo an arbitrary string.
  providerId: z.string().trim().min(1, '不支持的 AI 提供商').max(64, '不支持的 AI 提供商')
    .refine(isAiProviderId, { message: '不支持的 AI 提供商' })
    .transform((value) => value as AiProviderId)
    .optional(),
  baseUrl: z.union([z.string().trim().max(500, 'Base URL 最多 500 个字符'), z.null()]).optional(),
  model: z.string().trim().max(200, '模型名称最多 200 个字符').optional(),
  apiKey: z.string().trim().min(1, 'API Key 不能为空').max(512, 'API Key 最多 512 个字符').optional(),
  clearApiKey: z.boolean().optional(),
}).strict().refine((value) => !(value.apiKey !== undefined && value.clearApiKey !== undefined), {
  message: 'apiKey 与 clearApiKey 不能同时提交',
});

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

const ADMIN_USER_SELECT = `
  SELECT u.id, u.username, u.role, u.timezone, u.disabled_at, u.created_at, u.last_login_at,
    us.current_bank_id AS current_bank_id,
    (SELECT COUNT(*) FROM user_words uw WHERE uw.user_id = u.id AND uw.status IN ('learning','learned')) AS learned_count,
    (SELECT COUNT(*) FROM user_words uw WHERE uw.user_id = u.id AND uw.status = 'known') AS known_count,
    (SELECT COUNT(*) FROM user_words uw WHERE uw.user_id = u.id AND uw.status = 'learning') AS learning_count,
    (SELECT COUNT(*) FROM banks b WHERE b.kind = 'custom' AND b.owner_user_id = u.id) AS custom_bank_count,
    (SELECT COUNT(*) FROM auth_sessions a WHERE a.user_id = u.id AND a.expires_at > ?) AS active_session_count,
    (SELECT COUNT(*) FROM study_sessions s WHERE s.user_id = u.id) AS study_session_count
  FROM users u
  LEFT JOIN user_settings us ON us.user_id = u.id
`;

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

function findUser(ctx: AppContext, id: number): UserRow {
  const user = ctx.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  if (!user) throw appError(404, 'USER_NOT_FOUND');
  return user;
}

function adminUserById(ctx: AppContext, id: number, nowIso: string) {
  const row = ctx.db.prepare(ADMIN_USER_SELECT + ' WHERE u.id = ?').get(nowIso, id) as AdminUserRow | undefined;
  if (!row) throw appError(404, 'USER_NOT_FOUND');
  return mapAdminUser(row);
}

function countOtherEnabledAdmins(db: AppContext['db'], excludeId: number): number {
  const row = db.prepare(
    "SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND disabled_at IS NULL AND id != ?",
  ).get(excludeId) as { c: number };
  return Number(row.c);
}

function assertUsernameFree(ctx: AppContext, username: string, exceptId?: number): void {
  const row = (exceptId === undefined
    ? ctx.db.prepare('SELECT id FROM users WHERE username = ?').get(username)
    : ctx.db.prepare('SELECT id FROM users WHERE username = ? AND id != ?').get(username, exceptId)) as
    | { id: number }
    | undefined;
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

export function registerAdminRoutes(app: FastifyInstance, ctx: AppContext): void {
  // Dedicated admin login: only enabled admin-role accounts are admitted.
  app.post('/api/admin/login', async (req, reply) => {
    const body = parseWith(adminLoginSchema, req.body);
    const now = ctx.now();
    const nowIso = now.toISOString();
    const user = ctx.db.prepare('SELECT * FROM users WHERE username = ?').get(body.username) as UserRow | undefined;
    if (!user) throw appError(401, 'INVALID_CREDENTIALS');
    const ok = await verifyPassword(body.password, user.password_hash);
    if (!ok) throw appError(401, 'INVALID_CREDENTIALS');
    if (user.role !== 'admin') throw appError(403, 'ADMIN_REQUIRED');
    if (user.disabled_at) throw appError(403, 'ACCOUNT_DISABLED');
    ctx.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso, user.id);
    const { token } = createAuthSession(ctx.db, user.id, now);
    setSessionCookie(reply, token);
    return { user: mapUser(user) };
  });

  app.get('/api/admin/overview', async (req) => {
    requireAdmin(req, ctx);
    const nowIso = ctx.now().toISOString();
    const userCounts = ctx.db.prepare(
      "SELECT COUNT(*) AS total, SUM(role = 'admin') AS admins, SUM(role = 'admin' AND disabled_at IS NULL) AS enabled_admins, SUM(disabled_at IS NOT NULL) AS disabled FROM users",
    ).get() as { total: number; admins: number | null; enabled_admins: number | null; disabled: number | null };
    const learned = ctx.db.prepare(
      "SELECT COUNT(*) AS c FROM user_words WHERE status IN ('learning','learned')",
    ).get() as { c: number };
    const sessions = ctx.db.prepare('SELECT COUNT(*) AS c FROM study_sessions').get() as { c: number };
    const activeSessions = ctx.db.prepare('SELECT COUNT(*) AS c FROM auth_sessions WHERE expires_at > ?').get(nowIso) as { c: number };
    const banks = ctx.db.prepare(
      "SELECT SUM(kind = 'official') AS official, SUM(kind = 'custom') AS custom FROM banks",
    ).get() as { official: number | null; custom: number | null };
    const catalog = ctx.db.prepare(
      "SELECT COUNT(*) AS total, SUM(status = 'ready') AS ready, SUM(status = 'idle') AS idle, SUM(status = 'failed') AS failed, SUM(status = 'downloading') AS downloading FROM wordbook_catalog",
    ).get() as { total: number; ready: number | null; idle: number | null; failed: number | null; downloading: number | null };
    const recentUsers = (ctx.db.prepare(ADMIN_USER_SELECT + ' ORDER BY u.id DESC LIMIT 5').all(nowIso) as AdminUserRow[])
      .map(mapAdminUser);
    const settings = ensureSiteSettings(ctx.db, nowIso);
    return {
      users: {
        total: Number(userCounts.total),
        admins: Number(userCounts.admins ?? 0),
        enabledAdmins: Number(userCounts.enabled_admins ?? 0),
        disabled: Number(userCounts.disabled ?? 0),
      },
      learning: { learnedWords: Number(learned.c), studySessions: Number(sessions.c) },
      banks: { official: Number(banks.official ?? 0), custom: Number(banks.custom ?? 0) },
      catalog: {
        total: Number(catalog.total),
        ready: Number(catalog.ready ?? 0),
        idle: Number(catalog.idle ?? 0),
        failed: Number(catalog.failed ?? 0),
        downloading: Number(catalog.downloading ?? 0),
      },
      activeSessions: Number(activeSessions.c),
      recentUsers,
      site: {
        siteName: settings.siteName,
        maintenanceMode: settings.maintenanceMode,
        registrationEnabled: settings.registrationEnabled,
        customBanksEnabled: settings.customBanksEnabled,
        aiImageEnabled: settings.aiImageEnabled,
      },
    };
  });

  app.get('/api/admin/users', async (req) => {
    requireAdmin(req, ctx);
    const nowIso = ctx.now().toISOString();
    const query = req.query as Record<string, unknown>;
    const q = typeof query.q === 'string' ? query.q.trim().slice(0, 80) : '';
    const role = query.role === 'admin' || query.role === 'user' ? query.role : '';
    const status = query.status === 'enabled' || query.status === 'disabled' ? query.status : '';
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const where: string[] = ['1 = 1'];
    const params: unknown[] = [];
    if (q) {
      const escaped = q.replace(/[\\%_]/g, (char) => '\\' + char);
      where.push("u.username LIKE ? ESCAPE '\\'");
      params.push('%' + escaped + '%');
    }
    if (role) { where.push('u.role = ?'); params.push(role); }
    if (status === 'enabled') where.push('u.disabled_at IS NULL');
    if (status === 'disabled') where.push('u.disabled_at IS NOT NULL');
    const whereSql = where.join(' AND ');
    const total = Number((ctx.db.prepare('SELECT COUNT(*) AS c FROM users u WHERE ' + whereSql).get(...params) as { c: number }).c);
    const rows = ctx.db.prepare(
      ADMIN_USER_SELECT + ' WHERE ' + whereSql + " ORDER BY (u.role = 'admin') DESC, u.id ASC LIMIT ? OFFSET ?",
    ).all(nowIso, ...params, limit, (page - 1) * limit) as AdminUserRow[];
    const global = ctx.db.prepare(
      "SELECT COUNT(*) AS total, SUM(role = 'admin') AS admins, SUM(disabled_at IS NOT NULL) AS disabled FROM users",
    ).get() as { total: number; admins: number | null; disabled: number | null };
    return {
      users: rows.map(mapAdminUser),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      summary: {
        totalUsers: Number(global.total),
        admins: Number(global.admins ?? 0),
        disabledUsers: Number(global.disabled ?? 0),
      },
      filters: { q, role, status },
    };
  });

  app.get('/api/admin/users/:id', async (req) => {
    requireAdmin(req, ctx);
    const id = parseUserId((req.params as { id?: string }).id);
    return { user: adminUserById(ctx, id, ctx.now().toISOString()) };
  });

  app.post('/api/admin/users', async (req, reply) => {
    requireAdmin(req, ctx);
    const body = parseWith(createUserSchema, req.body);
    const nowIso = ctx.now().toISOString();
    const site = ensureSiteSettings(ctx.db, nowIso);
    assertUsernameFree(ctx, body.username);
    const timezone = body.timezone ?? site.defaultTimezone;
    validateTimezoneOrThrow(timezone);
    const passwordHash = await hashPassword(body.password);
    let userId = 0;
    const tx = ctx.db.transaction(() => {
      const info = ctx.db.prepare(
        `INSERT INTO users (username, password_hash, timezone, role, disabled_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(body.username, passwordHash, timezone, body.role ?? 'user', body.disabled ? nowIso : null, nowIso);
      userId = Number(info.lastInsertRowid);
      ensureSettings(ctx.db, userId, nowIso);
      if (site.defaultTheme !== 'light') {
        ctx.db.prepare('UPDATE user_settings SET theme = ?, updated_at = ? WHERE user_id = ?').run(site.defaultTheme, nowIso, userId);
      }
    });
    try {
      tx.immediate();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('UNIQUE')) throw appError(400, 'VALIDATION_ERROR', '用户名已被占用', { field: 'username' });
      throw error;
    }
    return reply.code(201).send({ user: adminUserById(ctx, userId, nowIso) });
  });

  app.patch('/api/admin/users/:id', async (req) => {
    const admin = requireAdmin(req, ctx);
    const id = parseUserId((req.params as { id?: string }).id);
    const body = parseWith(patchUserSchema, req.body);
    const nowIso = ctx.now().toISOString();
    const target = findUser(ctx, id);
    const nextUsername = body.username ?? target.username;
    const nextTimezone = body.timezone ?? target.timezone;
    const nextRole = body.role ?? target.role;
    if (body.username !== undefined && nextUsername !== target.username) assertUsernameFree(ctx, nextUsername, id);
    if (body.timezone !== undefined) validateTimezoneOrThrow(nextTimezone);
    if (target.id === admin.id) {
      if (nextRole !== 'admin') throw appError(409, 'SELF_PROTECTED');
      if (body.disabled === true) throw appError(409, 'SELF_PROTECTED');
    }
    const removingAdmin = target.role === 'admin' && target.disabled_at === null
      && (nextRole === 'user' || body.disabled === true);
    if (removingAdmin && countOtherEnabledAdmins(ctx.db, id) === 0) {
      throw appError(409, 'LAST_ADMIN_REQUIRED');
    }
    let disabledAt = target.disabled_at;
    if (body.disabled === true && disabledAt === null) disabledAt = nowIso;
    if (body.disabled === false) disabledAt = null;
    try {
      ctx.db.prepare(
        'UPDATE users SET username = ?, timezone = ?, role = ?, disabled_at = ? WHERE id = ?',
      ).run(nextUsername, nextTimezone, nextRole, disabledAt, id);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('UNIQUE')) throw appError(400, 'VALIDATION_ERROR', '用户名已被占用', { field: 'username' });
      throw error;
    }
    if (body.disabled === true) {
      ctx.db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(id);
    }
    return { user: adminUserById(ctx, id, nowIso) };
  });

  app.post('/api/admin/users/:id/reset-password', async (req) => {
    const admin = requireAdmin(req, ctx);
    const id = parseUserId((req.params as { id?: string }).id);
    const body = parseWith(resetPasswordSchema, req.body);
    findUser(ctx, id);
    const passwordHash = await hashPassword(body.password);
    ctx.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, id);
    let revoked = 0;
    if (id === admin.id) {
      const token = getSessionToken(req);
      const tokenHash = token ? hashSessionToken(token) : '';
      const info = ctx.db.prepare('DELETE FROM auth_sessions WHERE user_id = ? AND token_hash != ?').run(id, tokenHash);
      revoked = Number(info.changes);
    } else {
      const info = ctx.db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(id);
      revoked = Number(info.changes);
    }
    return { ok: true, revokedSessions: revoked };
  });

  app.post('/api/admin/users/:id/logout', async (req) => {
    const admin = requireAdmin(req, ctx);
    const id = parseUserId((req.params as { id?: string }).id);
    findUser(ctx, id);
    if (id === admin.id) throw appError(409, 'SELF_PROTECTED');
    const info = ctx.db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(id);
    return { ok: true, revokedSessions: Number(info.changes) };
  });

  app.delete('/api/admin/users/:id', async (req) => {
    const admin = requireAdmin(req, ctx);
    const id = parseUserId((req.params as { id?: string }).id);
    const target = findUser(ctx, id);
    if (target.id === admin.id) throw appError(409, 'SELF_PROTECTED');
    if (target.role === 'admin' && target.disabled_at === null && countOtherEnabledAdmins(ctx.db, id) === 0) {
      throw appError(409, 'LAST_ADMIN_REQUIRED');
    }
    // Cascade removes user_fonts, but the file on disk needs explicit cleanup first.
    deleteUserFont(ctx.db, id);
    ctx.db.prepare('DELETE FROM users WHERE id = ?').run(id);
    return { ok: true };
  });

  app.get('/api/admin/settings', async (req) => {
    requireAdmin(req, ctx);
    return { settings: ensureSiteSettings(ctx.db, ctx.now().toISOString()) };
  });

  app.get('/api/admin/ai-settings', async (req) => {
    requireAdmin(req, ctx);
    return { settings: getAdminAiSettings(ctx.db, ctx.now().toISOString()) };
  });

  app.patch('/api/admin/ai-settings', async (req) => {
    const admin = requireAdmin(req, ctx);
    const body = parseWith(aiSettingsPatchSchema, req.body);
    const nowIso = ctx.now().toISOString();
    return { settings: updateAiSettings(ctx.db, body, admin.id, nowIso) };
  });

  app.patch('/api/admin/settings', async (req) => {
    requireAdmin(req, ctx);
    const body = parseWith(siteSettingsSchema, req.body) as SiteSettingsPatch;
    const nowIso = ctx.now().toISOString();
    if (body.defaultTimezone !== undefined) validateTimezoneOrThrow(body.defaultTimezone);
    const settings = updateSiteSettings(ctx.db, body, nowIso);
    return { settings };
  });

  // Convenience for admin pages: refresh the public site payload without a
  // separate round-trip (same shape as GET /api/site).
  app.get('/api/admin/site', async (req) => {
    requireAdmin(req, ctx);
    return { site: getPublicSite(ctx.db, ctx.now().toISOString()) };
  });
}
