import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../lib/context.ts';
import { appError } from '../lib/errors.ts';
import { requireUser } from '../auth/guard.ts';
import { listWordbooks, selectWordbook } from '../services/wordbooks.ts';

export function registerWordbookRoutes(app: FastifyInstance, ctx: AppContext): void {
  // GET /api/wordbooks[?refresh=1]
  app.get('/api/wordbooks', async (req) => {
    const user = requireUser(req, ctx);
    const query = (req.query ?? {}) as Record<string, unknown>;
    const force = query.refresh === '1' || query.refresh === 'true';
    return listWordbooks(ctx.db, user, ctx.now(), force);
  });

  // POST /api/wordbooks/refresh - force a manifest refresh (falls back to cache/local).
  app.post('/api/wordbooks/refresh', async (req) => {
    const user = requireUser(req, ctx);
    return listWordbooks(ctx.db, user, ctx.now(), true);
  });

  // POST /api/wordbooks/catalog/:slug/select - ensure downloaded/imported, then select it.
  app.post('/api/wordbooks/catalog/:slug/select', async (req) => {
    const user = requireUser(req, ctx);
    const raw = (req.params as { slug?: unknown }).slug;
    const slug = typeof raw === 'string' ? raw.trim() : '';
    if (!slug) throw appError(404, 'WORD_BOOK_NOT_FOUND');
    return selectWordbook(ctx.db, user, slug, ctx.now());
  });
}
