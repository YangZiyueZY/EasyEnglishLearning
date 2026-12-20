import type { Context } from 'hono';
import { z } from 'zod';
import type { App, AppEnv } from '../hono.ts';
import { AppError, appError } from '../errors.ts';
import { parsePositiveInt, parseWith } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import {
  answerWord, completeSession, createSession, markHeard, readSession, screenWord, startRecognize, startTest, undoLastScreenStep,
} from '../services/sessions.ts';

const createSessionSchema = z.object({
  kind: z.enum(['learn', 'review', 'anti']),
  bankId: z.number().int().positive(),
}).strict();

const screenSchema = z.object({
  wordId: z.number().int().positive(),
  decision: z.enum(['known', 'unknown']),
}).strict();

const heardSchema = z.object({
  wordId: z.number().int().positive(),
}).strict();

const answerSchema = z.object({
  wordId: z.number().int().positive(),
  result: z.enum(['known', 'forgot']),
}).strict();

async function readJsonBody(c: Context<AppEnv>): Promise<unknown> {
  const text = await c.req.text();
  if (text.trim() === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError(400, 'VALIDATION_ERROR', '请求参数不合法');
  }
}

function sessionIdOf(c: Context<AppEnv>): number {
  try {
    return parsePositiveInt(c.req.param('id'), 'id');
  } catch {
    throw appError(404, 'NOT_FOUND', '会话不存在');
  }
}

export function registerSessionRoutes(app: App): void {
  app.post('/api/sessions', async (c) => {
    const user = await requireUser(c);
    const body = parseWith(createSessionSchema, await readJsonBody(c));
    const ctx = c.get('ctx');
    return c.json(await createSession(ctx.writeDb(), user, body.bankId, body.kind, ctx.now()));
  });

  app.get('/api/sessions/:id', async (c) => {
    const user = await requireUser(c);
    const sessionId = sessionIdOf(c);
    c.header('Cache-Control', 'no-store');
    const ctx = c.get('ctx');
    // Has lazy writes (review top-up, cross-day anti expiry): always primary.
    return c.json(await readSession(ctx.writeDb(), user, sessionId, ctx.now()));
  });

  app.post('/api/sessions/:id/screen', async (c) => {
    const user = await requireUser(c);
    const sessionId = sessionIdOf(c);
    const body = parseWith(screenSchema, await readJsonBody(c));
    const ctx = c.get('ctx');
    return c.json(await screenWord(ctx.writeDb(), user, sessionId, body.wordId, body.decision, ctx.now()));
  });

  app.post('/api/sessions/:id/screen/undo', async (c) => {
    const user = await requireUser(c);
    const sessionId = sessionIdOf(c);
    const ctx = c.get('ctx');
    return c.json(await undoLastScreenStep(ctx.writeDb(), user, sessionId, ctx.now()));
  });

  app.post('/api/sessions/:id/start-recognize', async (c) => {
    const user = await requireUser(c);
    const sessionId = sessionIdOf(c);
    const ctx = c.get('ctx');
    return c.json(await startRecognize(ctx.writeDb(), user, sessionId, ctx.now()));
  });

  app.post('/api/sessions/:id/heard', async (c) => {
    const user = await requireUser(c);
    const sessionId = sessionIdOf(c);
    const body = parseWith(heardSchema, await readJsonBody(c));
    const ctx = c.get('ctx');
    return c.json(await markHeard(ctx.writeDb(), user, sessionId, body.wordId, ctx.now()));
  });

  app.post('/api/sessions/:id/start-test', async (c) => {
    const user = await requireUser(c);
    const sessionId = sessionIdOf(c);
    const ctx = c.get('ctx');
    return c.json(await startTest(ctx.writeDb(), user, sessionId, ctx.now()));
  });

  app.post('/api/sessions/:id/answer', async (c) => {
    const user = await requireUser(c);
    const sessionId = sessionIdOf(c);
    const body = parseWith(answerSchema, await readJsonBody(c));
    const ctx = c.get('ctx');
    return c.json(await answerWord(ctx.writeDb(), user, sessionId, body.wordId, body.result, ctx.now()));
  });

  app.post('/api/sessions/:id/complete', async (c) => {
    const user = await requireUser(c);
    const sessionId = sessionIdOf(c);
    const ctx = c.get('ctx');
    return c.json(await completeSession(ctx.writeDb(), user, sessionId, ctx.now()));
  });
}
