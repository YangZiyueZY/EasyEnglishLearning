import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { config } from './config.ts';
import { initDb, type DB } from './db/client.ts';
import type { AppContext } from './lib/context.ts';
import { AppError, ERROR_MESSAGES, errorBody, errorBodyFromAppError } from './lib/errors.ts';
import { registerAuthRoutes } from './routes/auth.ts';
import { registerSettingsRoutes } from './routes/settings.ts';
import { registerBankRoutes } from './routes/banks.ts';
import { registerAntiRoutes } from './routes/anti.ts';
import { registerSessionRoutes } from './routes/sessions.ts';
import { registerDictionaryRoutes } from './routes/dictionary.ts';
import { registerPrintRoutes } from './routes/print.ts';
import { registerHealthRoutes } from './routes/health.ts';
import { registerWordbookRoutes } from './routes/wordbooks.ts';
import { registerCustomBankRoutes } from './routes/customBanks.ts';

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

  const distDir = config.webDistDir;
  let hasDist = false;
  try {
    hasDist = fs.existsSync(path.join(distDir, 'index.html'));
  } catch {
    hasDist = false;
  }
  if (hasDist) {
    await app.register(fastifyStatic, { root: distDir, prefix: '/', index: ['index.html'] });
  }

  registerHealthRoutes(app, ctx);
  registerAuthRoutes(app, ctx);
  registerSettingsRoutes(app, ctx);
  registerBankRoutes(app, ctx);
  registerAntiRoutes(app, ctx);
  registerSessionRoutes(app, ctx);
  registerDictionaryRoutes(app, ctx);
  registerPrintRoutes(app, ctx);
  registerWordbookRoutes(app, ctx);
  registerCustomBankRoutes(app, ctx);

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
