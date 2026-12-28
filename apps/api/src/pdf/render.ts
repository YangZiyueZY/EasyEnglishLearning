import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright-core';
import { config } from '../config.ts';
import * as pdfWorker from './workerPool.ts';

export interface DailyPdfInput {
  bankTitle: string;
  date: string;
  includeIpa: boolean;
  /** Which pronunciation to print: UK (default) or US. */
  accent?: IpaAccent;
  words: Array<{
    headword: string;
    phoneticUs: string | null;
    phoneticUk: string | null;
    meaningZh: string;
    pos: string | null;
  }>;
}

export type PdfWord = DailyPdfInput['words'][number];

export type IpaAccent = 'uk' | 'us';

/**
 * A4 daily sheet grid (mirrors the reference print layout):
 * 2 group tables per row, 5 word rows per group, up to 8 group rows per page.
 * 2 * 8 * 5 = 80 words/page. Two wider columns allow larger card typography.
 */
export const WORDS_PER_GROUP = 5;
export const GROUPS_PER_ROW = 2;
export const GROUP_ROWS_PER_PAGE = 8;
export const GROUPS_PER_PAGE = GROUPS_PER_ROW * GROUP_ROWS_PER_PAGE;
export const WORDS_PER_PAGE = WORDS_PER_GROUP * GROUPS_PER_PAGE;

const here = path.dirname(fileURLToPath(import.meta.url));
const SAIRA_FONT_PATH = path.join(here, 'fonts', 'Saira.ttf');
const SAIRA_LICENSE_PATH = path.join(here, 'fonts', 'Saira-OFL.txt');
let sairaBase64Cache: string | null | undefined;

function loadSairaBase64(): string | null {
  if (sairaBase64Cache !== undefined) return sairaBase64Cache;
  try {
    sairaBase64Cache = fs.readFileSync(SAIRA_FONT_PATH).toString('base64');
  } catch {
    sairaBase64Cache = null;
  }
  return sairaBase64Cache;
}

