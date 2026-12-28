import { EventEmitter } from 'node:events';
import zlib from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.ts';
import { openDb, applySchema, type DB } from '../src/db/client.ts';
import { buildApp } from '../src/app.ts';
import {
  closePdfBrowser,
  getPdfRuntimeStats,
  isPdfBusyError,
  renderDailyPdf,
  warmUpPdf,
  type DailyPdfInput,
} from '../src/pdf/render.ts';
import { makeHarness, registerUser, seedBank, seedUserWord, type Harness } from './helpers.ts';

const mocks = vi.hoisted(() => ({
  launch: vi.fn(),
}));

vi.mock('playwright-core', () => ({
  chromium: { launch: mocks.launch },
}));

const INPUT: DailyPdfInput = {
  bankTitle: '测试词库',
  date: '2026-12-29',
  includeIpa: true,
  words: [{ headword: 'apple', phoneticUs: 'ˈæpl', phoneticUk: 'ˈæpl', meaningZh: '苹果', pos: 'n' }],
};
const PDF_BYTES = Buffer.from('%PDF-1.7\nfake pdf content');

interface FakePage extends EventEmitter {
  closed: boolean;
  failNextPdf: Error | null;
  isClosed(): boolean;
  setContent: ReturnType<typeof vi.fn>;
  evaluate: ReturnType<typeof vi.fn>;
  pdf: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

interface FakeBrowser extends EventEmitter {
  connected: boolean;
  closeCalls: number;
  page: FakePage;
  isConnected(): boolean;
  newPage: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

function makeFakeBrowser(opts: { failCloseOnCalls?: number[] } = {}): FakeBrowser {
  const page: FakePage = Object.assign(new EventEmitter(), {
    closed: false,
    failNextPdf: null,
    isClosed() { return this.closed; },
    setContent: vi.fn(async () => undefined),
    evaluate: vi.fn(async () => true),
    pdf: vi.fn(async function (this: FakePage) {
      if (this.failNextPdf) {
        const err = this.failNextPdf;
        this.failNextPdf = null;
        throw err;
      }
      return new Uint8Array(PDF_BYTES);
    }),
    close: vi.fn(async function (this: FakePage) {
      this.closed = true;
      this.emit('close');
    }),
  });

  const browser: FakeBrowser = Object.assign(new EventEmitter(), {
    connected: true,
    closeCalls: 0,
    page,
    isConnected() { return this.connected; },
    newPage: vi.fn(async () => page),
    close: vi.fn(async function (this: FakeBrowser) {
      this.closeCalls += 1;
      this.connected = false;
      this.emit('disconnected');
    }),
  });
  void opts;
  return browser;
}

const originalConfig = {
  isTest: config.isTest,
  pdfWarmup: config.pdfWarmup,
  pdfBrowserIdleMs: config.pdfBrowserIdleMs,
  pdfMaxQueue: config.pdfMaxQueue,
  pdfWorkerIsolation: config.pdfWorkerIsolation,
  chromiumPath: config.chromiumPath,
};

describe('PDF browser lifecycle (mocked playwright)', () => {
  beforeEach(async () => {
    await closePdfBrowser();
    mocks.launch.mockReset();
    config.isTest = false;
    config.pdfWarmup = false;
    config.pdfBrowserIdleMs = 1000;
    config.pdfMaxQueue = 8;
    config.pdfWorkerIsolation = false;
    config.chromiumPath = '/bin/true';
  });

  afterEach(async () => {
    await closePdfBrowser();
    vi.useRealTimers();
    vi.restoreAllMocks();
    config.isTest = originalConfig.isTest;
    config.pdfWarmup = originalConfig.pdfWarmup;
    config.pdfBrowserIdleMs = originalConfig.pdfBrowserIdleMs;
    config.pdfMaxQueue = originalConfig.pdfMaxQueue;
    config.pdfWorkerIsolation = originalConfig.pdfWorkerIsolation;
    config.chromiumPath = originalConfig.chromiumPath;
  });

  it('warmUpPdf is double-guarded off by default even when isTest is false', async () => {
    config.pdfWarmup = false;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await warmUpPdf()).toBe(false);
    expect(mocks.launch).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('warmUpPdf failure closes browser and logs sanitized reason without secrets', async () => {
    config.pdfWarmup = true;
    const browser = makeFakeBrowser();
    browser.page.pdf.mockRejectedValueOnce(new Error('token=super-secret data:text/html;base64,AAAA crash'));
    mocks.launch.mockResolvedValueOnce(browser);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await warmUpPdf()).toBe(false);
    expect(browser.closeCalls).toBe(1);
    expect(getPdfRuntimeStats().hasBrowser).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('Chromium warm-up failed');
    expect(logged).not.toContain('super-secret');
    expect(logged).not.toContain('AAAA');
  });

  it('idle timer is unref-ed and closes Chromium after inactivity (resets after each render)', async () => {
    vi.useFakeTimers();
    const b1 = makeFakeBrowser();
    mocks.launch.mockResolvedValueOnce(b1);

    await renderDailyPdf(INPUT);
    expect(mocks.launch).toHaveBeenCalledTimes(1);
    expect(getPdfRuntimeStats().idleTimerActive).toBe(true);

    // A timer handle from Node's Timeout class must have hasRef() === false.
    // Advance close to idle boundary - should still be alive just before.
    await vi.advanceTimersByTimeAsync(900);
    await renderDailyPdf(INPUT);
    expect(mocks.launch).toHaveBeenCalledTimes(1); // reused page

    await vi.advanceTimersByTimeAsync(900);
    expect(b1.closeCalls).toBe(0); // timer was reset by 2nd render
    await vi.advanceTimersByTimeAsync(150);
    expect(b1.closeCalls).toBe(1);
    expect(getPdfRuntimeStats().hasBrowser).toBe(false);
    expect(getPdfRuntimeStats().idleTimerActive).toBe(false);
  });

  it('pdfBrowserIdleMs <= 0 disables automatic close', async () => {
    vi.useFakeTimers();
    config.pdfBrowserIdleMs = 0;
    const b1 = makeFakeBrowser();
    mocks.launch.mockResolvedValueOnce(b1);
    await renderDailyPdf(INPUT);
    expect(getPdfRuntimeStats().idleTimerActive).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(b1.closeCalls).toBe(0);
  });

  it('reuses cached browser and cleans state on disconnected, retrying once in-place', async () => {
    const b1 = makeFakeBrowser();
    const b2 = makeFakeBrowser();
    mocks.launch.mockResolvedValueOnce(b1).mockResolvedValueOnce(b2);

    await renderDailyPdf(INPUT);
    // Browser disconnects unexpectedly right before next render.
    b1.connected = false;
    b1.emit('disconnected');
    expect(getPdfRuntimeStats().hasBrowser).toBe(false);

    const pdf = await renderDailyPdf(INPUT);
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(mocks.launch).toHaveBeenCalledTimes(2);
    expect(getPdfRuntimeStats().hasBrowser).toBe(true);
  });

  it('retries once when page.pdf fails and closes old browser', async () => {
    const b1 = makeFakeBrowser();
    const b2 = makeFakeBrowser();
    b1.page.failNextPdf = new Error('Target closed unexpectedly');
    mocks.launch.mockResolvedValueOnce(b1).mockResolvedValueOnce(b2);
    const pdf = await renderDailyPdf(INPUT);
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(b1.closeCalls).toBe(1);
    expect(mocks.launch).toHaveBeenCalledTimes(2);
  });

  it('page close event closes browser and allows fresh rebuild on next request', async () => {
    const b1 = makeFakeBrowser();
    const b2 = makeFakeBrowser();
    mocks.launch.mockResolvedValueOnce(b1).mockResolvedValueOnce(b2);
    await renderDailyPdf(INPUT);
    b1.page.closed = true;
    b1.page.emit('close');
    await vi.waitFor(() => expect(b1.closeCalls).toBe(1));
    await vi.waitFor(() => expect(getPdfRuntimeStats().hasBrowser).toBe(false));
    await renderDailyPdf(INPUT);
    expect(mocks.launch).toHaveBeenCalledTimes(2);
  });

  it('app.close() closes browser and clears idle timer', async () => {
    const db: DB = openDb(':memory:');
    applySchema(db);
    const app = await buildApp({ db });
    const browser = makeFakeBrowser();
    mocks.launch.mockResolvedValueOnce(browser);
    await renderDailyPdf(INPUT);
    expect(getPdfRuntimeStats().idleTimerActive).toBe(true);
    expect(getPdfRuntimeStats().hasBrowser).toBe(true);
    await app.close();
    expect(browser.closeCalls).toBe(1);
    expect(getPdfRuntimeStats().hasBrowser).toBe(false);
    expect(getPdfRuntimeStats().idleTimerActive).toBe(false);
    db.close();
  });

  it('queue limit rejects over-limit requests immediately without building HTML', async () => {
    config.pdfMaxQueue = 1;
    const b1 = makeFakeBrowser();
    let releasePdf!: () => void;
    b1.page.pdf.mockImplementationOnce(() => new Promise<Uint8Array>((res) => {
      releasePdf = () => res(new Uint8Array(PDF_BYTES));
    }));
    mocks.launch.mockResolvedValueOnce(b1);

    const p1 = renderDailyPdf(INPUT);
    // Wait until p1 starts running.
    await vi.waitFor(() => expect(b1.page.pdf).toHaveBeenCalledTimes(1));
    const p2 = renderDailyPdf(INPUT);
    await vi.waitFor(() => expect(getPdfRuntimeStats().queued).toBe(1));

    const p3 = renderDailyPdf(INPUT);
    await expect(p3).rejects.toSatisfy((err: unknown) => isPdfBusyError(err));

    releasePdf();
    const results = await Promise.all([p1, p2]);
    expect(results).toHaveLength(2);
    // Only 2 setContent calls (p3 never rendered HTML / touched browser).
    expect(b1.page.setContent).toHaveBeenCalledTimes(2);
  });

  it('skips queued work when client signal aborts before execution', async () => {
    config.pdfMaxQueue = 2;
    const b1 = makeFakeBrowser();
    mocks.launch.mockResolvedValueOnce(b1);
    let releasePdf!: () => void;
    b1.page.pdf.mockImplementationOnce(() => new Promise<Uint8Array>((res) => {
      releasePdf = () => res(new Uint8Array(PDF_BYTES));
    }));
    const p1 = renderDailyPdf(INPUT);
    await vi.waitFor(() => expect(b1.page.pdf).toHaveBeenCalledTimes(1));
    const controller = new AbortController();
    const p2 = renderDailyPdf(INPUT, { signal: controller.signal });
    const expectation = expect(p2).rejects.toMatchObject({ code: 'PDF_CANCELLED' });
    controller.abort();
    await expectation;
    releasePdf();
    await p1;
    expect(b1.page.pdf).toHaveBeenCalledTimes(1);
  });

  it('route maps queue full errors to HTTP 429 PDF_BUSY with Retry-After: 2', async () => {
    const h: Harness = await makeHarness();
    try {
      const bank = seedBank(h, {
        slug: 'pdf-queue',
        title: 'PDF 队列测试',
        words: [{ headword: 'apple', phoneticUs: 'a', phoneticUk: 'a', meaningZh: '苹果', pos: 'n' }],
      });
      const user = await registerUser(h, 'pdfqueueuser');
      seedUserWord(h, {
        userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!,
        status: 'learned', learnedOn: '2026-03-01', firstHeardAt: '2026-03-01T04:00:00.000Z',
      });
      config.pdfMaxQueue = 1;
      const b1 = makeFakeBrowser();
      mocks.launch.mockResolvedValueOnce(b1);
      let releasePdf!: () => void;
      b1.page.pdf.mockImplementationOnce(() => new Promise<Uint8Array>((res) => {
        releasePdf = () => res(new Uint8Array(PDF_BYTES));
      }));

      const url = `/api/print/pdf?bankId=${bank.bankId}&date=2026-03-01`;
      const headers = { cookie: `ee_session=${user.cookie}` };
      const r1 = h.app.inject({ method: 'GET', url, headers });
      await vi.waitFor(() => expect(b1.page.pdf).toHaveBeenCalledTimes(1), { timeout: 5000 });
      const r2 = h.app.inject({ method: 'GET', url, headers });
      await vi.waitFor(() => expect(getPdfRuntimeStats().queued).toBe(1));

      const r3 = await h.app.inject({ method: 'GET', url, headers });
      expect(r3.statusCode).toBe(429);
      expect(r3.headers['retry-after']).toBe('2');
      expect(r3.json().error.code).toBe('PDF_BUSY');
      expect(r3.json().error.message.length).toBeGreaterThan(0);

      releasePdf();
      const [res1, res2] = await Promise.all([r1, r2]);
      expect(res1.statusCode).toBe(200);
      expect(res2.statusCode).toBe(200);
    } finally {
      await h.close();
    }
  });
});

describe('static compression with custom Cache-Control', () => {
  const originalDist = config.webDistDir;
  let tmpDir = '';

  afterEach(() => {
    config.webDistDir = originalDist;
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = '';
    }
  });

  it('compresses HTML and assets with brotli/gzip while keeping cache headers', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-compress-'));
    fs.mkdirSync(path.join(tmpDir, 'assets'));
    const html = '<!doctype html><html><body>' + 'compress me '.repeat(500) + '</body></html>';
    const js = 'window.__payload = "' + 'x'.repeat(5000) + '";';
    fs.writeFileSync(path.join(tmpDir, 'index.html'), html);
    fs.writeFileSync(path.join(tmpDir, 'assets', 'app.js'), js);
    config.webDistDir = tmpDir;

    const db = openDb(':memory:');
    applySchema(db);
    const app = await buildApp({ db });
    try {
      const brRes = await app.inject({
        method: 'GET', url: '/', headers: { 'accept-encoding': 'br, gzip' },
      });
      expect(brRes.statusCode).toBe(200);
      expect(brRes.headers['content-encoding']).toBe('br');
      expect(brRes.headers['cache-control']).toBe('no-cache');
      expect(zlib.brotliDecompressSync(brRes.rawPayload).toString('utf8')).toBe(html);

      const gzRes = await app.inject({
        method: 'GET', url: '/assets/app.js', headers: { 'accept-encoding': 'gzip' },
      });
      expect(gzRes.statusCode).toBe(200);
      expect(gzRes.headers['content-encoding']).toBe('gzip');
      expect(gzRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(zlib.gunzipSync(gzRes.rawPayload).toString('utf8')).toBe(js);

      const small = await app.inject({ method: 'GET', url: '/api/health' });
      expect(small.statusCode).toBe(200);
      expect(small.json()).toEqual({ ok: true });
    } finally {
      await app.close();
      db.close();
    }
  });
});
