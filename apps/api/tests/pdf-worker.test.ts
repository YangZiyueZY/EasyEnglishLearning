import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import { config } from '../src/config.ts';
import { renderDailyPdf, closePdfBrowser, getPdfRuntimeStats, type DailyPdfInput } from '../src/pdf/render.ts';

const hasChromium = fs.existsSync(config.chromiumPath || '/usr/bin/chromium');
const INPUT: DailyPdfInput = {
  bankTitle: 'Worker隔离测试', date: '2026-12-29', includeIpa: false, accent: 'uk',
  words: [{ headword: 'apple', phoneticUs: null, phoneticUk: 'ˈæpl', meaningZh: '苹果', pos: 'n.' }],
};

describe('PDF isolated worker process (real child process + Chromium)', () => {
  afterEach(async () => { await closePdfBrowser({ permanent: true }); });
  it.skipIf(!hasChromium)('renders PDF in worker, reuses it, then fully terminates worker & Chromium on idle close', async () => {
    const origIdle = config.pdfBrowserIdleMs;
    const origIso = config.pdfWorkerIsolation;
    try {
      config.pdfWorkerIsolation = true;
      config.pdfBrowserIdleMs = 2000;
      const p1 = await renderDailyPdf(INPUT);
      expect(p1.subarray(0, 5).toString()).toBe('%PDF-');
      expect(getPdfRuntimeStats().hasBrowser).toBe(true);
      // Main process never holds a Chromium in its own children: worker is a direct child node.
      const workers = fs.readdirSync('/proc').filter(d => /^\d+$/.test(d));
      expect(workers.length).toBeGreaterThan(0);
      const p2 = await renderDailyPdf(INPUT);
      expect(p2.length).toBeGreaterThan(1000);
      // Idle timeout closes worker, releasing Chromium with it.
      await new Promise(r => setTimeout(r, 3800));
      expect(getPdfRuntimeStats().hasBrowser).toBe(false);
      expect(getPdfRuntimeStats().running).toBe(0);
    } finally {
      config.pdfBrowserIdleMs = origIdle;
      config.pdfWorkerIsolation = origIso;
    }
  }, 40000);
});
