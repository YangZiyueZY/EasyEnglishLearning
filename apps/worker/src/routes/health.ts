import type { App } from '../hono.ts';

export function registerHealthRoutes(app: App): void {
  app.get('/api/health', async (c) => {
    // Real database round-trip so the health check fails when D1 is unavailable.
    await c.get('ctx').readDb().first('SELECT 1 AS one');
    return c.json({ ok: true });
  });
}
