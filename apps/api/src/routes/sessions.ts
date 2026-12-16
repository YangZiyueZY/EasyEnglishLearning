import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../lib/context.ts';
import { appError } from '../lib/errors.ts';
import { parsePositiveInt, parseWith } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import { getBank } from '../services/users.ts';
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

function sessionIdOf(req: FastifyRequest): number {
  try {
    return parsePositiveInt((req.params as { id?: unknown }).id, 'id');
  } catch {
    throw appError(404, 'NOT_FOUND', '会话不存在');
  }
}

export function registerSessionRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.post('/api/sessions', async (req) => {
    const user = requireUser(req, ctx);
    const body = parseWith(createSessionSchema, req.body);
    if (!getBank(ctx.db, body.bankId)) throw appError(404, 'NOT_FOUND', '词库不存在');
    return createSession(ctx.db, user, body.bankId, body.kind, ctx.now());
  });

  app.get('/api/sessions/:id', async (req, reply) => {
    const user = requireUser(req, ctx);
    const sessionId = sessionIdOf(req);
    reply.header('Cache-Control', 'no-store');
    return readSession(ctx.db, user, sessionId, ctx.now());
  });

  app.post('/api/sessions/:id/screen', async (req) => {
    const user = requireUser(req, ctx);
    const sessionId = sessionIdOf(req);
    const body = parseWith(screenSchema, req.body);
    return screenWord(ctx.db, user, sessionId, body.wordId, body.decision, ctx.now());
  });

  app.post('/api/sessions/:id/screen/undo', async (req) => {
    const user = requireUser(req, ctx);
    const sessionId = sessionIdOf(req);
    return undoLastScreenStep(ctx.db, user, sessionId, ctx.now());
  });

  app.post('/api/sessions/:id/start-recognize', async (req) => {
    const user = requireUser(req, ctx);
    const sessionId = sessionIdOf(req);
    return startRecognize(ctx.db, user, sessionId, ctx.now());
  });

  app.post('/api/sessions/:id/heard', async (req) => {
    const user = requireUser(req, ctx);
    const sessionId = sessionIdOf(req);
    const body = parseWith(heardSchema, req.body);
    return markHeard(ctx.db, user, sessionId, body.wordId, ctx.now());
  });

  app.post('/api/sessions/:id/start-test', async (req) => {
    const user = requireUser(req, ctx);
    const sessionId = sessionIdOf(req);
    return startTest(ctx.db, user, sessionId, ctx.now());
  });

  app.post('/api/sessions/:id/answer', async (req) => {
    const user = requireUser(req, ctx);
    const sessionId = sessionIdOf(req);
    const body = parseWith(answerSchema, req.body);
    return answerWord(ctx.db, user, sessionId, body.wordId, body.result, ctx.now());
  });

  app.post('/api/sessions/:id/complete', async (req) => {
    const user = requireUser(req, ctx);
    const sessionId = sessionIdOf(req);
    return completeSession(ctx.db, user, sessionId, ctx.now());
  });
}
