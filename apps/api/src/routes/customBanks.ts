import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../lib/context.ts';
import { AppError, ERROR_MESSAGES, appError, errorBody, errorBodyFromAppError } from '../lib/errors.ts';
import type { BankRow } from '../lib/rows.ts';
import { parsePositiveInt, parseWith } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import {
  addWordsToBank,
  createCustomBank,
  deleteCustomBank,
  deleteCustomWord,
  deleteCustomWordsBatch,
  exportCustomBank,
  findOwnedCustomBank,
  getCustomBankDetail,
  importWordsIntoBank,
  mapCustomBank,
  requeueCustomBankWords,
  updateCustomBank,
  updateCustomWord,
  MAX_BATCH_WORDS,
} from '../services/customBanks.ts';
import {
  ENRICHMENT_CONCURRENCY,
  EnrichmentQueue,
  resolveEnrichmentLookup,
} from '../services/enrichment.ts';

/**
 * Batch word adds and imports carry up to 2MB of text (which can grow when
 * JSON-escaped), so custom-bank routes get their own 8MB body limit. The
 * global Fastify limit is untouched.
 */
const CUSTOM_BANK_BODY_LIMIT = 8 * 1024 * 1024;

/**
 * Route-level error handler so bodies rejected for exceeding the body limit
 * still surface as IMPORT_TOO_LARGE (413) instead of the generic validation
 * error the global handler would produce. AppError/validation handling mirrors
 * the global error handler in app.ts.
 */
function routeErrorHandler(error: FastifyError, _request: FastifyRequest, reply: FastifyReply): void {
  if (error instanceof AppError) {
    reply.code(error.status).send(errorBodyFromAppError(error));
    return;
  }
  const statusCode = typeof error.statusCode === 'number' ? error.statusCode : 500;
  if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || statusCode === 413) {
    reply.code(413).send(errorBody('IMPORT_TOO_LARGE', ERROR_MESSAGES.IMPORT_TOO_LARGE ?? '导入内容过大'));
    return;
  }
  if (statusCode >= 400 && statusCode < 500) {
    const code = statusCode === 404 ? 'NOT_FOUND' : statusCode === 403 ? 'FORBIDDEN' : 'VALIDATION_ERROR';
    const message = code === 'NOT_FOUND' ? '资源不存在' : code === 'FORBIDDEN' ? '无权执行该操作' : '请求参数不合法';
    reply.code(statusCode).send(errorBody(code, message));
    return;
  }
  reply.code(500).send(errorBody('INTERNAL_ERROR', ERROR_MESSAGES.INTERNAL_ERROR ?? '服务器内部错误'));
}

const routeOptions = { bodyLimit: CUSTOM_BANK_BODY_LIMIT, errorHandler: routeErrorHandler };

const createBankSchema = z.object({
  title: z.string().trim().min(1, '标题不能为空').max(80, '标题最多 80 个字符'),
  description: z.string().trim().max(500, '描述最多 500 个字符').optional(),
}).strict();

const patchBankSchema = z.object({
  title: z.string().trim().min(1, '标题不能为空').max(80, '标题最多 80 个字符').optional(),
  description: z.string().trim().max(500, '描述最多 500 个字符').optional(),
}).strict();

const addWordsSchema = z.object({
  words: z.array(z.unknown()).max(MAX_BATCH_WORDS, `单次最多添加 ${MAX_BATCH_WORDS} 个单词`),
}).strict();

const patchWordSchema = z.object({
  headword: z.string().optional(),
  meaningZh: z.string().optional(),
  phoneticUs: z.string().nullable().optional(),
  phoneticUk: z.string().nullable().optional(),
  pos: z.string().nullable().optional(),
}).strict();

const batchDeleteSchema = z.object({
  wordIds: z.array(z.number().int().positive()).max(MAX_BATCH_WORDS, `单次最多删除 ${MAX_BATCH_WORDS} 个单词`),
}).strict();

