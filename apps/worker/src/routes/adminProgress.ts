import { z } from 'zod';
import type { App, AppEnv } from '../hono.ts';
import type { Context } from 'hono';
import { requireAdmin } from '../auth/guard.ts';
import { appError } from '../errors.ts';
import { parseOptionalPositiveInt, parsePositiveInt, parseWith } from '../lib/validate.ts';
import type { WordStatus } from '../types.ts';
import {
  ADMIN_PROGRESS_STATUSES,
  PROGRESS_WORD_NOT_FOUND_MESSAGE,
  addAdminProgressWords,
  deleteAdminProgressWord,
  getAdminProgress,
  getAdminProgressCandidates,
} from '../services/adminProgress.ts';

const STATUS_SET: ReadonlySet<string> = new Set(ADMIN_PROGRESS_STATUSES);

const addProgressWordsSchema = z.object({
  bankId: z.number().int().positive(),
  wordIds: z.array(z.number().int().positive()).min(1).max(100),
  status: z.literal('known'),
}).strict();

function parseProgressUserId(raw: unknown): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw appError(404, 'USER_NOT_FOUND');
  return id;
}

function parseProgressWordId(raw: unknown): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw appError(404, 'PROGRESS_WORD_NOT_FOUND', PROGRESS_WORD_NOT_FOUND_MESSAGE);
  }
  return id;
}

function parseOptionalBankId(c: Context<AppEnv>): number | null {
  return parseOptionalPositiveInt(c.req.query('bankId'), 'bankId') ?? null;
}

function parseRequiredBankId(c: Context<AppEnv>): number {
  const raw = c.req.query('bankId');
  if (raw === undefined || raw === '') throw appError(400, 'VALIDATION_ERROR', '请选择词库');
  return parsePositiveInt(raw, 'bankId');
}

function parseStatusQuery(c: Context<AppEnv>): WordStatus | '' {
  const raw = c.req.query('status');
  if (raw === undefined || raw === '') return '';
  if (!STATUS_SET.has(raw)) {
    throw appError(400, 'VALIDATION_ERROR', '状态筛选参数不合法');
  }
  return raw as WordStatus;
}

function parseQ(c: Context<AppEnv>): string {
  const raw = c.req.query('q');
  return typeof raw === 'string' ? raw.slice(0, 80) : '';
}

function optionalQueryInt(raw: string | undefined, field: string, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  return parsePositiveInt(raw, field);
}

export function registerAdminProgressRoutes(app: App): void {
  app.get('/api/admin/users/:id/progress', async (c) => {
    await requireAdmin(c);
    const ctx = c.get('ctx');
    const userId = parseProgressUserId(c.req.param('id'));
    const bankId = parseOptionalBankId(c);
    const status = parseStatusQuery(c);
    const q = parseQ(c);
    const page = optionalQueryInt(c.req.query('page'), 'page', 1);
    const limit = optionalQueryInt(c.req.query('limit'), 'limit', 20);
    return c.json(await getAdminProgress(ctx.primaryDb(), userId, { bankId, status, q, page, limit }));
  });

  app.get('/api/admin/users/:id/progress/candidates', async (c) => {
    await requireAdmin(c);
    const ctx = c.get('ctx');
    const userId = parseProgressUserId(c.req.param('id'));
    const bankId = parseRequiredBankId(c);
    const q = parseQ(c);
    const page = optionalQueryInt(c.req.query('page'), 'page', 1);
    const limit = optionalQueryInt(c.req.query('limit'), 'limit', 20);
    return c.json(await getAdminProgressCandidates(ctx.primaryDb(), userId, { bankId, q, page, limit }));
  });

  app.post('/api/admin/users/:id/progress/words', async (c) => {
    await requireAdmin(c);
    const ctx = c.get('ctx');
    const userId = parseProgressUserId(c.req.param('id'));
    const body = parseWith(addProgressWordsSchema, await c.req.json());
    const result = await addAdminProgressWords(ctx.writeDb(), userId, body, ctx.nowIso);
    return c.json(result);
  });

  app.delete('/api/admin/users/:id/progress/words/:wordId', async (c) => {
    await requireAdmin(c);
    const ctx = c.get('ctx');
    const userId = parseProgressUserId(c.req.param('id'));
    const wordId = parseProgressWordId(c.req.param('wordId'));
    const result = await deleteAdminProgressWord(ctx.writeDb(), userId, wordId);
    return c.json(result);
  });
}
