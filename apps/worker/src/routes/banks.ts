import type { App } from '../hono.ts';
import { appError } from '../errors.ts';
import { parsePositiveInt } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import { getHomeData } from '../services/home.ts';

export function registerBankRoutes(app: App): void {
  app.get('/api/banks/:bankId/home', async (c) => {
    const user = await requireUser(c);
    let bankId: number;
    try {
      bankId = parsePositiveInt(c.req.param('bankId'), 'bankId');
    } catch {
      throw appError(404, 'BANK_NOT_FOUND');
    }
    const ctx = c.get('ctx');
    // Expires stale anti sessions, so it must not run on a read replica.
    c.header('Cache-Control', 'no-store');
    return c.json(await getHomeData(ctx.writeDb(), user, bankId, ctx.now()));
  });
}
