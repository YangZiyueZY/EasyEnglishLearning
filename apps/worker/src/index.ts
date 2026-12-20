import { app } from './app.ts';
import type { Env } from './env.ts';
import { runScheduled } from './jobs/scheduled.ts';
import { handleEnrichmentBatch } from './jobs/enrichment.ts';

export { WordbookImportWorkflow } from './jobs/wordbook-workflow.ts';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      return await app.fetch(request, env, ctx);
    }
    if (env.ASSETS) return await env.ASSETS.fetch(request);
    return new Response('Not Found', { status: 404 });
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await runScheduled(controller, env, ctx);
  },

  async queue(batch: MessageBatch<import('./env.ts').EnrichmentMessage>, env: Env, ctx: ExecutionContext): Promise<void> {
    await handleEnrichmentBatch(batch, env, ctx);
  },
} satisfies ExportedHandler<Env, import('./env.ts').EnrichmentMessage>;