const importSchema = z.object({
  format: z.enum(['json', 'csv', 'text']),
  content: z.string(),
}).strict();

function requireOwnedCustomBank(ctx: AppContext, userId: number, rawId: unknown): BankRow {
  let bankId: number;
  try {
    bankId = parsePositiveInt(rawId, 'id');
  } catch {
    throw appError(404, 'CUSTOM_BANK_NOT_FOUND');
  }
  const bank = findOwnedCustomBank(ctx.db, userId, bankId);
  if (!bank) throw appError(404, 'CUSTOM_BANK_NOT_FOUND');
  return bank;
}

function parseWordId(rawId: unknown): number {
  try {
    return parsePositiveInt(rawId, 'wordId');
  } catch {
    throw appError(404, 'WORD_NOT_FOUND');
  }
}

function parseListQuery(query: unknown): { q: string; limit: number; offset: number } {
  const obj = (query ?? {}) as Record<string, unknown>;
  const q = typeof obj.q === 'string' ? obj.q.trim() : '';
  let limit = 100;
  const rawLimit = obj.limit;
  if (rawLimit !== undefined && rawLimit !== '') {
    const text = Array.isArray(rawLimit) ? rawLimit[0] : rawLimit;
    const n = typeof text === 'string' ? Number(text) : NaN;
    if (!Number.isInteger(n) || n < 1) {
      throw appError(400, 'VALIDATION_ERROR', '请求参数不合法', { field: 'limit' });
    }
    limit = Math.min(n, 500);
  }
  let offset = 0;
  const rawOffset = obj.offset;
  if (rawOffset !== undefined && rawOffset !== '') {
    const text = Array.isArray(rawOffset) ? rawOffset[0] : rawOffset;
    const n = typeof text === 'string' ? Number(text) : NaN;
    if (!Number.isInteger(n) || n < 0) {
      throw appError(400, 'VALIDATION_ERROR', '请求参数不合法', { field: 'offset' });
    }
    offset = n;
  }
  return { q, limit, offset };
}

