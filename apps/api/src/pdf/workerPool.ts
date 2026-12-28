import { spawn, type ChildProcess } from 'node:child_process';
type WorkerChild = ChildProcess & { stdin: NodeJS.WritableStream & { write(s: string): boolean }; stdout: NodeJS.ReadableStream & { setEncoding(e: string): unknown; on(ev: 'data', cb: (c: string) => void): unknown }; stderr: NodeJS.ReadableStream & { setEncoding(e: string): unknown; on(ev: 'data', cb: (c: string) => void): unknown }; };
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { config } from '../config.ts';
import type { DailyPdfInput } from './render.ts';

export class PdfWorkerBusyError extends Error {
  code = 'PDF_BUSY';
  constructor() { super('PDF 导出排队已满'); this.name = 'PdfWorkerBusyError'; }
}
export class PdfWorkerCancelledError extends Error {
  code = 'PDF_CANCELLED';
  constructor() { super('PDF request cancelled'); this.name = 'PdfWorkerCancelledError'; }
}

interface PendingItem {
  input: DailyPdfInput;
  resolve: (b: Buffer) => void;
  reject: (e: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

// Long-lived isolated PDF worker: Chromium and playwright-core live ONLY in this child.
// The parent API process never loads playwright-core and never holds PDF HTML/Buffers.
const WORKER_SCRIPT = fileURLToPath(new URL('./worker.ts', import.meta.url));
const WORKER_IDLE_MS_DEFAULT = 300_000;

let worker: WorkerChild | null = null;
let workerReady = false;
let workerStarting: Promise<WorkerChild> | null = null;
let nextId = 1;
let running: (PendingItem & { id: number }) | null = null;
let busySent = 0;
const queue: PendingItem[] = [];
const inflight = new Map<number, { resolve: (b: Buffer) => void; reject: (e: unknown) => void }>();
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let shutdownRequested = false;
let buffer = '';

function idleMs(): number {
  const n = Number(config.pdfBrowserIdleMs);
  return Number.isFinite(n) ? n : WORKER_IDLE_MS_DEFAULT;
}

function maxQueue(): number {
  const n = Number(config.pdfMaxQueue);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 8;
}

function clearWorkerIdleTimer(): void {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
}

function scheduleWorkerIdleTimer(): void {
  clearWorkerIdleTimer();
  if (shutdownRequested || running || queue.length > 0 || !worker) return;
  const ms = idleMs();
  if (ms <= 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (running || queue.length > 0) { scheduleWorkerIdleTimer(); return; }
    stopWorker().catch(() => undefined);
  }, ms);
  if (typeof idleTimer.unref === 'function') idleTimer.unref();
}

function handleWorkerMessage(line: string): void {
  let msg: { id?: number; type?: string; pdf?: string; message?: string; code?: string };
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'ready') {
    workerReady = true;
    return;
  }
  if (typeof msg.id !== 'number') return;
  const entry = inflight.get(msg.id);
  inflight.delete(msg.id);
  if (!entry) return;
  if (msg.pdf) entry.resolve(Buffer.from(msg.pdf, 'base64'));
  else {
    const err = new Error(msg.message || 'PDF render failed') as Error & { code?: string };
    if (msg.code) err.code = msg.code;
    entry.reject(err);
  }
}

async function stopWorker(): Promise<void> {
  clearWorkerIdleTimer();
  const w = worker;
  worker = null;
  workerReady = false;
  const pendingInflight = [...inflight.values()];
  inflight.clear();
  for (const p of pendingInflight) p.reject(new Error('PDF worker exited'));
  if (!w || w.exitCode !== null || w.signalCode) return;
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    const killTimer = setTimeout(() => { try { w.kill('SIGKILL'); } catch { /* ignore */ } finish(); }, 3000);
    if (typeof killTimer.unref === 'function') killTimer.unref();
    w.once('exit', () => { clearTimeout(killTimer); finish(); });
    try { w.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n'); } catch { try { w.kill('SIGTERM'); } catch { finish(); } }
    setTimeout(() => { try { w.kill('SIGTERM'); } catch { /* ignore */ } }, 1200).unref();
  });
}

