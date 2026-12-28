// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, DEFAULT_REQUEST_TIMEOUT_MS, request } from '../client';

function hangingFetch() {
  return vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    const abort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  }));
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('api request timeout', () => {
  it('默认 10s 无响应时抛 code=REQUEST_TIMEOUT 的 ApiError', async () => {
    vi.useFakeTimers();
    const fetchMock = hangingFetch();
    vi.stubGlobal('fetch', fetchMock);

    let settled = false;
    const promise = request('/api/slow');
    const assertion = expect(promise).rejects.toSatisfy((err) => (
      err instanceof ApiError && err.code === 'REQUEST_TIMEOUT' && err.status === 0
    ));
    void promise.finally(() => { settled = true; }).catch(() => {});

    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('api.getSite() 走默认超时，超时时不再无限等待', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', hangingFetch());
    const promise = api.getSite();
    const assertion = expect(promise).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
  });

  it('支持自定义 timeoutMs，并在成功后清理定时器', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })));
    await expect(request<{ ok: boolean }>('/api/fast', { timeoutMs: 500 })).resolves.toEqual({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
  });

  it('调用方 signal 主动取消时保留 AbortError，不误报超时，且清理超时定时器', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', hangingFetch());
    const caller = new AbortController();
    const promise = request('/api/cancel', { signal: caller.signal });
    const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    caller.abort();
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
  });

  it('网络层失败映射为 NETWORK_ERROR，HTTP 错误保留后端 code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await expect(request('/api/down')).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'NOPE', message: '不允许' } }), {
      status: 403, headers: { 'Content-Type': 'application/json' },
    })));
    await expect(request('/api/forbidden')).rejects.toMatchObject({ status: 403, code: 'NOPE', message: '不允许' });
  });
});
