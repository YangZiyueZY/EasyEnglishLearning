import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../lib/context.ts';
import { requireAdmin } from '../auth/guard.ts';
import { appError } from '../lib/errors.ts';
import { parseOptionalPositiveInt, parsePositiveInt, parseWith } from '../lib/validate.ts';
import {
  addUserProgressWords, listProgressCandidates, listUserProgress, removeUserProgressWord,
} from '../services/adminProgress.ts';

const statusSchema = z.enum(['known', 'to_learn', 'learning', 'learned']);
const addWordsSchema = z.object({
  bankId: z.number().int().positive(),
  wordIds: z.array(z.number().int().positive()).min(1).max(100),
  status: z.literal('known'),
}).strict();

function userIdParam(value: unknown): number {
  const raw = Array.isArray(value) ? value[0] : value;
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw appError(404, 'USER_NOT_FOUND');
  return id;
}

function wordIdParam(value: unknown): number {
  const raw = Array.isArray(value) ? value[0] : value;
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw appError(404, 'PROGRESS_WORD_NOT_FOUND', '该用户的学习进度中没有这个单词');
  return id;
}

function optionalStatus(value: unknown): 'known' | 'to_learn' | 'learning' | 'learned' | '' {
  if (value === undefined || value === null || value === '') return '';
  const parsed = statusSchema.safeParse(value);
  if (!parsed.success) throw appError(400, 'VALIDATION_ERROR', '状态筛选参数不合法');
  return parsed.data;
}

function optionalQueryInt(value: unknown, field: string, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  return parsePositiveInt(value, field);
}

export function registerAdminProgressRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/admin/users/:id/progress', async (req) => {
    requireAdmin(req, ctx);
    const userId = userIdParam((req.params as { id?: string }).id);
    const query = req.query as Record<string, unknown>;
    return listUserProgress(ctx.db, userId, {
      bankId: parseOptionalPositiveInt(query.bankId, 'bankId'),
      status: optionalStatus(query.status),
      q: typeof query.q === 'string' ? query.q.slice(0, 80) : '',
      page: optionalQueryInt(query.page, 'page', 1),
      limit: optionalQueryInt(query.limit, 'limit', 20),
    });
  });

  app.get('/api/admin/users/:id/progress/candidates', async (req) => {
    requireAdmin(req, ctx);
    const userId = userIdParam((req.params as { id?: string }).id);
    const query = req.query as Record<string, unknown>;
    if (query.bankId === undefined || query.bankId === '') throw appError(400, 'VALIDATION_ERROR', '请选择词库');
    return listProgressCandidates(ctx.db, userId, {
      bankId: parsePositiveInt(query.bankId, 'bankId'),
      q: typeof query.q === 'string' ? query.q.slice(0, 80) : '',
      page: optionalQueryInt(query.page, 'page', 1),
      limit: optionalQueryInt(query.limit, 'limit', 20),
    });
  });

  app.post('/api/admin/users/:id/progress/words', async (req) => {
    requireAdmin(req, ctx);
    const userId = userIdParam((req.params as { id?: string }).id);
    const body = parseWith(addWordsSchema, req.body);
    return addUserProgressWords(ctx.db, userId, { bankId: body.bankId, wordIds: body.wordIds, status: body.status }, ctx.now().toISOString());
  });

  app.delete('/api/admin/users/:id/progress/words/:wordId', async (req) => {
    requireAdmin(req, ctx);
    const params = req.params as { id?: string; wordId?: string };
    return removeUserProgressWord(ctx.db, userIdParam(params.id), wordIdParam(params.wordId));
  });
}