function ensureWorker(): Promise<WorkerChild> {
  if (shutdownRequested) return Promise.reject(new Error('PDF_UNAVAILABLE: shutdown in progress'));
  if (worker && worker.exitCode === null && !worker.signalCode) return Promise.resolve(worker);
  if (workerStarting) return workerStarting;
  clearWorkerIdleTimer();
  buffer = '';
  const p = new Promise<WorkerChild>((resolve, reject) => {
    const child = spawn(process.execPath, ['--expose-gc', WORKER_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NODE_ENV: 'production', PDF_WORKER_ISOLATION: 'false', EE_PDF_WORKER_CHILD: '1' },
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        handleWorkerMessage(line);
      }
    });
    // Drain stderr so child never blocks; keep only last line for debugging context.
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', () => undefined);
    child.on('error', (err) => reject(err));
    child.on('spawn', () => {
      worker = child;
      workerReady = true;
      resolve(child);
    });
    child.on('exit', (code, signal) => {
      if (worker === child) { worker = null; workerReady = false; }
      const pending = [...inflight.values()];
      inflight.clear();
      for (const entry of pending) entry.reject(new Error('PDF worker exited unexpectedly'));
      if (running) {
        const r = running; running = null;
        r.reject(new Error(`PDF worker exited (code=${code}, signal=${signal})`));
      }
      if (!shutdownRequested) scheduleWorkerIdleTimer();
    });
  });
  workerStarting = p.finally(() => { workerStarting = null; });
  return workerStarting;
}

function pump(): void {
  if (running || queue.length === 0 || shutdownRequested) {
    if (queue.length === 0 && !running) scheduleWorkerIdleTimer();
    return;
  }
  const item = queue.shift()!;
  if (item.signal?.aborted) { item.reject(new PdfWorkerCancelledError()); pump(); return; }
  running = { ...item, id: nextId++ };
  clearWorkerIdleTimer();
  void (async () => {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (item.signal?.aborted) { lastErr = new PdfWorkerCancelledError(); break; }
      let w: WorkerChild | null = null;
      try {
        w = await ensureWorker();
        const result = await new Promise<Buffer>((resolve, reject) => {
          const id = running!.id;
          const timeout = setTimeout(() => {
            if (inflight.delete(id)) reject(new Error('PDF worker task timed out'));
          }, 45_000);
          if (typeof timeout.unref === 'function') timeout.unref();
          inflight.set(id, {
            resolve: (b) => { clearTimeout(timeout); resolve(b); },
            reject: (err) => { clearTimeout(timeout); reject(err); },
          });
          try { w!.stdin.write(JSON.stringify({ id, input: item.input }) + '\n'); }
          catch (e) { inflight.delete(id); clearTimeout(timeout); reject(e); }
        });
        running = null;
        item.resolve(result);
        pump();
        return;
      } catch (err) {
        lastErr = err;
        await stopWorker().catch(() => undefined);
      }
    }
    running = null;
    item.reject(lastErr instanceof PdfWorkerCancelledError ? lastErr : new Error('PDF_UNAVAILABLE', { cause: lastErr }));
    pump();
  })();
}

export function isWorkerBusyError(e: unknown): boolean {
  return Boolean(e && typeof e === 'object' && (e as { code?: string }).code === 'PDF_BUSY');
}
export function isWorkerCancelledError(e: unknown): boolean {
  return Boolean(e && typeof e === 'object' && (e as { code?: string }).code === 'PDF_CANCELLED');
}

export function renderPdfInWorker(input: DailyPdfInput, signal?: AbortSignal): Promise<Buffer> {
  if (shutdownRequested) return Promise.reject(new Error('PDF_UNAVAILABLE: browser shutdown in progress'));
  if (signal?.aborted) return Promise.reject(new PdfWorkerCancelledError());
  const activeCount = (running ? 1 : 0) + queue.length;
  if (activeCount > maxQueue() && queue.length >= maxQueue()) return Promise.reject(new PdfWorkerBusyError());
  return new Promise<Buffer>((resolve, reject) => {
    const item: PendingItem = { input, resolve, reject, signal };
    if (signal) {
      item.onAbort = () => {
        const idx = queue.indexOf(item);
        if (idx === -1) return; // already running or settled
        queue.splice(idx, 1);
        signal.removeEventListener('abort', item.onAbort!);
        reject(new PdfWorkerCancelledError());
        scheduleWorkerIdleTimer();
      };
      signal.addEventListener('abort', item.onAbort, { once: true });
    }
    queue.push(item);
    pump();
  });
}

export async function warmUpPdfWorker(): Promise<boolean> {
  if (config.isTest || !config.pdfWarmup) return false;
  try { await ensureWorker(); scheduleWorkerIdleTimer(); return true; }
  catch { await stopWorker().catch(() => undefined); return false; }
}

export async function closePdfWorker(options: { permanent?: boolean } = {}): Promise<void> {
  if (options.permanent) {
    shutdownRequested = true;
    for (const q of queue.splice(0)) q.reject(new Error('PDF_UNAVAILABLE: shutdown'));
  }
  await stopWorker();
}

export function getPdfWorkerStats() {
  return {
    running: running ? 1 : 0,
    queued: queue.length,
    hasBrowser: Boolean(worker && worker.exitCode === null),
    browserConnected: Boolean(worker && worker.exitCode === null && workerReady),
    idleTimerActive: idleTimer !== null,
    closing: shutdownRequested,
  };
}
