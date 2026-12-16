import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../lib/context.ts';

export function registerHealthRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/health', async () => {
    ctx.db.prepare('SELECT 1 AS one').get();
    return { ok: true };
  });
}
