export const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** Hard cap for a single outbound request; contract requires <= 6s. */
export const REQUEST_TIMEOUT_MS = 5000;
export const MAX_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 2 * 1024 * 1024;

export interface FetchOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface FetchBufferResult {
  ok: boolean;
  status: number;
  contentType: string;
  data: Buffer;
}

/** Thrown when a response body exceeds the configured byte cap before it is fully buffered. */
export class HttpBodyLimitError extends Error {
  readonly code = 'HTTP_BODY_LIMIT';
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    super(`HTTP response body exceeds ${maxBytes} bytes`);
    this.name = 'HttpBodyLimitError';
    this.maxBytes = maxBytes;
  }
}

/** Thrown when the timeout fires while the response body is still streaming. */
export class HttpBodyTimeoutError extends Error {
  readonly code = 'HTTP_BODY_TIMEOUT';
  constructor() {
    super('HTTP response body read timed out');
    this.name = 'HttpBodyTimeoutError';
  }
}

interface ResponseGuard {
  signal: AbortSignal;
  finish: () => void;
}

const responseGuards = new WeakMap<Response, ResponseGuard>();

async function cancelBodyQuietly(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return;
  try {
    await body.cancel();
  } catch {
    /* body may already be locked, cancelled, or errored */
  }
}

function readWithSignal(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return reader.read();
  if (signal.aborted) return Promise.reject(new HttpBodyTimeoutError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new HttpBodyTimeoutError());
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Server-side HTTP GET with a hard timeout that covers body consumption, not
 * just the response headers. The timer stays alive until the returned response
 * body reaches EOF or is cancelled (res.text()/json()/arrayBuffer() all consume
 * the wrapped stream). Non-2xx bodies are cancelled immediately.
 */
export async function fetchWithTimeout(url: string, options: FetchOptions = {}): Promise<Response> {
  const timeoutMs = Math.max(1, Math.min(options.timeoutMs ?? REQUEST_TIMEOUT_MS, 6000));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent': USER_AGENT,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...options.headers,
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      clearTimer();
      await cancelBodyQuietly(res.body);
      return res;
    }

    if (!res.body) {
      clearTimer();
      return res;
    }

    const upstreamReader = res.body.getReader();
    let settled = false;
    const wrappedBody = new ReadableStream<Uint8Array>({
      async pull(streamController) {
        if (settled) return;
        try {
          const { done, value } = await readWithSignal(upstreamReader, controller.signal);
          if (settled) return;
          if (done) {
            settled = true;
            clearTimer();
            try { upstreamReader.releaseLock(); } catch { /* ignore */ }
            streamController.close();
            return;
          }
          if (value && value.byteLength > 0) streamController.enqueue(value);
        } catch (error) {
          if (settled) return;
          settled = true;
          clearTimer();
          try { await upstreamReader.cancel(error); } catch { /* ignore */ }
          try { upstreamReader.releaseLock(); } catch { /* ignore */ }
          streamController.error(error);
        }
      },
      async cancel(reason) {
        if (settled) {
          clearTimer();
          return;
        }
        settled = true;
        clearTimer();
        try { await upstreamReader.cancel(reason); } catch { /* ignore */ }
        try { upstreamReader.releaseLock(); } catch { /* ignore */ }
      },
    });

    const wrappedRes = new Response(wrappedBody, {
      status: res.status,
      statusText: res.statusText,
      headers: new Headers(res.headers),
    });
    try {
      Object.defineProperty(wrappedRes, 'url', { value: res.url, configurable: true });
    } catch {
      /* url is informational only */
    }
    responseGuards.set(wrappedRes, { signal: controller.signal, finish: clearTimer });
    return wrappedRes;
  } catch (error) {
    clearTimer();
    throw error;
  }
}

/**
 * Read a response body into a Buffer while enforcing maxBytes as chunks arrive.
 * Aborts/cancels the reader as soon as the cap is exceeded or the signal aborts.
 */
export async function readBodyBuffer(res: Response, maxBytes: number): Promise<Buffer> {
  const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : 0;
  const guard = responseGuards.get(res);
  const finish = () => guard?.finish();
  const signal = guard?.signal;

  const contentLengthRaw = res.headers.get('content-length');
  if (contentLengthRaw !== null && contentLengthRaw.trim() !== '') {
    const contentLength = Number(contentLengthRaw);
    if (Number.isFinite(contentLength) && contentLength > limit) {
      await cancelBodyQuietly(res.body);
      finish();
      throw new HttpBodyLimitError(limit);
    }
  }

  if (!res.body) {
    finish();
    return Buffer.alloc(0);
  }

  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await readWithSignal(reader, signal);
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > limit) {
        try { await reader.cancel(); } catch { /* ignore */ }
        throw new HttpBodyLimitError(limit);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
  } catch (error) {
    try { await reader.cancel(error); } catch { /* ignore */ }
    throw error;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
    finish();
  }
}

/**
 * Fetch a URL and read its body with a byte cap under one shared timeout.
 * Non-2xx responses cancel their bodies and return an empty data buffer.
 */
export async function fetchBuffer(
  url: string,
  maxBytes: number,
  options: FetchOptions = {},
): Promise<FetchBufferResult> {
  const res = await fetchWithTimeout(url, options);
  const contentType = res.headers.get('content-type') ?? '';
  if (!res.ok) {
    await cancelBodyQuietly(res.body);
    return { ok: false, status: res.status, contentType, data: Buffer.alloc(0) };
  }
  const data = await readBodyBuffer(res, maxBytes);
  return { ok: true, status: res.status, contentType, data };
}
