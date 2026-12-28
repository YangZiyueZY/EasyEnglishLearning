import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyCompress from '@fastify/compress';
import fastifyStatic from '@fastify/static';
import { config } from './config.ts';
import { initDb, type DB } from './db/client.ts';
import type { AppContext } from './lib/context.ts';
import { AppError, ERROR_MESSAGES, errorBody, errorBodyFromAppError } from './lib/errors.ts';
import { registerAuthRoutes } from './routes/auth.ts';
import { registerSettingsRoutes } from './routes/settings.ts';
import { registerFontRoutes } from './routes/fonts.ts';
import { registerWordRoutes } from './routes/words.ts';
import { registerAiStudyRoutes } from './routes/aiStudy.ts';
import { registerBankRoutes } from './routes/banks.ts';
import { registerAntiRoutes } from './routes/anti.ts';
import { registerSessionRoutes } from './routes/sessions.ts';
import { registerDictionaryRoutes } from './routes/dictionary.ts';
import { registerPrintRoutes } from './routes/print.ts';
import { registerHealthRoutes } from './routes/health.ts';
import { registerSiteRoutes } from './routes/site.ts';
import { registerAdminRoutes } from './routes/admin.ts';
import { registerWordbookRoutes } from './routes/wordbooks.ts';
import { registerCustomBankRoutes } from './routes/customBanks.ts';
import { registerAiRoutes } from './routes/ai.ts';
import { registerAdminProgressRoutes } from './routes/adminProgress.ts';
import { getSessionToken } from './auth/guard.ts';
import { findUserBySessionToken } from './auth/session.ts';
import { ensureSiteSettings } from './services/site.ts';
import { closePdfBrowser } from './pdf/render.ts';

export interface BuildAppOptions {
  db?: DB;
  now?: () => Date;
}

