import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env, WordbookWorkflowParams } from '../env.ts';
import { runWordbookImport } from '../services/wordbookImport.ts';

/**
 * Durable official wordbook import/update. Steps:
 * load-manifest -> prepare-import -> import-chunk-N... -> finalize.
 * `banks.version` / `wordbook_catalog.status='ready'` are only advanced in finalize;
 * failures leave the old bank data/version selectable and mark the catalog failed.
 */
export class WordbookImportWorkflow extends WorkflowEntrypoint<Env, WordbookWorkflowParams> {
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, env);
  }

  async run(event: WorkflowEvent<WordbookWorkflowParams>, step: WorkflowStep): Promise<unknown> {
    return await runWordbookImport(this.env, event.payload.slug, step);
  }
}
