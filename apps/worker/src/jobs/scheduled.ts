import { openPrimaryDb } from '../db.ts';
import type { Env } from '../env.ts';
import { cleanupExpiredLoginAttempts, loginAttemptPolicy } from '../services/authAttempts.ts';
import { errorMessage, markCatalogFailedIfDownloading } from '../services/wordbookImport.ts';
import {
  MAX_IMPORT_CLAIMS_PER_RUN,
  calibrateCatalogFromStorage,
  claimCatalogForImport,
  cleanupStaleWordbookDownloads,
  listImportCandidates,
} from '../services/wordbooks.ts';

/**
 * Cron entry point. Idempotent, primary-DB writes only:
 * 1. delete expired auth_sessions / dictionary_cache / auth_attempts,
 * 2. reset stale `downloading` catalog rows to failed (before calibration, so a
 *    manifest sync cannot mask abandoned imports by refreshing updated_at),
 * 3. reconcile the D1 catalog from the R2 manifest (light metadata only),
 * 4. scan rows needing import/update, CAS-claim up to MAX_IMPORT_CLAIMS_PER_RUN
 *    as downloading and start WordbookImportWorkflow for each.
 * Without a WORDBOOK_IMPORT binding (local tests) steps 1-3 still run and step 4 is
 * a safe no-op: nothing is claimed, so rows never stick in `downloading`.
 */
export async function runScheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
  const now = new Date();
  const nowIso = now.toISOString();
  const db = openPrimaryDb(env.DB);

  try {
    await db.run('DELETE FROM auth_sessions WHERE expires_at <= ?', [nowIso]);
  } catch (error) {
    console.error('[cron] auth_sessions cleanup failed', errorMessage(error));
  }
  try {
    await db.run('DELETE FROM dictionary_cache WHERE expires_at <= ?', [nowIso]);
  } catch (error) {
    console.error('[cron] dictionary_cache cleanup failed', errorMessage(error));
  }
  try {
    await cleanupExpiredLoginAttempts(db, now, loginAttemptPolicy(env));
  } catch (error) {
    console.error('[cron] auth_attempts cleanup failed', errorMessage(error));
  }
  try {
    await cleanupStaleWordbookDownloads(db, nowIso);
  } catch (error) {
    console.error('[cron] stale wordbook cleanup failed', errorMessage(error));
  }

  try {
    await calibrateCatalogFromStorage(env, db, now);
  } catch (error) {
    // Keep going: expired-data cleanup already ran; skipping the import scan avoids
    // launching Workflows that cannot read the manifest either.
    console.error('[cron] wordbook manifest calibration failed', errorMessage(error));
    return;
  }

  const workflow = env.WORDBOOK_IMPORT;
  if (!workflow) {
    // Safe no-op for local/test environments without the Workflows binding.
    return;
  }

  try {
    const candidates = await listImportCandidates(db, MAX_IMPORT_CLAIMS_PER_RUN);
    for (const candidate of candidates) {
      const claimed = await claimCatalogForImport(db, candidate, nowIso);
      if (!claimed) continue;
      try {
        await workflow.create({ params: { slug: candidate.slug, reason: candidate.reason } });
      } catch (error) {
        const message = `启动词库导入任务失败: ${errorMessage(error)}`;
        console.error(`[cron] failed to start wordbook workflow for ${candidate.slug}`, errorMessage(error));
        try {
          await markCatalogFailedIfDownloading(db, candidate.slug, message, nowIso);
        } catch {
          /* leave the row for the next stale-downloading sweep */
        }
      }
    }
  } catch (error) {
    console.error('[cron] wordbook import scan failed', errorMessage(error));
  }
}