export async function buildApp(opts: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: !config.isTest });
  const ownsDb = opts.db === undefined;
  const db = opts.db ?? initDb();
  const ctx: AppContext = { db, now: opts.now ?? (() => new Date()) };

  // CSRF protection: every mutating request must carry the custom header.
  app.addHook('onRequest', async (request, reply) => {
    const method = request.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
    const header = request.headers['x-requested-with'];
    const value = Array.isArray(header) ? header[0] : header;
    if (typeof value !== 'string' || value.trim().toLowerCase() !== 'easily-english') {
      return reply.code(403).send(errorBody('CSRF_HEADER_MISSING', ERROR_MESSAGES.CSRF_HEADER_MISSING ?? '缺少必要的请求头'));
    }
  });

  await app.register(cookie);

  // Global compression (Brotli first, then gzip). Registered at the root scope
  // before @fastify/static and route handlers so static assets and JSON share it.
  await app.register(fastifyCompress, {
    threshold: 1024,
    encodings: ['br', 'gzip'],
  });

  // Maintenance mode: non-admin users are locked out of every API except the
  // public site payload, health, logout, normal login (handler rejects
  // non-admin while maintaining) and the /api/admin/* surface.
  app.addHook('onRequest', async (request, reply) => {
    const method = request.method.toUpperCase();
    if (method === 'OPTIONS' || !request.url.startsWith('/api/')) return;
    const pathOnly = request.url.split('?')[0] ?? '';
    const allowedDuringMaintenance = pathOnly === '/api/health'
      || pathOnly === '/api/site'
      || pathOnly === '/api/auth/login'
      || pathOnly === '/api/auth/logout'
      || pathOnly.startsWith('/api/admin/');
    if (allowedDuringMaintenance) return;
    const nowIso = ctx.now().toISOString();
    if (!ensureSiteSettings(db, nowIso).maintenanceMode) return;
    const token = getSessionToken(request);
    if (token) {
      const user = findUserBySessionToken(db, token, nowIso);
      if (user && user.role === 'admin' && !user.disabled_at) return;
    }
    return reply.code(503).send(errorBody('MAINTENANCE_MODE', ERROR_MESSAGES.MAINTENANCE_MODE ?? '站点正在维护中，请稍后再试'));
  });

  // Site feature switch: disabling custom wordbooks blocks their management API.
  app.addHook('preHandler', async (request, reply) => {
    const method = request.method.toUpperCase();
    if (method === 'OPTIONS') return;
    const pathOnly = request.url.split('?')[0] ?? '';
    if (!pathOnly.startsWith('/api/custom-banks')) return;
    if (ensureSiteSettings(db, ctx.now().toISOString()).customBanksEnabled) return;
    return reply.code(403).send(errorBody('FEATURE_DISABLED', ERROR_MESSAGES.FEATURE_DISABLED ?? '该功能已关闭'));
  });

  const distDir = config.webDistDir;
  let hasDist = false;
  try {
    hasDist = fs.existsSync(path.join(distDir, 'index.html'));
  } catch {
    hasDist = false;
  }
  if (hasDist) {
    await app.register(fastifyStatic, {
      root: distDir,
      prefix: '/',
      index: ['index.html'],
      // We set Cache-Control per file below; disabling the plugin default
      // prevents it from overwriting our immutable headers after setHeaders().
      cacheControl: false,
      // Vite emits content-hashed files under /assets; let LAN clients keep
      // them instead of revalidating on every navigation. HTML must always
      // revalidate so a new build is picked up.
      setHeaders(res, filePath) {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        res.setHeader('X-Frame-Options', 'DENY');
        const normalized = filePath.split(path.sep).join('/');
        if (normalized.includes('/assets/')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (normalized.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
        }
      },
    });
  }

  registerHealthRoutes(app, ctx);
  registerSiteRoutes(app, ctx);
  registerAuthRoutes(app, ctx);
  registerAdminRoutes(app, ctx);
  registerSettingsRoutes(app, ctx);
  registerFontRoutes(app, ctx);
  registerWordRoutes(app, ctx);
  registerAiStudyRoutes(app, ctx);
  registerBankRoutes(app, ctx);
  registerAntiRoutes(app, ctx);
  registerSessionRoutes(app, ctx);
  registerDictionaryRoutes(app, ctx);
  registerPrintRoutes(app, ctx);
  registerWordbookRoutes(app, ctx);
  registerCustomBankRoutes(app, ctx);
  registerAiRoutes(app, ctx);
  registerAdminProgressRoutes(app, ctx);

  app.setNotFoundHandler((request, reply) => {
    const pathOnly = (request.url.split('?')[0] ?? '');
    if (pathOnly === '/api' || pathOnly.startsWith('/api/')) {
      return reply.code(404).send(errorBody('NOT_FOUND', '接口不存在'));
    }
    if (hasDist && (request.method === 'GET' || request.method === 'HEAD')) {
      return reply.code(200).type('text/html; charset=utf-8').sendFile('index.html');
    }
    return reply.code(404).send(errorBody('NOT_FOUND', '资源不存在'));
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.status).send(errorBodyFromAppError(error));
    }
    const statusCode = typeof (error as { statusCode?: unknown }).statusCode === 'number'
      ? (error as { statusCode: number }).statusCode
      : 500;
    if (statusCode >= 400 && statusCode < 500) {
      const code = statusCode === 404 ? 'NOT_FOUND' : statusCode === 403 ? 'FORBIDDEN' : 'VALIDATION_ERROR';
      const message = code === 'NOT_FOUND' ? '资源不存在' : code === 'FORBIDDEN' ? '无权执行该操作' : '请求参数不合法';
      return reply.code(statusCode).send(errorBody(code, message));
    }
    request.log.error({ err: error }, 'unhandled error');
    return reply.code(500).send(errorBody('INTERNAL_ERROR', ERROR_MESSAGES.INTERNAL_ERROR ?? '服务器内部错误'));
  });

  app.addHook('onClose', async () => {
    await closePdfBrowser();
    if (ownsDb) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  });

  return app;
}
