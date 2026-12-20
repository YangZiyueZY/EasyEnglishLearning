// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  api,
  ApiError,
  D1_BOOKMARK_HEADER,
  D1_BOOKMARK_STORAGE_KEY,
  getD1Bookmark,
  saveD1Bookmark,
} from '../client';

function jsonResponse(body: unknown, init: { status?: number; bookmark?: string } = {}): Response {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (init.bookmark !== undefined) headers.set(D1_BOOKMARK_HEADER, init.bookmark);
  return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}

function requestInit(call: unknown[]): RequestInit {
  return (call[1] ?? {}) as RequestInit;
}

function requestHeader(call: unknown[], name: string): string | null {
  return new Headers(requestInit(call).headers).get(name);
}

function bookmarkHeader(call: unknown[]): string | null {
  return requestHeader(call, D1_BOOKMARK_HEADER);
}

beforeEach(() => {
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe('API 客户端 D1 bookmark 透传', () => {
  it('保存响应头里的 bookmark，并在后续请求中回传', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ user: { id: 1 }, settings: {}, banks: [] }, { bookmark: 'bm-1' }))
      .mockResolvedValueOnce(jsonResponse({ settings: {} }));
    vi.stubGlobal('fetch', fetchMock);

    await api.me();
    expect(window.sessionStorage.getItem(D1_BOOKMARK_STORAGE_KEY)).toBe('bm-1');
    expect(bookmarkHeader(fetchMock.mock.calls[0] as unknown[])).toBeNull();

    await api.updateSettings({ theme: 'dark' });
    const second = fetchMock.mock.calls[1] as unknown[];
    expect(second[0]).toBe('/api/settings');
    expect(bookmarkHeader(second)).toBe('bm-1');
    expect(requestHeader(second, 'X-Requested-With')).toBe('easily-english');
    expect(requestHeader(second, 'Content-Type')).toBe('application/json');
    expect(requestInit(second).credentials).toBe('include');
  });

  it('错误响应也保存 bookmark，且错误解析与状态码保持不变', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse(
        { error: { code: 'ALREADY_DECIDED', message: '该词已判定' } },
        { status: 409, bookmark: 'bm-err' },
      ))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.screen(1, 2, 'known')).rejects.toMatchObject({
      name: 'ApiError',
      status: 409,
      code: 'ALREADY_DECIDED',
      message: '该词已判定',
    });
    expect(getD1Bookmark()).toBe('bm-err');

    await api.me();
    expect(bookmarkHeader(fetchMock.mock.calls[1] as unknown[])).toBe('bm-err');
  });

  it('204 响应同样保存 bookmark，返回值保持 undefined', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(null, { status: 204, headers: { [D1_BOOKMARK_HEADER]: 'bm-204' } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.deleteCustomWord(1, 2)).resolves.toBeUndefined();
    expect(getD1Bookmark()).toBe('bm-204');
  });

  it('文件下载与 PDF 继续透传 bookmark，且返回内容和错误处理不变', async () => {
    saveD1Bookmark('bm-before');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([37, 80, 68, 70]), {
        status: 200,
        headers: { 'Content-Type': 'application/pdf', [D1_BOOKMARK_HEADER]: 'bm-pdf' },
      }))
      .mockResolvedValueOnce(new Response('{"words":[]}', {
        status: 200,
        headers: {
          'Content-Disposition': "attachment; filename*=UTF-8''%E8%AF%8D%E5%BA%93.json",
          [D1_BOOKMARK_HEADER]: 'bm-export',
        },
      }));
    vi.stubGlobal('fetch', fetchMock);

    const blob = await api.downloadPdf(1, '2026-12-19', true);
    expect(blob.size).toBe(4);
    expect(blob.type).toBe('application/pdf');
    const pdfCall = fetchMock.mock.calls[0] as unknown[];
    expect(String(pdfCall[0])).toBe('/api/print/pdf?bankId=1&date=2026-12-19&ipa=1');
    expect(bookmarkHeader(pdfCall)).toBe('bm-before');
    expect(requestHeader(pdfCall, 'X-Requested-With')).toBe('easily-english');
    expect(getD1Bookmark()).toBe('bm-pdf');

    const file = await api.exportCustomBank(7, 'json');
    expect(file.filename).toBe('词库.json');
    expect(file.blob.size).toBe('{"words":[]}'.length);
    expect(bookmarkHeader(fetchMock.mock.calls[1] as unknown[])).toBe('bm-pdf');
    expect(getD1Bookmark()).toBe('bm-export');
  });

  it('PDF 错误响应仍抛出 ApiError 并保存 bookmark', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(
      { error: { code: 'PDF_UNAVAILABLE', message: 'PDF 渲染服务暂不可用' } },
      { status: 503, bookmark: 'bm-pdf-err' },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const error = await api.downloadPdf(1, '2026-12-19', false).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 503, code: 'PDF_UNAVAILABLE' });
    expect(getD1Bookmark()).toBe('bm-pdf-err');
  });

  it('登录/登出不复用上一个用户的 bookmark，并保留新响应里的 bookmark', async () => {
    saveD1Bookmark('bm-previous');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ user: { id: 2 }, settings: {}, banks: [] }, { bookmark: 'bm-login' }))
      .mockResolvedValueOnce(new Response(null, { status: 204, headers: { [D1_BOOKMARK_HEADER]: 'bm-logout' } }));
    vi.stubGlobal('fetch', fetchMock);

    await api.login('learner', 'secret');
    expect(bookmarkHeader(fetchMock.mock.calls[0] as unknown[])).toBeNull();
    expect(getD1Bookmark()).toBe('bm-login');

    await api.logout();
    expect(bookmarkHeader(fetchMock.mock.calls[1] as unknown[])).toBeNull();
    expect(getD1Bookmark()).toBeNull();
  });

  it('忽略空值、超长或非法 bookmark，不影响后续请求', async () => {
    saveD1Bookmark('');
    expect(getD1Bookmark()).toBeNull();
    saveD1Bookmark('x'.repeat(4097));
    expect(getD1Bookmark()).toBeNull();
    saveD1Bookmark('bad value');
    expect(getD1Bookmark()).toBeNull();
    saveD1Bookmark('bm-ok');
    expect(getD1Bookmark()).toBe('bm-ok');

    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({ ok: true }, { bookmark: 'y'.repeat(5000) }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await api.me();
    expect(getD1Bookmark()).toBe('bm-ok');
    expect(bookmarkHeader(fetchMock.mock.calls[0] as unknown[])).toBe('bm-ok');
  });

  it('sessionStorage 不可用时请求仍正常完成', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({ user: null }, { bookmark: 'bm-x' }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });

    await expect(api.me()).resolves.toEqual({ user: null });
    expect(bookmarkHeader(fetchMock.mock.calls[0] as unknown[])).toBeNull();
  });
});
