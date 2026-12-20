import type { Context } from 'hono';
import { z } from 'zod';
import type { App, AppEnv } from '../hono.ts';
import { appError } from '../errors.ts';
import { parsePositiveInt, parseWith } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import type { BankRow } from '../types.ts';
import {
  addWordsToBank,
  createCustomBank,
  deleteCustomBank,
  deleteCustomWord,
  deleteCustomWordsBatch,
  exportCustomBank,
  getCustomBankDetail,
  importWordsIntoBank,
  mapCustomBank,
  MAX_BATCH_WORDS,
  requeueCustomBankWords,
  updateCustomBank,
  updateCustomWord,
} from '../services/customBanks.ts';
import { dispatchEnrichment } from '../services/enrichment.ts';

/**
 * Batch word adds and imports carry up to 2MB of text (which can grow when
 * JSON-escaped), so custom-bank routes get their own 8MB body limit. Hono has
 * no built-in JSON body limit, so the limit is enforced while reading the raw
 * body; oversized bodies surface as IMPORT_TOO_LARGE (413), matching the API.
 */
const CUSTOM_BANK_BODY_LIMIT = 8 * 1024 * 1024;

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

async function readJsonBody(c: Context<AppEnv>): Promise<unknown> {
  const declared = Number(c.req.header('content-length') ?? '');
  if (Number.isFinite(declared) && declared > CUSTOM_BANK_BODY_LIMIT) {
    throw appError(413, 'IMPORT_TOO_LARGE');
  }
  const raw = await c.req.text();
  if (new TextEncoder().encode(raw).byteLength > CUSTOM_BANK_BODY_LIMIT) {
    throw appError(413, 'IMPORT_TOO_LARGE');
  }
  if (raw.trim() === '') return undefined;
  // Malformed JSON throws SyntaxError, which app.onError maps to 400 VALIDATION_ERROR.
  return JSON.parse(raw);
}

function parseListQuery(c: Context<AppEnv>): { q: string; limit: number; offset: number } {
  const qRaw = c.req.query('q');
  const q = typeof qRaw === 'string' ? qRaw.trim().slice(0, 80) : '';
  let limit = 100;
  const rawLimit = c.req.query('limit');
  if (rawLimit !== undefined && rawLimit !== '') {
    const n = Number(rawLimit);
    if (!Number.isSafeInteger(n) || n < 1) {
      throw appError(400, 'VALIDATION_ERROR', '请求参数不合法', { field: 'limit' });
    }
    limit = Math.min(n, 500);
  }
  let offset = 0;
  const rawOffset = c.req.query('offset');
  if (rawOffset !== undefined && rawOffset !== '') {
    const n = Number(rawOffset);
    if (!Number.isSafeInteger(n) || n < 0 || n > 1_000_000_000) {
      throw appError(400, 'VALIDATION_ERROR', '请求参数不合法', { field: 'offset' });
    }
    offset = n;
  }
  return { q, limit, offset };
}

function parseWordId(raw: unknown): number {
  try {
    return parsePositiveInt(raw, 'wordId');
  } catch {
    throw appError(404, 'WORD_NOT_FOUND');
  }
}

/**
 * Security decision: read the primary to check that the custom bank belongs
 * to the requesting user. Official banks and other users' banks are both
 * reported as CUSTOM_BANK_NOT_FOUND so their existence is not leaked.
 */
async function requireOwnedCustomBank(c: Context<AppEnv>, userId: number, rawId: unknown): Promise<BankRow> {
  let bankId: number;
  try {
    bankId = parsePositiveInt(rawId, 'id');
  } catch {
    throw appError(404, 'CUSTOM_BANK_NOT_FOUND');
  }
  const bank = await c.get('ctx').primaryFirst<BankRow>(
    "SELECT * FROM banks WHERE id = ? AND kind = 'custom' AND owner_user_id = ?",
    [bankId, userId],
  );
  if (!bank) throw appError(404, 'CUSTOM_BANK_NOT_FOUND');
  return bank;
}

async function enqueueEnrichment(c: Context<AppEnv>, bankId: number, wordIds: number[]): Promise<void> {
  if (wordIds.length === 0) return;
  const ctx = c.get('ctx');
  let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  try {
    const executionCtx = c.executionCtx;
    waitUntil = (promise) => executionCtx.waitUntil(promise);
  } catch {
    waitUntil = undefined;
  }
  // Queue send failures are logged inside dispatchEnrichment and never fail the
  // request; the inline fallback runs through waitUntil without blocking.
  await dispatchEnrichment(c.env, bankId, wordIds, { now: ctx.now, waitUntil });
}

