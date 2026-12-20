import type { App } from '../hono.ts';
import { appError } from '../errors.ts';
import { requireUser } from '../auth/guard.ts';
import { listWordbooks, refreshWordbooks, selectWordbook } from '../services/wordbooks.ts';

export function registerWordbookRoutes(app: App): void {
  // GET /api/wordbooks[?refresh=1] - read-only catalog + own custom banks.
  // ?refresh=1 re-reads the published R2 manifest for comparison only (no D1 writes).
  app.get('/api/wordbooks', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';
    c.header('Cache-Control', 'private, no-store');
    const data = await listWordbooks(ctx.env, ctx.readDb(), user, ctx.now(), refresh);
    return c.json(data);
  });

  // POST /api/wordbooks/refresh - light catalog calibration on the primary DB.
  // Does not download zips, import words or trigger Workflows.
  app.post('/api/wordbooks/refresh', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    c.header('Cache-Control', 'private, no-store');
    const data = await refreshWordbooks(ctx.env, ctx.writeDb(), user, ctx.now());
    return c.json(data);
  });

  // POST /api/wordbooks/catalog/:slug/select - pick an already imported bank;
  // older versions stay selectable while Cron finishes a newer import.
  app.post('/api/wordbooks/catalog/:slug/select', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const raw = c.req.param('slug');
    const slug = typeof raw === 'string' ? raw.trim() : '';
    if (!slug || slug.length > 128) throw appError(404, 'WORD_BOOK_NOT_FOUND');
    c.header('Cache-Control', 'private, no-store');
    const data = await selectWordbook(ctx.writeDb(), user, slug, ctx.now());
    return c.json(data);
  });
}
