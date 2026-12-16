import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../lib/context.ts';
import { appError } from '../lib/errors.ts';
import { parsePositiveInt } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import { getHomeData } from '../services/home.ts';

export function registerBankRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/banks/:bankId/home', async (req) => {
    const user = requireUser(req, ctx);
    let bankId: number;
    try {
      bankId = parsePositiveInt((req.params as { bankId?: unknown }).bankId, 'bankId');
    } catch {
      throw appError(404, 'NOT_FOUND', '词库不存在');
    }
    return getHomeData(ctx.db, user, bankId, ctx.now());
  });
}