export function registerCustomBankRoutes(app: App): void {
  app.post('/api/custom-banks', async (c) => {
    const user = await requireUser(c);
    const body = parseWith(createBankSchema, await readJsonBody(c));
    const ctx = c.get('ctx');
    const writeDb = ctx.writeDb();
    const bank = await createCustomBank(
      writeDb,
      user.id,
      { title: body.title, description: body.description ?? '' },
      ctx.nowIso,
    );
    return c.json({ bank: await mapCustomBank(writeDb, bank) });
  });

  app.get('/api/custom-banks/:id', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const bank = await requireOwnedCustomBank(c, user.id, c.req.param('id'));
    const query = parseListQuery(c);
    return c.json(await getCustomBankDetail(ctx.readDb(), bank, query));
  });

  app.patch('/api/custom-banks/:id', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const bank = await requireOwnedCustomBank(c, user.id, c.req.param('id'));
    const body = parseWith(patchBankSchema, (await readJsonBody(c)) ?? {});
    const writeDb = ctx.writeDb();
    const updated = await updateCustomBank(writeDb, bank.id, body);
    return c.json({ bank: await mapCustomBank(writeDb, updated) });
  });

  app.delete('/api/custom-banks/:id', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const bank = await requireOwnedCustomBank(c, user.id, c.req.param('id'));
    return c.json(await deleteCustomBank(ctx.writeDb(), user.id, bank, ctx.nowIso));
  });

  app.post('/api/custom-banks/:id/words', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const bank = await requireOwnedCustomBank(c, user.id, c.req.param('id'));
    const body = parseWith(addWordsSchema, await readJsonBody(c));
    const writeDb = ctx.writeDb();
    const result = await addWordsToBank(writeDb, bank.id, body.words, ctx.nowIso);
    await enqueueEnrichment(c, bank.id, result.pendingIds);
    return c.json({
      added: result.added,
      skipped: result.skipped,
      invalid: result.invalid,
      pendingEnrichment: result.pendingEnrichment,
    });
  });

  app.patch('/api/custom-banks/:id/words/:wordId', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const bank = await requireOwnedCustomBank(c, user.id, c.req.param('id'));
    const wordId = parseWordId(c.req.param('wordId'));
    const body = parseWith(patchWordSchema, (await readJsonBody(c)) ?? {});
    const writeDb = ctx.writeDb();
    const result = await updateCustomWord(writeDb, bank, wordId, body, ctx.nowIso);
    if (result.requeue) await enqueueEnrichment(c, bank.id, [wordId]);
    return c.json({ word: result.word });
  });

  app.delete('/api/custom-banks/:id/words/:wordId', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const bank = await requireOwnedCustomBank(c, user.id, c.req.param('id'));
    const wordId = parseWordId(c.req.param('wordId'));
    return c.json(await deleteCustomWord(ctx.writeDb(), bank, wordId));
  });

  app.post('/api/custom-banks/:id/words/batch-delete', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const bank = await requireOwnedCustomBank(c, user.id, c.req.param('id'));
    const body = parseWith(batchDeleteSchema, await readJsonBody(c));
    return c.json(await deleteCustomWordsBatch(ctx.writeDb(), bank, body.wordIds));
  });

  app.post('/api/custom-banks/:id/import', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const bank = await requireOwnedCustomBank(c, user.id, c.req.param('id'));
    const body = parseWith(importSchema, await readJsonBody(c));
    const writeDb = ctx.writeDb();
    const result = await importWordsIntoBank(writeDb, bank.id, body.format, body.content, ctx.nowIso);
    await enqueueEnrichment(c, bank.id, result.pendingIds);
    return c.json({
      added: result.added,
      skipped: result.skipped,
      invalid: result.invalid,
      pendingEnrichment: result.pendingEnrichment,
      total: result.total,
    });
  });

  app.get('/api/custom-banks/:id/export', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const bank = await requireOwnedCustomBank(c, user.id, c.req.param('id'));
    const rawFormat = c.req.query('format');
    const format = rawFormat === undefined || rawFormat === '' ? 'json' : rawFormat;
    if (format !== 'json' && format !== 'csv') {
      throw appError(400, 'VALIDATION_ERROR', '请求参数不合法', { field: 'format' });
    }
    const file = await exportCustomBank(ctx.readDb(), bank, format, ctx.nowIso);
    return c.body(file.body, 200, {
      'Content-Type': file.contentType,
      'Content-Disposition': `attachment; filename="${file.filename}"`,
      'Cache-Control': 'no-store',
    });
  });

  app.post('/api/custom-banks/:id/enrich', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const bank = await requireOwnedCustomBank(c, user.id, c.req.param('id'));
    const { queued, ids } = await requeueCustomBankWords(ctx.writeDb(), bank.id);
    if (ids.length > 0) await enqueueEnrichment(c, bank.id, ids);
    return c.json({ queued });
  });
}