export function registerCustomBankRoutes(app: FastifyInstance, ctx: AppContext): void {
  const queue = new EnrichmentQueue({
    db: ctx.db,
    now: ctx.now,
    lookup: resolveEnrichmentLookup(ctx.db, ctx.now),
    concurrency: ENRICHMENT_CONCURRENCY,
  });
  app.addHook('onClose', async () => {
    queue.stop();
  });
  // Re-enqueue words left pending by a previous process.
  queue.enqueuePending();

  app.post('/api/custom-banks', routeOptions, async (req) => {
    const user = requireUser(req, ctx);
    const body = parseWith(createBankSchema, req.body);
    const bank = createCustomBank(
      ctx.db,
      user.id,
      { title: body.title, description: body.description ?? '' },
      ctx.now().toISOString(),
    );
    return { bank: mapCustomBank(ctx.db, bank) };
  });

  app.get('/api/custom-banks/:id', async (req) => {
    const user = requireUser(req, ctx);
    const params = req.params as { id?: unknown };
    const bank = requireOwnedCustomBank(ctx, user.id, params.id);
    const query = parseListQuery(req.query);
    return getCustomBankDetail(ctx.db, bank, query);
  });

  app.patch('/api/custom-banks/:id', routeOptions, async (req) => {
    const user = requireUser(req, ctx);
    const params = req.params as { id?: unknown };
    const bank = requireOwnedCustomBank(ctx, user.id, params.id);
    const body = parseWith(patchBankSchema, req.body ?? {});
    const updated = updateCustomBank(ctx.db, bank.id, body);
    return { bank: mapCustomBank(ctx.db, updated) };
  });

  app.delete('/api/custom-banks/:id', async (req) => {
    const user = requireUser(req, ctx);
    const params = req.params as { id?: unknown };
    const bank = requireOwnedCustomBank(ctx, user.id, params.id);
    return deleteCustomBank(ctx.db, user.id, bank, ctx.now().toISOString());
  });

  app.post('/api/custom-banks/:id/words', routeOptions, async (req) => {
    const user = requireUser(req, ctx);
    const params = req.params as { id?: unknown };
    const bank = requireOwnedCustomBank(ctx, user.id, params.id);
    const body = parseWith(addWordsSchema, req.body);
    const result = addWordsToBank(ctx.db, bank.id, body.words, ctx.now().toISOString());
    if (result.pendingIds.length > 0) queue.enqueue(result.pendingIds);
    return {
      added: result.added,
      skipped: result.skipped,
      invalid: result.invalid,
      pendingEnrichment: result.pendingEnrichment,
    };
  });

  app.patch('/api/custom-banks/:id/words/:wordId', routeOptions, async (req) => {
    const user = requireUser(req, ctx);
    const params = req.params as { id?: unknown; wordId?: unknown };
    const bank = requireOwnedCustomBank(ctx, user.id, params.id);
    const wordId = parseWordId(params.wordId);
    const body = parseWith(patchWordSchema, req.body ?? {});
    const result = updateCustomWord(ctx.db, bank, wordId, body, ctx.now().toISOString());
    if (result.requeue) queue.enqueue([wordId]);
    return { word: result.word };
  });

  app.delete('/api/custom-banks/:id/words/:wordId', async (req) => {
    const user = requireUser(req, ctx);
    const params = req.params as { id?: unknown; wordId?: unknown };
    const bank = requireOwnedCustomBank(ctx, user.id, params.id);
    const wordId = parseWordId(params.wordId);
    return deleteCustomWord(ctx.db, bank, wordId);
  });

  app.post('/api/custom-banks/:id/words/batch-delete', routeOptions, async (req) => {
    const user = requireUser(req, ctx);
    const params = req.params as { id?: unknown };
    const bank = requireOwnedCustomBank(ctx, user.id, params.id);
    const body = parseWith(batchDeleteSchema, req.body);
    return deleteCustomWordsBatch(ctx.db, bank, body.wordIds);
  });

  app.post('/api/custom-banks/:id/import', routeOptions, async (req) => {
    const user = requireUser(req, ctx);
    const params = req.params as { id?: unknown };
    const bank = requireOwnedCustomBank(ctx, user.id, params.id);
    const body = parseWith(importSchema, req.body);
    const result = importWordsIntoBank(
      ctx.db,
      bank.id,
      body.format,
      body.content,
      ctx.now().toISOString(),
    );
    if (result.pendingIds.length > 0) queue.enqueue(result.pendingIds);
    return {
      added: result.added,
      skipped: result.skipped,
      invalid: result.invalid,
      pendingEnrichment: result.pendingEnrichment,
      total: result.total,
    };
  });

  app.get('/api/custom-banks/:id/export', async (req, reply) => {
    const user = requireUser(req, ctx);
    const params = req.params as { id?: unknown };
    const bank = requireOwnedCustomBank(ctx, user.id, params.id);
    const rawFormat = (req.query as Record<string, unknown> | undefined)?.format;
    const format = rawFormat === undefined || rawFormat === '' ? 'json' : rawFormat;
    if (format !== 'json' && format !== 'csv') {
      throw appError(400, 'VALIDATION_ERROR', '请求参数不合法', { field: 'format' });
    }
    const file = exportCustomBank(ctx.db, bank, format, ctx.now().toISOString());
    reply.header('Content-Disposition', `attachment; filename="${file.filename}"`);
    reply.header('Cache-Control', 'no-store');
    return reply.type(file.contentType).send(file.body);
  });

  app.post('/api/custom-banks/:id/enrich', routeOptions, async (req) => {
    const user = requireUser(req, ctx);
    const params = req.params as { id?: unknown };
    const bank = requireOwnedCustomBank(ctx, user.id, params.id);
    const { queued, ids } = requeueCustomBankWords(ctx.db, bank.id);
    if (ids.length > 0) queue.enqueue(ids);
    return { queued };
  });
}