export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clean(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function wrapIpa(value: string): string {
  const v = value.trim();
  if (!v) return '';
  if (v.startsWith('/') && v.endsWith('/') && v.length > 1) return v;
  return `/${v}/`;
}

/**
 * Small-font inline IPA for the English cell. Shows only the chosen accent
 * (UK by default); when that accent is missing it falls back to the other one
 * and labels the accent actually shown. Returns '' when includeIpa is false.
 */
export function formatIpa(
  phoneticUs: string | null,
  phoneticUk: string | null,
  includeIpa: boolean,
  accent: IpaAccent = 'uk',
): string {
  if (!includeIpa) return '';
  const us = clean(phoneticUs);
  const uk = clean(phoneticUk);
  if (accent === 'us') {
    if (us) return `US ${wrapIpa(us)}`;
    if (uk) return `UK ${wrapIpa(uk)}`;
    return '';
  }
  if (uk) return `UK ${wrapIpa(uk)}`;
  if (us) return `US ${wrapIpa(us)}`;
  return '';
}

/**
 * Split words into pages of up to 16 groups x 5 words (2 groups per row, 8 rows),
 * preserving input order. The last page may contain fewer groups/words; missing
 * slots stay blank.
 */
export function paginateWords(words: PdfWord[]): PdfWord[][][] {
  const pages: PdfWord[][][] = [];
  for (let pageStart = 0; pageStart < words.length; pageStart += WORDS_PER_PAGE) {
    const pageWords = words.slice(pageStart, pageStart + WORDS_PER_PAGE);
    const groups: PdfWord[][] = [];
    for (let groupStart = 0; groupStart < pageWords.length; groupStart += WORDS_PER_GROUP) {
      groups.push(pageWords.slice(groupStart, groupStart + WORDS_PER_GROUP));
    }
    pages.push(groups);
  }
  if (pages.length === 0) pages.push([]);
  return pages;
}

function renderRow(word: PdfWord, includeIpa: boolean, accent: IpaAccent): string {
  const headword = escapeHtml(clean(word.headword));
  const ipa = escapeHtml(formatIpa(word.phoneticUs, word.phoneticUk, includeIpa, accent));
  const pos = escapeHtml(clean(word.pos));
  const meaning = escapeHtml(clean(word.meaningZh));
  const ipaLine = ipa ? `<div class="ipa">${ipa}</div>` : '';
  const posHtml = pos ? `<span class="pos">${pos}</span> ` : '';
  return [
    '<div class="row">',
    `<div class="en"><div class="hw">${headword}</div>${ipaLine}</div>`,
    `<div class="zh">${posHtml}<span class="meaning">${meaning || '—'}</span></div>`,
    '</div>',
  ].join('');
}

function renderBlankRow(): string {
  return '<div class="row row--blank"><div class="en"></div><div class="zh"></div></div>';
}

function renderGroup(words: PdfWord[], includeIpa: boolean, accent: IpaAccent): string {
  // Every table keeps five fixed rows; the last group may contain blank rows.
  const rows = Array.from({ length: WORDS_PER_GROUP }, (_unused, index) => {
    const word = words[index];
    return word ? renderRow(word, includeIpa, accent) : renderBlankRow();
  }).join('');
  return `<section class="group">${rows}</section>`;
}

function renderPage(
  groups: PdfWord[][],
  pageIndex: number,
  pageTotal: number,
  input: DailyPdfInput,
): string {
  const bankTitle = escapeHtml(clean(input.bankTitle) || '每日单词');
  const date = escapeHtml(clean(input.date));
  const pageLabel = `第 ${pageIndex + 1} / ${pageTotal} 页`;
  const accent: IpaAccent = input.accent === 'us' ? 'us' : 'uk';
  const groupHtml = groups
    .map((group) => renderGroup(group, input.includeIpa, accent))
    .join('\n');
  return [
    '<section class="page">',
    '<header class="page-header">',
    '<div class="h-left">',
    '<div class="eyebrow">DAILY WORDS · 每日单词</div>',
    `<div class="bank-title">${bankTitle}</div>`,
    '</div>',
    '<div class="h-right">',
    `<div class="date">${date}</div>`,
    `<div class="page-label">${pageLabel}</div>`,
    '</div>',
    '</header>',
    `<main class="groups">${groupHtml}</main>`,
    '<footer class="page-footer">',
    '<div class="footer-left">EASILY ENGLISH · 每日单词</div>',
    `<div class="footer-right">${pageIndex + 1} / ${pageTotal}</div>`,
    '</footer>',
    '</section>',
  ].join('\n');
}

const BASE_CSS = `
  @page { size: A4 portrait; margin: 0; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    color: #000000;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  body { font-family: 'Noto Sans CJK SC', 'Noto Sans', 'DejaVu Sans', sans-serif; }
  .page {
    width: 210mm;
    height: 296mm;
    padding: 8mm 10mm 6mm 10mm;
    background: #ffffff;
    color: #000000;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    break-after: page;
    page-break-after: always;
  }
  .page:last-child { break-after: auto; page-break-after: auto; }
  .page-header {
    flex: 0 0 auto;
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    padding-bottom: 1.6mm;
    border-bottom: 0.5pt solid #000000;
  }
  .h-left { min-width: 0; padding-right: 4mm; }
  .eyebrow {
    font-family: 'Saira', 'DejaVu Sans', sans-serif;
    font-size: 6.2pt;
    font-weight: 600;
    letter-spacing: 0.16em;
    line-height: 1.2;
    margin-bottom: 0.7mm;
  }
  .bank-title {
    font-family: 'Noto Sans CJK SC', 'Noto Sans', 'DejaVu Sans', sans-serif;
    font-size: 10.5pt;
    font-weight: 700;
    line-height: 1.2;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .h-right { flex: 0 0 auto; text-align: right; }
  .date {
    font-family: 'Saira', 'DejaVu Sans', sans-serif;
    font-size: 8.6pt;
    font-weight: 600;
    letter-spacing: 0.05em;
    line-height: 1.2;
  }
  .page-label {
    font-family: 'Noto Sans CJK SC', 'Noto Sans', sans-serif;
    font-size: 7.2pt;
    line-height: 1.2;
    margin-top: 0.6mm;
  }
  .groups {
    flex: 1 1 auto;
    min-height: 0;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-auto-rows: 31.9mm;
    gap: 1.2mm 2.4mm;
    align-content: start;
    padding: 1.8mm 0 1.4mm 0;
    overflow: hidden;
  }
  .group {
    height: 100%;
    min-width: 0;
    display: flex;
    flex-direction: column;
    border: 0.5pt solid #000000;
    background: #ffffff;
    overflow: hidden;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .row {
    flex: 1 1 0;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr);
    align-items: center;
    padding: 0;
    border-bottom: 0.35pt solid #000000;
    overflow: hidden;
  }
  .row:last-child { border-bottom: none; }
  .en {
    min-width: 0;
    height: 100%;
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    align-content: center;
    column-gap: 0.9mm;
    padding: 0 1.8mm;
    border-right: 0.35pt solid #000000;
    overflow: hidden;
  }
  .hw {
    font-family: 'Saira', 'DejaVu Sans', 'Noto Sans', sans-serif;
    font-size: 9.5pt;
    font-weight: 600;
    line-height: 1.06;
    letter-spacing: 0.01em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }
  .ipa {
    font-family: 'DejaVu Sans', 'Noto Sans', 'Noto Sans CJK SC', sans-serif;
    font-size: 6.3pt;
    line-height: 1.05;
    margin-top: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }
  .zh {
    font-family: 'Noto Sans CJK SC', 'Noto Sans', 'DejaVu Sans', sans-serif;
    font-size: 7.8pt;
    line-height: 1.12;
    min-width: 0;
    padding: 0 1.8mm;
    overflow: hidden;
    overflow-wrap: anywhere;
    word-break: break-word;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    text-overflow: ellipsis;
  }
  .zh .pos {
    font-family: 'Saira', 'DejaVu Sans', 'Noto Sans CJK SC', sans-serif;
    font-size: 7pt;
    font-weight: 600;
    letter-spacing: 0.01em;
  }
  .row--blank .en,
  .row--blank .zh { visibility: hidden; }
  .page-footer {
    flex: 0 0 auto;
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-top: 0.5pt solid #000000;
    padding-top: 1.2mm;
    font-family: 'Saira', 'DejaVu Sans', sans-serif;
    font-size: 6.6pt;
    letter-spacing: 0.12em;
    line-height: 1.2;
  }
  .footer-left {
    font-family: 'Noto Sans CJK SC', 'Noto Sans', 'DejaVu Sans', sans-serif;
    letter-spacing: 0.05em;
    font-size: 6.6pt;
  }
  .footer-right { font-weight: 600; }
`;

/**
 * Build the complete self-contained HTML document for the daily printable
 * sheet (A4 portrait, 2 group tables per row x 8 rows; 16 groups x 5 words = 80 words).
 * Exported for tests.
 */
export function buildDailyPdfHtml(input: DailyPdfInput): string {
  const words = Array.isArray(input.words) ? input.words : [];
  const pages = paginateWords(words);
  const saira = loadSairaBase64();
  const fontFace = saira
    ? `@font-face { font-family: 'Saira'; src: url(data:font/ttf;base64,${saira}) format('truetype'); font-weight: 100 900; font-style: normal; font-display: block; }`
    : '';
  const body = pages
    .map((groups, pageIndex) => renderPage(groups, pageIndex, pages.length, input))
    .join('\n');
  const title = escapeHtml(`${clean(input.bankTitle)} ${clean(input.date)}`.trim());
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${title}</title>`,
    `<style>${fontFace}${BASE_CSS}</style>`,
    '</head>',
    `<body>${body}</body>`,
    '</html>',
  ].join('\n');
}

export function resolveChromiumExecutable(): string | null {
  const configured = typeof config.chromiumPath === 'string' ? config.chromiumPath.trim() : '';
  const candidates = [configured, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'].filter(
    (candidate): candidate is string => candidate.length > 0,
  );
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return null;
}

const CHROMIUM_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--no-first-run',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-sync',
  '--mute-audio',
  '--hide-scrollbars',
  '--font-render-hinting=none',
];

export class PdfBusyError extends Error {
  readonly code = 'PDF_BUSY' as const;
  constructor(message = 'PDF 导出排队已满') {
    super(message);
    this.name = 'PdfBusyError';
  }
}

export class PdfCancelledError extends Error {
  readonly code = 'PDF_CANCELLED' as const;
  constructor() {
    super('PDF render cancelled before execution');
    this.name = 'PdfCancelledError';
  }
}

export function isPdfBusyError(error: unknown): boolean {
  return error instanceof PdfBusyError || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'PDF_BUSY');
}

export function isPdfCancelledError(error: unknown): boolean {
  return error instanceof PdfCancelledError || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'PDF_CANCELLED');
}

export interface PdfRenderOptions {
  /** Abort signal used to skip queued work when the client disconnects. */
  signal?: AbortSignal;
}

let cachedBrowser: Browser | null = null;
let cachedPage: Page | null = null;
let browserPromise: Promise<{ browser: Browser; page: Page }> | null = null;
interface QueuedRenderItem {
  task: () => Promise<unknown>;
  signal?: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  onAbort?: () => void;
}
const renderQueue: QueuedRenderItem[] = [];
let pumpRunning = false;
let queuedCount = 0;
let runningCount = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let closing = false;
let closeDepth = 0;
let closeChain: Promise<void> = Promise.resolve();
let shutdownRequested = false;
let generation = 0;
const closingBrowsers = new WeakSet<Browser>();
const PDF_WARMUP_HTML = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><p>PDF warmup 英语 /ipa/</p></body></html>';

/** Introspection for lifecycle tests and diagnostics. */
export function getPdfRuntimeStats(): {
  hasBrowser: boolean;
  hasPage: boolean;
  launching: boolean;
  queued: number;
  running: number;
  idleTimerActive: boolean;
  closing: boolean;
  shutdownRequested: boolean;
} {
  if (config.pdfWorkerIsolation) {
    const st = pdfWorker.getPdfWorkerStats();
    return { ...st, hasPage: st.hasBrowser, launching: false, shutdownRequested };
  }
  return {
    hasBrowser: cachedBrowser !== null,
    hasPage: cachedPage !== null,
    launching: browserPromise !== null && cachedBrowser === null,
    queued: queuedCount,
    running: runningCount,
    idleTimerActive: idleTimer !== null,
    closing,
    shutdownRequested,
  };
}

async function loadChromium(): Promise<typeof import('playwright-core').chromium> {
  const mod = await import('playwright-core');
  return mod.chromium;
}

function clearIdleTimer(): void {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleTimer(): void {
  clearIdleTimer();
  if (closing || shutdownRequested) return;
  if (!cachedBrowser && !browserPromise) return;
  const idleMs = Number(config.pdfBrowserIdleMs);
  if (!Number.isFinite(idleMs) || idleMs <= 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (closing || shutdownRequested) return;
    if (runningCount > 0 || queuedCount > 0) {
      scheduleIdleTimer();
      return;
    }
    void closePdfBrowser()
      .then(() => {
        // Reclaim temporary PDF HTML/Playwright buffers once the browser is fully idle-closed.
        // Runs only at low-frequency idle reclamation and only when global.gc is exposed.
        if (!config.isTest && typeof global.gc === 'function') {
          try { global.gc(); } catch { /* ignore */ }
        }
      })
      .catch(() => undefined);
  }, idleMs);
  if (typeof idleTimer.unref === 'function') idleTimer.unref();
}

function closeBrowserSafely(browser: Browser): Promise<void> {
  if (closingBrowsers.has(browser)) return Promise.resolve();
  closingBrowsers.add(browser);
  try {
    return Promise.resolve(browser.close()).then(() => undefined, () => undefined);
  } catch {
    return Promise.resolve();
  }
}

function attachBrowserListeners(browser: Browser, page: Page): void {
  browser.on('disconnected', () => {
    if (cachedBrowser !== browser && cachedPage !== page) return;
    if (cachedBrowser === browser) {
      cachedBrowser = null;
      browserPromise = null;
    }
    if (cachedPage === page) cachedPage = null;
    if (cachedBrowser === null) clearIdleTimer();
  });
  page.on('close', () => {
    if (cachedPage !== page) return;
    // Close the old browser safely before a replacement can be launched.
    void closePdfBrowser().catch(() => undefined);
  });
}

async function launchPdfBrowser(): Promise<{ browser: Browser; page: Page }> {
  const executablePath = resolveChromiumExecutable();
  if (!executablePath) throw new Error('PDF_UNAVAILABLE: chromium executable not found');
  const chromium = await loadChromium();
  const browser = await chromium.launch({ executablePath, headless: true, args: CHROMIUM_ARGS });
  try {
    const page = await browser.newPage();
    return { browser, page };
  } catch (error) {
    await closeBrowserSafely(browser);
    throw error;
  }
}

async function getPdfPage(): Promise<Page> {
  if (shutdownRequested) throw new Error('PDF_UNAVAILABLE: browser shutdown in progress');
  if (cachedBrowser && cachedBrowser.isConnected() && cachedPage && !cachedPage.isClosed()) {
    return cachedPage;
  }
  if (closing) await closeChain;
  if (shutdownRequested) throw new Error('PDF_UNAVAILABLE: browser shutdown in progress');
  if (closing) throw new Error('PDF_UNAVAILABLE: browser is closing');

  if (!browserPromise) {
    const gen = generation;
    const created = launchPdfBrowser().then(({ browser, page }) => {
      if (gen !== generation || closing || shutdownRequested) {
        void closeBrowserSafely(browser);
        throw new Error('PDF_UNAVAILABLE: browser closed during launch');
      }
      cachedBrowser = browser;
      cachedPage = page;
      attachBrowserListeners(browser, page);
      return { browser, page };
    });
    browserPromise = created;
    created.catch(() => {
      if (browserPromise === created) browserPromise = null;
    });
  }
  const { browser, page } = await browserPromise;
  if (!browser.isConnected() || page.isClosed()) {
    throw new Error('PDF_UNAVAILABLE: browser disconnected before render');
  }
  return page;
}

function sanitizeWarmupError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/data:[^\s)]+/gi, '[data-url]')
    .replace(/(authorization|token|api[_-]?key)=?[^\s,;]*/gi, '$1=[redacted]')
    .slice(0, 500);
}

/** Launch Chromium ahead of the first PDF request (only when explicitly enabled). */
export async function warmUpPdf(): Promise<boolean> {
  if (config.isTest || !config.pdfWarmup) return false;
  if (config.pdfWorkerIsolation) return pdfWorker.warmUpPdfWorker();
  try {
    await enqueuePdf(async () => {
      const page = await getPdfPage();
      await renderHtmlToPdf(page, PDF_WARMUP_HTML);
    });
    scheduleIdleTimer();
    return true;
  } catch (error) {
    console.warn(`[pdf] Chromium warm-up failed: ${sanitizeWarmupError(error)}`);
    await closePdfBrowser();
    return false;
  }
}

/**
 * Close the reusable browser and clear the idle timer. Sets closing while close
 * is in flight so no new browser is started concurrently. Pass permanent: true
 * during process shutdown to refuse any future launches.
 */
export function closePdfBrowser(options: { permanent?: boolean } = {}): Promise<void> {
  if (config.pdfWorkerIsolation) {
    if (options.permanent) shutdownRequested = true;
    return pdfWorker.closePdfWorker(options);
  }
  if (options.permanent) shutdownRequested = true;
  clearIdleTimer();
  generation += 1;
  const b = cachedBrowser;
  cachedBrowser = null;
  cachedPage = null;
  const pending = browserPromise;
  browserPromise = null;

  closeDepth += 1;
  closing = true;
  const run = closeChain
    .then(async () => {
      const browsers = new Set<Browser>();
      if (b) browsers.add(b);
      if (pending) {
        try {
          const pair = await pending;
          if (pair?.browser) browsers.add(pair.browser);
        } catch {
          /* launch failed or was aborted by close */
        }
      }
      await Promise.all([...browsers].map((browser) => closeBrowserSafely(browser)));
    })
    .catch(() => undefined)
    .then(() => {
      closeDepth -= 1;
      closing = closeDepth > 0;
    });
  closeChain = run;
  return run;
}

/** Permanent shutdown close: no Chromium relaunch is allowed afterwards. */
export function shutdownPdfBrowser(): Promise<void> {
  return closePdfBrowser({ permanent: true });
}

function maxQueueLength(): number {
  const raw = Number(config.pdfMaxQueue);
  if (!Number.isFinite(raw) || raw < 0) return 8;
  return Math.floor(raw);
}

function pumpPdfQueue(): void {
  if (pumpRunning) return;
  pumpRunning = true;
  void (async () => {
    try {
      for (;;) {
        const item = renderQueue.shift();
        if (!item) break;
        queuedCount -= 1;
        if (item.onAbort) item.signal?.removeEventListener('abort', item.onAbort);
        if (item.signal?.aborted) {
          item.reject(new PdfCancelledError());
          continue;
        }
        runningCount += 1;
        clearIdleTimer();
        try {
          item.resolve(await item.task());
        } catch (error) {
          item.reject(error);
        } finally {
          runningCount -= 1;
          scheduleIdleTimer();
        }
      }
    } finally {
      pumpRunning = false;
      if (renderQueue.length > 0) pumpPdfQueue();
    }
  })();
}

function enqueuePdf<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (shutdownRequested) {
    return Promise.reject(new Error('PDF_UNAVAILABLE: browser shutdown in progress'));
  }
  if (signal?.aborted) {
    return Promise.reject(new PdfCancelledError());
  }
  const limit = maxQueueLength();
  // queuedCount only counts waiting tasks, never the currently running one.
  if (queuedCount >= limit && !(queuedCount === 0 && runningCount === 0)) {
    return Promise.reject(new PdfBusyError());
  }
  queuedCount += 1;
  return new Promise<T>((resolve, reject) => {
    const item: QueuedRenderItem = {
      task: task as () => Promise<unknown>,
      signal,
      resolve: resolve as (value: unknown) => void,
      reject,
    };
    if (signal) {
      item.onAbort = () => {
        // Only queued items have a removeEventListener registration; once
        // running the item has been shifted out of renderQueue and its
        // listener is removed before execution starts.
        const idx = renderQueue.indexOf(item);
        if (idx === -1) return;
        renderQueue.splice(idx, 1);
        queuedCount -= 1;
        signal.removeEventListener('abort', item.onAbort!);
        reject(new PdfCancelledError());
      };
      signal.addEventListener('abort', item.onAbort, { once: true });
    }
    renderQueue.push(item);
    pumpPdfQueue();
  });
}

async function renderHtmlToPdf(page: Page, html: string): Promise<Buffer> {
  await page.setContent(html, { waitUntil: 'load', timeout: 20000 });
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const pdf = await page.pdf({
    format: 'A4',
    preferCSSPageSize: true,
    printBackground: true,
    margin: { top: '0mm', right: '0mm', bottom: '0mm', left: '0mm' },
  });
  const buffer = Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf);
  if (buffer.length < 5 || buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new Error('invalid PDF output');
  }
  return buffer;
}

async function renderWithFreshBrowser(html: string): Promise<Buffer> {
  const executablePath = resolveChromiumExecutable();
  if (!executablePath) throw new Error('PDF_UNAVAILABLE: chromium executable not found');
  const chromium = await loadChromium();
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ executablePath, headless: true, args: CHROMIUM_ARGS });
    const page = await browser.newPage();
    return await renderHtmlToPdf(page, html);
  } finally {
    if (browser) {
      await closeBrowserSafely(browser);
    }
  }
}

/**
 * Render the daily word sheet to an A4 PDF buffer using the system Chromium
 * through playwright-core (loaded dynamically, no browser download). Throws
 * PdfBusyError when the queue is full and Error('PDF_UNAVAILABLE') on failure.
 */
export async function renderDailyPdf(input: DailyPdfInput, options: PdfRenderOptions = {}): Promise<Buffer> {
  try {
    if (config.pdfWorkerIsolation) {
      try {
        return await pdfWorker.renderPdfInWorker(input, options.signal);
      } catch (err) {
        if (pdfWorker.isWorkerBusyError(err)) throw new PdfBusyError();
        if (pdfWorker.isWorkerCancelledError(err)) throw new PdfCancelledError();
        throw err;
      }
    }
    if (config.isTest) {
      if (options.signal?.aborted) throw new PdfCancelledError();
      const html = buildDailyPdfHtml(input);
      return await renderWithFreshBrowser(html);
    }
    return await enqueuePdf(async () => {
      // Build HTML only once a slot has been dequeued (never for rejected work).
      const html = buildDailyPdfHtml(input);
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (options.signal?.aborted) throw new PdfCancelledError();
        try {
          const page = await getPdfPage();
          return await renderHtmlToPdf(page, html);
        } catch (error) {
          lastError = error;
          await closePdfBrowser();
          if (shutdownRequested || options.signal?.aborted) break;
        }
      }
      throw lastError ?? new Error('PDF render failed');
    }, options.signal);
  } catch (error) {
    if (isPdfBusyError(error) || isPdfCancelledError(error)) throw error;
    if (error instanceof Error && error.message.startsWith('PDF_UNAVAILABLE')) throw error;
    throw new Error('PDF_UNAVAILABLE', { cause: error });
  }
}

/** Path to the bundled Saira font + OFL license (for diagnostics/tests). */
export const PDF_FONT_FILES = {
  saira: SAIRA_FONT_PATH,
  license: SAIRA_LICENSE_PATH,
} as const;
