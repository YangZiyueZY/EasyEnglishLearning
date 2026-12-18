import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../lib/context.ts';
import { getPublicSite } from '../services/site.ts';

export function registerSiteRoutes(app: FastifyInstance, ctx: AppContext): void {
  // Public, unauthenticated site metadata used by login, maintenance and feature gates.
  app.get('/api/site', async () => {
    return { site: getPublicSite(ctx.db, ctx.now().toISOString()) };
  });
}
