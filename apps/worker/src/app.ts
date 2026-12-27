import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { App, AppEnv } from './hono.ts';
import { RequestContext } from './context.ts';
import { AppError, ERROR_MESSAGES, errorBody, errorBodyFromAppError } from './errors.ts';
import { optionalUser } from './auth/guard.ts';
import { registerHealthRoutes } from './routes/health.ts';
import { registerSiteRoutes } from './routes/site.ts';
import { registerAuthRoutes } from './routes/auth.ts';
import { registerAdminRoutes } from './routes/admin.ts';
import { registerAiRoutes } from './routes/ai.ts';
import { registerAdminProgressRoutes } from './routes/adminProgress.ts';
import { registerSettingsRoutes } from './routes/settings.ts';
import { registerBankRoutes } from './routes/banks.ts';
import { registerAntiRoutes } from './routes/anti.ts';
import { registerSessionRoutes } from './routes/sessions.ts';
import { registerDictionaryRoutes } from './routes/dictionary.ts';
import { registerPrintRoutes } from './routes/print.ts';
import { registerWordbookRoutes } from './routes/wordbooks.ts';
import { registerCustomBankRoutes } from './routes/customBanks.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

function allowedDuringMaintenance(pathname: string): boolean {
  return pathname === '/api/health'
    || pathname === '/api/site'
    || pathname === '/api/auth/login'
    || pathname === '/api/auth/logout'
    || pathname.startsWith('/api/admin/');
}

export const app: App = new Hono<AppEnv>();

const AUTH_BODY_LIMIT = 64 * 1024;
const DEFAULT_BODY_LIMIT = 1024 * 1024;
const CUSTOM_BANK_BODY_LIMIT = 8 * 1024 * 1024;

const authBodyLimit = bodyLimit({
  maxSize: AUTH_BODY_LIMIT,
  onError: (c) => c.json(errorBody('VALIDATION_ERROR', '请求体过大'), 413),
});
const defaultBodyLimit = bodyLimit({
  maxSize: DEFAULT_BODY_LIMIT,
  onError: (c) => c.json(errorBody('VALIDATION_ERROR', '请求体过大'), 413),
});
const customBankBodyLimit = bodyLimit({
  maxSize: CUSTOM_BANK_BODY_LIMIT,
  onError: (c) => c.json(errorBody('IMPORT_TOO_LARGE', '导入内容过大'), 413),
});

app.use('*', async (c, next) => {
  const ctx = new RequestContext(c.env, c.req.raw);
  c.set('ctx', ctx);
  const startedAt = Date.now();
  const method = c.req.method.toUpperCase();
  if (!SAFE_METHODS.has(method)) {
    const header = c.req.header('x-requested-with');
    if (typeof header !== 'string' || header.trim().toLowerCase() !== 'easily-english') {
      return c.json(errorBody('CSRF_HEADER_MISSING', ERROR_MESSAGES.CSRF_HEADER_MISSING ?? '缺少必要的请求头'), 403);
    }
  }

  if (method === 'OPTIONS' || !isApiPath(new URL(c.req.url).pathname)) {
    await next();
    return;
  }

  const pathname = new URL(c.req.url).pathname;
  const site = await ctx.siteSettings();
  if (site.maintenanceMode && !allowedDuringMaintenance(pathname)) {
    const user = await optionalUser(c);
    if (!user || user.role !== 'admin' || user.disabled_at) {
      return c.json(errorBody('MAINTENANCE_MODE', ERROR_MESSAGES.MAINTENANCE_MODE ?? '站点正在维护中，请稍后再试'), 503);
    }
  }

  if (pathname.startsWith('/api/custom-banks') && !site.customBanksEnabled) {
    return c.json(errorBody('FEATURE_DISABLED', ERROR_MESSAGES.FEATURE_DISABLED ?? '该功能已关闭'), 403);
  }

  await next();

  if (ctx.writeUsed) {
    const bookmark = ctx.writeDb().getBookmark();
    if (bookmark) c.header('X-EE-D1-Bookmark', bookmark);
  }

  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Request-Id', ctx.requestId);

  // Default-deny caching for authenticated/business API responses. Public
  // endpoints (/api/site, audio) opt in with their own Cache-Control header.
  if (c.res && !c.res.headers.has('cache-control')) {
    c.header('Cache-Control', 'private, no-store');
  }

  if (ctx.env.ENVIRONMENT !== 'test') {
    console.log(JSON.stringify({
      event: 'http_request',
      requestId: ctx.requestId,
      method,
      path: new URL(c.req.url).pathname,
      status: c.res?.status ?? 0,
      durationMs: Date.now() - startedAt,
    }));
  }
});

// Keep the historical request-body boundaries: auth endpoints only accept
// small JSON, business APIs keep the old Fastify 1 MiB default, and custom-bank
// import keeps its 8 MiB route body limit. Oversized chunked bodies are also
// bounded before JSON parsing, not only via Content-Length.
app.use('*', async (c, next) => {
  const method = c.req.method.toUpperCase();
  if (SAFE_METHODS.has(method)) return await next();
  const pathname = new URL(c.req.url).pathname;
  if (!isApiPath(pathname)) return await next();
  if (pathname.startsWith('/api/custom-banks')) return await customBankBodyLimit(c, next);
  if (pathname.startsWith('/api/auth/') || pathname === '/api/admin/login') return await authBodyLimit(c, next);
  // AI 识图路由在自身注册时设置 2 MiB 上限，需跳过全局 1 MiB 默认限制。
  if (pathname === '/api/ai/extract') return await next();
  return await defaultBodyLimit(c, next);
});

app.onError((error, c) => {
  if (error instanceof AppError) {
    return c.json(errorBodyFromAppError(error), error.status as ContentfulStatusCode);
  }
  if (error instanceof SyntaxError) {
    return c.json(errorBody('VALIDATION_ERROR', '请求参数不合法'), 400);
  }
  const ctx = c.get('ctx') as RequestContext | undefined;
  console.error('[worker] unhandled error', { requestId: ctx?.requestId, method: c.req.method, path: new URL(c.req.url).pathname }, error);
  return c.json(errorBody('INTERNAL_ERROR', ERROR_MESSAGES.INTERNAL_ERROR ?? '服务器内部错误'), 500);
});

registerHealthRoutes(app);
registerSiteRoutes(app);
registerAuthRoutes(app);
registerAdminRoutes(app);
registerAiRoutes(app);
registerAdminProgressRoutes(app);
registerSettingsRoutes(app);
registerBankRoutes(app);
registerAntiRoutes(app);
registerSessionRoutes(app);
registerDictionaryRoutes(app);
registerPrintRoutes(app);
registerWordbookRoutes(app);
registerCustomBankRoutes(app);

app.notFound((c) => {
  const pathname = new URL(c.req.url).pathname;
  if (isApiPath(pathname)) {
    return c.json(errorBody('NOT_FOUND', '接口不存在'), 404);
  }
  return c.json(errorBody('NOT_FOUND', '资源不存在'), 404);
});
