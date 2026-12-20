import type { Env, EnrichmentMessage } from '../env.ts';
import {
  ENRICHMENT_RETRY_DELAY_SECONDS,
  MAX_ENRICHMENT_ATTEMPTS,
  processEnrichmentMessages,
} from '../services/enrichment.ts';

function retryDelay(attempts: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 3);
  return ENRICHMENT_RETRY_DELAY_SECONDS * 2 ** exponent;
}

/**
 * Queue consumer for custom-bank word enrichment.
 *
 * Each message is processed independently so one bad message cannot block the
 * rest of the batch. The service re-reads word state, so redelivery is
 * idempotent; failed lookups are retried by the queue until the final attempt,
 * where the word is persisted as `failed` and can be requeued from the UI.
 */
export async function handleEnrichmentBatch(
  batch: MessageBatch<EnrichmentMessage>,
  env: Env,
  _ctx: ExecutionContext,
): Promise<void> {
  for (const message of batch.messages) {
    const body = (message.body ?? null) as Partial<EnrichmentMessage> | null;
    const bankId = Number(body?.bankId);
    const wordIds = body && Array.isArray(body.wordIds) ? body.wordIds : [];
    const attempts = Number.isFinite(message.attempts) && message.attempts >= 1
      ? Math.floor(message.attempts)
      : 1;
    try {
      const [outcome] = await processEnrichmentMessages(env, [{ bankId, wordIds, attempts }]);
      if (outcome?.retry) {
        message.retry({ delaySeconds: retryDelay(attempts) });
      } else {
        message.ack();
      }
    } catch (error) {
      console.error('[enrichment] failed to process message', error);
      if (attempts >= MAX_ENRICHMENT_ATTEMPTS) {
        // Do not redeliver a persistently broken message forever: the words
        // stay pending and can be requeued via POST /enrich.
        message.ack();
      } else {
        message.retry({ delaySeconds: retryDelay(attempts) });
      }
    }
  }
}
