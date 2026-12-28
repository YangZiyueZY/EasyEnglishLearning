// Isolated PDF worker child process. Communicates with parent over newline-delimited JSON on stdin/stdout.
import readline from 'node:readline';
import { renderDailyPdf, closePdfBrowser } from './render.ts';
import type { DailyPdfInput } from './render.ts';

const send = (obj: unknown) => { process.stdout.write(JSON.stringify(obj) + '\n'); };
let shuttingDown = false;
let chain: Promise<void> = Promise.resolve();

process.on('SIGTERM', () => { void closePdfBrowser({ permanent: true }).finally(() => process.exit(0)); });

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  chain = chain.then(async () => {
    let msg: { id?: number; type?: string; input?: DailyPdfInput };
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.type === 'shutdown') {
      if (shuttingDown) return;
      shuttingDown = true;
      rl.close();
      await closePdfBrowser({ permanent: true });
      process.exit(0);
    }
    if (typeof msg.id !== 'number' || !msg.input || shuttingDown) return;
    try {
      const pdf = await renderDailyPdf(msg.input);
      send({ id: msg.id, pdf: pdf.toString('base64') });
    } catch (err) {
      send({ id: msg.id, code: (err as { code?: string })?.code, message: err instanceof Error ? err.message : 'PDF_UNAVAILABLE' });
    }
  });
});
send({ type: 'ready' });
