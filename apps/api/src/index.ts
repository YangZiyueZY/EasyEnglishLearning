import { config } from './config.ts';
import { initDb } from './db/client.ts';
import { buildApp } from './app.ts';
import { shutdownPdfBrowser, warmUpPdf } from './pdf/render.ts';
import { warmUpWordbookManifest } from './services/wordbooks.ts';

const db = initDb();
const app = await buildApp({ db });

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  // Hard-exit fallback so a stuck connection or browser can never hang SIGTERM.
  const forceTimer = setTimeout(() => process.exit(1), 5000);
  if (typeof forceTimer.unref === 'function') forceTimer.unref();
  try {
    // Mark PDF shutdown immediately (no Chromium relaunch) while app.close()
    // stops accepting new connections and drains in-flight requests.
    await Promise.all([shutdownPdfBrowser(), app.close()]);
  } catch (error) {
    try {
      app.log.error(error);
    } catch {
      /* logger may already be closed */
    }
  } finally {
    clearTimeout(forceTimer);
    try {
      db.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  }
}
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });

try {
  await app.listen({ port: config.port, host: config.host });
  if (config.pdfWarmup) {
    void warmUpPdf().then((ok) => {
      if (ok) app.log.info('[pdf] Chromium ready');
      else app.log.warn('[pdf] Chromium unavailable; PDF export will fall back to browser print');
    });
  }
  void warmUpWordbookManifest(db).then((ok) => {
    if (ok) app.log.info('[wordbooks] manifest ready');
    else app.log.warn('[wordbooks] manifest unavailable; will retry on request');
  });
} catch (error) {
  app.log.error(error);
  try {
    db.close();
  } catch {
    /* ignore */
  }
  process.exit(1);
}
