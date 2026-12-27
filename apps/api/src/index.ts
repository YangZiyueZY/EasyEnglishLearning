import { config } from './config.ts';
import { initDb } from './db/client.ts';
import { buildApp } from './app.ts';
import { closePdfBrowser, warmUpPdf } from './pdf/render.ts';
import { warmUpWordbookManifest } from './services/wordbooks.ts';

const db = initDb();
const app = await buildApp({ db });

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  try {
    await closePdfBrowser();
    await app.close();
  } finally {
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
  void warmUpPdf().then((ok) => {
    if (ok) app.log.info('[pdf] Chromium ready');
    else app.log.warn('[pdf] Chromium unavailable; PDF export will fall back to browser print');
  });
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
