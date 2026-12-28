import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, type DB } from '../src/db/client.ts';
import { config } from '../src/config.ts';
import {
  fetchBuffer,
  fetchWithTimeout,
  readBodyBuffer,
  HttpBodyLimitError,
  MAX_AUDIO_BYTES,
} from '../src/providers/http.ts';
import { lookupDictionary, fetchAudio } from '../src/providers/dictionary.ts';
import { requestAiText } from '../src/services/aiText.ts';
import { requestAiVision } from '../src/services/aiProxy.ts';
import type { ResolvedAiSettings } from '../src/services/aiSettings.ts';
import { audioResponse, readFixtureBuffer } from './data/helpers/fixtures.ts';

interface TestServer {
  url: string;
  close: () => Promise<void>;
}

const servers: TestServer[] = [];
let db: DB;
let tmpCacheDir = '';
const originalAudioCacheDir = config.audioCacheDir;

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<TestServer> {
  const sockets = new Set<import('node:net').Socket>();
  const server = http.createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const entry: TestServer = {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  servers.push(entry);
  return entry;
}

beforeEach(() => {
  db = initDb(':memory:');
  tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-http-audio-'));
  config.audioCacheDir = tmpCacheDir;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  config.audioCacheDir = originalAudioCacheDir;
  db.close();
  if (tmpCacheDir) fs.rmSync(tmpCacheDir, { recursive: true, force: true });
  tmpCacheDir = '';
  while (servers.length > 0) await servers.pop()!.close();
});

describe('HTTP outbound timeout and byte limits', () => {
  it('keeps timeout active after headers while body hangs (fetchWithTimeout.text and fetchBuffer)', async () => {
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('partial-body-');
    });

    const started = Date.now();
    await expect(fetchWithTimeout(`${srv.url}/slow`, { timeoutMs: 150 }).then((r) => r.text()))
      .rejects.toThrow();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(2000);

    const started2 = Date.now();
    await expect(fetchBuffer(`${srv.url}/slow2`, 1024, { timeoutMs: 150 })).rejects.toThrow();
    expect(Date.now() - started2).toBeLessThan(2000);
  });

  it('aborts an oversized chunked body early before reading everything', async () => {
    let pullCount = 0;
    let cancelCalled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(97);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1;
        // Simulates an endless ~100 MB response; should never get close to that.
        if (pullCount > 1600) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() { cancelCalled += 1; },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })));

    await expect(fetchBuffer('https://upstream.test/huge.mp3', MAX_AUDIO_BYTES)).rejects.toBeInstanceOf(HttpBodyLimitError);
    expect(cancelCalled).toBe(1);
    // 2 MiB / 64 KiB = 32 chunks; allow modest stream pre-pull, but far below 1600.
    expect(pullCount).toBeLessThan(100);
  });

  it('rejects oversized content-length up front and cancels body', async () => {
    let cancelled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) { c.enqueue(new Uint8Array(1024)); },
      cancel() { cancelled += 1; },
    });
    const res = new Response(stream, { status: 200, headers: { 'content-length': String(10 * 1024 * 1024) } });
    await expect(readBodyBuffer(res, 4096)).rejects.toBeInstanceOf(HttpBodyLimitError);
    expect(cancelled).toBe(1);
  });

  it('cancels non-2xx response bodies immediately', async () => {
    let cancelled = 0;
    const makeStream = () => new ReadableStream<Uint8Array>({
      pull() { /* never yields */ },
      cancel() { cancelled += 1; },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(makeStream(), { status: 503 })));
    const res = await fetchWithTimeout('https://upstream.test/err');
    expect(res.status).toBe(503);
    expect(cancelled).toBe(1);

    const viaBuffer = await fetchBuffer('https://upstream.test/err2', 1024);
    expect(viaBuffer.ok).toBe(false);
    expect(viaBuffer.status).toBe(503);
  });

  it('cancels non-2xx body on a real local HTTP server', async () => {
    let serverSawClose = false;
    const srv = await startServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/html' });
      res.write('error-start');
      res.on('close', () => { serverSawClose = true; });
    });
    const res = await fetchWithTimeout(`${srv.url}/err`, { timeoutMs: 1000 });
    expect(res.status).toBe(500);
    await vi.waitFor(() => expect(serverSawClose).toBe(true));
  });

  it('dedupes 50 concurrent cold dictionary lookups into 1 upstream call and clears after settle', async () => {
    const youdaoJson = {
      ec: { word: [{ usphone: 'test', trs: [{ tr: [{ l: { i: ['测试释义'] } }] }] }] },
    };
    const fetchMock = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return new Response(JSON.stringify(youdaoJson), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const results = await Promise.all(
      Array.from({ length: 50 }, () => lookupDictionary(db, 'zzcolduniqueword', 'youdao', 'us')),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r.definitions[0]?.zh === '测试释义')).toBe(true);

    // Singleflight entry was removed after settle; DB cache now serves it.
    await lookupDictionary(db, 'zzcolduniqueword', 'youdao', 'us');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('dedupes 50 concurrent cold audio fetches into 1 upstream call', async () => {
    const mp3 = readFixtureBuffer('youdao-apple-us.mp3');
    const fetchMock = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 25));
      return audioResponse(mp3);
    });
    vi.stubGlobal('fetch', fetchMock);

    const results = await Promise.all(
      Array.from({ length: 50 }, () => fetchAudio(db, 'zzcolduniqueaudio', 'lxznjy', 'us')),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r !== null && r.data.equals(mp3))).toBe(true);
  });

  it('aiText aborts oversized stream mid-flight without buffering it all', async () => {
    const settings: ResolvedAiSettings = {
      providerId: 'openai', baseUrl: 'https://ai.test/v1', model: 'gpt-test', apiKey: 'sk-secret',
    };
    let pulled = 0;
    let cancelled = 0;
    const chunk = new TextEncoder().encode('x'.repeat(64 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += 1;
        if (pulled > 200) { c.close(); return; }
        c.enqueue(chunk);
      },
      cancel() { cancelled += 1; },
    });
    const fetchImpl = vi.fn(async () => new Response(stream, { status: 200 }));
    await expect(requestAiText({ settings, prompt: 'hi' }, { fetchImpl }))
      .rejects.toMatchObject({ status: 502, code: 'AI_UPSTREAM_FAILED' });
    expect(cancelled).toBeGreaterThanOrEqual(1);
    expect(pulled).toBeLessThan(60);
  });

  it('aiText and aiVision time out even when body stream ignores signal abort', async () => {
    const settings: ResolvedAiSettings = {
      providerId: 'openai', baseUrl: 'https://ai.test/v1', model: 'gpt-test', apiKey: 'sk-secret',
    };
    const makeHangingStream = () => new ReadableStream<Uint8Array>({
      pull() { return new Promise<void>(() => undefined); },
    });
    const started = Date.now();
    await expect(requestAiText({ settings, prompt: 'hi' }, {
      fetchImpl: async () => new Response(makeHangingStream(), { status: 200 }),
      timeoutMs: 60,
    })).rejects.toMatchObject({ status: 504, code: 'AI_UPSTREAM_TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(2000);

    await expect(requestAiVision({
      settings, imageBase64: 'aGVsbG8=', mimeType: 'image/jpeg',
    }, {
      fetchImpl: async () => new Response(makeHangingStream(), { status: 200 }),
      timeoutMs: 60,
    })).rejects.toMatchObject({ status: 504, code: 'AI_UPSTREAM_TIMEOUT' });
  });
});
