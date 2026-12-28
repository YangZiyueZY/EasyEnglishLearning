import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../lib/context.ts';
import { appError } from '../lib/errors.ts';
import { parsePositiveInt, parseWith } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import { listMarkedWords, setWordMark } from '../services/marks.ts';

const markBodySchema = z.object({ marked: z.boolean() }).strict();

export function registerWordRoutes(app: FastifyInstance, ctx: AppContext): void {
  // 重点单词列表：当前用户当前词库中已标重点、且已进入学习流程的词。
  app.get('/api/words/marked', async (req) => {
    const user = requireUser(req, ctx);
    const query = (req.query ?? {}) as { bankId?: unknown };
    const bankId = parsePositiveInt(query.bankId, 'bankId');
    return listMarkedWords(ctx.db, user, bankId);
  });

  app.put('/api/words/:wordId/mark', async (req) => {
    const user = requireUser(req, ctx);
    let wordId: number;
    try {
      wordId = parsePositiveInt((req.params as { wordId?: unknown }).wordId, 'wordId');
    } catch {
      throw appError(404, 'WORD_NOT_FOUND');
    }
    const body = parseWith(markBodySchema, req.body);
    return setWordMark(ctx.db, user, wordId, body.marked, ctx.now());
  });
}
