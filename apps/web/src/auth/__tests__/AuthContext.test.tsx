// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthProvider, useAuth } from '../AuthContext';
import type { CustomFontInfo, Settings, User } from '../../api/types';

const USER: User = { id: 1, username: 'learner', timezone: 'Asia/Shanghai', role: 'user' };
const BASE_SETTINGS: Settings = {
  currentBankId: 1, audioSource: 'auto', explainSource: 'auto', accent: 'us', theme: 'light',
  wordFontScale: 'standard', customFont: null,
  accentPalette: 'valley', motionLevel: 'standard', contourEnabled: true,
};
const FONT_INFO: CustomFontInfo = {
  fileName: 'LXGW.ttf', format: 'ttf', sizeBytes: 2048, updatedAt: '2026-12-27T10:00:00.000Z',
};

class FakeFontFace {
  family: string;
  source: unknown;
  constructor(family: string, source: unknown) { this.family = family; this.source = source; }
  load(): Promise<FakeFontFace> {
    if (faceState.failLoad) return Promise.reject(new Error('字体解析失败'));
    return Promise.resolve(this);
  }
}
const faceState = {
  added: [] as FakeFontFace[],
  deleted: [] as FakeFontFace[],
  failLoad: false,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function fontFileResponse(): Response {
  return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'Content-Type': 'font/ttf' } });
}

type FetchHandler = (method: string, path: string, init?: RequestInit) => Response | Promise<Response> | undefined;

function stubFetch(handler: FetchHandler) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const response = await handler(method, path, init);
    if (!response) throw new Error('Unexpected fetch: ' + method + ' ' + path);
    return response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function Probe() {
  const auth = useAuth();
  return (
    <div>
      <output data-testid="scale">{auth.settings?.wordFontScale ?? 'none'}</output>
      <output data-testid="font-name">{auth.settings?.customFont?.fileName ?? 'none'}</output>
      <output data-testid="font-error">{auth.fontError ?? ''}</output>
      <output data-testid="font-loading">{String(auth.fontLoading)}</output>
      <button type="button" onClick={() => void auth.updateSettings({ wordFontScale: 'xlarge' })}>set-scale</button>
      <button type="button" onClick={() => void auth.updateSettings({ accentPalette: 'ember' })}>set-palette</button>
      <button type="button" onClick={() => void auth.updateSettings({ motionLevel: 'soft' })}>set-motion</button>
      <button type="button" onClick={() => void auth.updateSettings({ contourEnabled: true })}>set-contour</button>
      <button type="button" onClick={() => void auth.uploadFont('NewFont.woff2', 'AQID')}>upload</button>
      <button type="button" onClick={() => void auth.deleteFont()}>delete</button>
      <button type="button" onClick={() => auth.reloadFont()}>reload</button>
      <button type="button" onClick={() => void auth.logout()}>logout</button>
    </div>
  );
}

function renderProbe() {
  return render(<AuthProvider><Probe /></AuthProvider>);
}

beforeEach(() => {
  faceState.added.length = 0;
  faceState.deleted.length = 0;
  faceState.failLoad = false;
  vi.stubGlobal('FontFace', FakeFontFace);
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: {
      add: (face: FakeFontFace) => { faceState.added.push(face); },
      delete: (face: FakeFontFace) => { faceState.deleted.push(face); return true; },
    },
  });
  delete document.documentElement.dataset.wordFont;
  document.documentElement.style.removeProperty('--font-word');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.wordFont;
  document.documentElement.style.removeProperty('--font-word');
});

describe('AuthContext 字号与账号字体', () => {
  it('boot 时补全缺省字号/字体字段，设置 data-word-font，更新字号后同步', async () => {
    const raw: Record<string, unknown> = { ...BASE_SETTINGS };
    delete raw.wordFontScale;
    delete raw.customFont;
    delete raw.accentPalette;
    delete raw.motionLevel;
    delete raw.contourEnabled;
    let current = raw as unknown as Settings;
    const fetchMock = stubFetch((method, path, init) => {
      if (method === 'GET' && path === '/api/auth/me') return json({ user: USER, settings: current, banks: [] });
      if (method === 'PATCH' && path === '/api/settings') {
        const body = JSON.parse(String(init?.body)) as Partial<Settings>;
        current = { ...current, ...body };
        return json({ settings: current });
      }
      return undefined;
    });

    renderProbe();
    await waitFor(() => expect(screen.getByTestId('scale').textContent).toBe('standard'));
    expect(screen.getByTestId('font-name').textContent).toBe('none');
    expect(screen.getByTestId('font-error').textContent).toBe('');
    expect(document.documentElement.dataset.wordFont).toBe('standard');
    expect(document.documentElement.dataset.palette).toBe('valley');
    expect(document.documentElement.dataset.motion).toBe('standard');
    expect(document.documentElement.dataset.contour).toBe('on');
    expect(document.documentElement.style.getPropertyValue('--font-word')).toBe('');
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/settings/font/file')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'set-scale' }));
    await waitFor(() => expect(document.documentElement.dataset.wordFont).toBe('xlarge'));
    expect(screen.getByTestId('scale').textContent).toBe('xlarge');
    const patchCall = fetchMock.mock.calls.find(([, init]) => ((init as RequestInit | undefined)?.method ?? 'GET') === 'PATCH');
    expect(JSON.parse(String((patchCall![1] as RequestInit).body))).toEqual({ wordFontScale: 'xlarge' });
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/settings/font/file')).toBe(false);
  });

  it('boot 应用 data-palette/data-motion/data-contour，更新后同步，登出回退默认', async () => {
    let current: Settings = { ...BASE_SETTINGS, accentPalette: 'wuling', motionLevel: 'lively', contourEnabled: false };
    stubFetch((method, path, init) => {
      if (method === 'GET' && path === '/api/auth/me') return json({ user: USER, settings: current, banks: [] });
      if (method === 'PATCH' && path === '/api/settings') {
        current = { ...current, ...(JSON.parse(String(init?.body)) as Partial<Settings>) };
        return json({ settings: current });
      }
      if (method === 'POST' && path === '/api/auth/logout') return new Response(null, { status: 204 });
      return undefined;
    });

    renderProbe();
    await waitFor(() => expect(document.documentElement.dataset.palette).toBe('wuling'));
    expect(document.documentElement.dataset.motion).toBe('lively');
    expect(document.documentElement.dataset.contour).toBe('off');

    fireEvent.click(screen.getByRole('button', { name: 'set-palette' }));
    await waitFor(() => expect(document.documentElement.dataset.palette).toBe('ember'));
    fireEvent.click(screen.getByRole('button', { name: 'set-motion' }));
    await waitFor(() => expect(document.documentElement.dataset.motion).toBe('soft'));
    fireEvent.click(screen.getByRole('button', { name: 'set-contour' }));
    await waitFor(() => expect(document.documentElement.dataset.contour).toBe('on'));

    fireEvent.click(screen.getByRole('button', { name: 'logout' }));
    await waitFor(() => expect(document.documentElement.dataset.palette).toBe('valley'));
    expect(document.documentElement.dataset.motion).toBe('standard');
    expect(document.documentElement.dataset.contour).toBe('on');
  });

  it('账号字体下载后注册 FontFace 并设置 --font-word，登出时清理', async () => {
    const current: Settings = { ...BASE_SETTINGS, customFont: FONT_INFO };
    stubFetch((method, path) => {
      if (method === 'GET' && path === '/api/auth/me') return json({ user: USER, settings: current, banks: [] });
      if (method === 'GET' && path === '/api/settings/font/file') return fontFileResponse();
      if (method === 'POST' && path === '/api/auth/logout') return new Response(null, { status: 204 });
      return undefined;
    });

    renderProbe();
    await waitFor(() => expect(faceState.added).toHaveLength(1));
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--font-word')).toContain('eeCustomFont'));
    expect(faceState.added[0]!.family).toBe('eeCustomFont');
    expect(faceState.added[0]!.source).toBeInstanceOf(ArrayBuffer);
    expect(screen.getByTestId('font-error').textContent).toBe('');
    expect(screen.getByTestId('font-loading').textContent).toBe('false');

    fireEvent.click(screen.getByRole('button', { name: 'logout' }));
    await waitFor(() => expect(screen.getByTestId('font-name').textContent).toBe('none'));
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--font-word')).toBe(''));
    expect(faceState.deleted).toContain(faceState.added[0]);
    expect(document.documentElement.dataset.wordFont).toBe('standard');
  });

  it('字体加载失败时回退默认字体并暴露 fontError，reloadFont 可重试成功', async () => {
    const current: Settings = { ...BASE_SETTINGS, customFont: FONT_INFO };
    let fail = true;
    stubFetch((method, path) => {
      if (method === 'GET' && path === '/api/auth/me') return json({ user: USER, settings: current, banks: [] });
      if (method === 'GET' && path === '/api/settings/font/file') {
        if (fail) return json({ error: { code: 'FONT_READ_FAILED', message: '字体文件损坏' } }, 500);
        return fontFileResponse();
      }
      return undefined;
    });

    renderProbe();
    await waitFor(() => expect(screen.getByTestId('font-error').textContent).toBe('字体文件损坏'));
    expect(document.documentElement.style.getPropertyValue('--font-word')).toBe('');
    expect(screen.getByTestId('font-name').textContent).toBe('LXGW.ttf');
    expect(faceState.added).toHaveLength(0);

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'reload' }));
    await waitFor(() => expect(faceState.added).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('font-error').textContent).toBe(''));
    expect(document.documentElement.style.getPropertyValue('--font-word')).toContain('eeCustomFont');
  });

  it('uploadFont 成功后加载新字体，deleteFont 后恢复默认', async () => {
    let current: Settings = { ...BASE_SETTINGS };
    let fileDownloads = 0;
    const fetchMock = stubFetch((method, path, init) => {
      if (method === 'GET' && path === '/api/auth/me') return json({ user: USER, settings: current, banks: [] });
      if (method === 'PUT' && path === '/api/settings/font') {
        const body = JSON.parse(String(init?.body)) as { fileName: string };
        current = { ...current, customFont: { ...FONT_INFO, fileName: body.fileName, format: 'woff2', sizeBytes: 4 } };
        return json({ settings: current });
      }
      if (method === 'DELETE' && path === '/api/settings/font') {
        current = { ...current, customFont: null };
        return json({ settings: current });
      }
      if (method === 'GET' && path === '/api/settings/font/file') {
        fileDownloads += 1;
        return fontFileResponse();
      }
      return undefined;
    });

    renderProbe();
    await waitFor(() => expect(screen.getByTestId('scale').textContent).toBe('standard'));
    fireEvent.click(screen.getByRole('button', { name: 'upload' }));
    await waitFor(() => expect(screen.getByTestId('font-name').textContent).toBe('NewFont.woff2'));
    await waitFor(() => expect(faceState.added).toHaveLength(1));
    expect(document.documentElement.style.getPropertyValue('--font-word')).toContain('eeCustomFont');
    expect(fileDownloads).toBeGreaterThanOrEqual(1);
    const putCall = fetchMock.mock.calls.find(([, init]) => ((init as RequestInit | undefined)?.method ?? 'GET') === 'PUT');
    expect(JSON.parse(String((putCall![1] as RequestInit).body))).toEqual({ fileName: 'NewFont.woff2', dataBase64: 'AQID' });

    fireEvent.click(screen.getByRole('button', { name: 'delete' }));
    await waitFor(() => expect(screen.getByTestId('font-name').textContent).toBe('none'));
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--font-word')).toBe(''));
    expect(faceState.deleted).toContain(faceState.added[0]);
  });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const settledPromises: Promise<unknown>[] = [];

function OptimisticProbe() {
  const auth = useAuth();
  const run = (patch: Partial<Settings>) => {
    const p = auth.updateSettings(patch);
    settledPromises.push(p.catch(() => {}));
    void p.catch(() => {});
  };
  return (
    <div>
      <output data-testid="palette">{auth.settings?.accentPalette ?? 'none'}</output>
      <output data-testid="settings-error">{auth.settingsError ?? ''}</output>
      <button type="button" onClick={() => run({ accentPalette: 'ember' })}>opt-ember</button>
      <button type="button" onClick={() => run({ accentPalette: 'wuling' })}>opt-wuling</button>
      <button type="button" onClick={() => run({ theme: 'dark' })}>opt-dark</button>
      <button type="button" onClick={() => void auth.logout()}>opt-logout</button>
    </div>
  );
}

describe('AuthContext 设置乐观更新与并发顺序保护', () => {
  beforeEach(() => { settledPromises.length = 0; });

  it('PATCH 未完成前立即乐观更新配色/主题；旧响应晚到不覆盖新选择', async () => {
    const d1 = deferred<Response>();
    const d2 = deferred<Response>();
    let current: Settings = { ...BASE_SETTINGS };
    const bodies: Partial<Settings>[] = [];
    stubFetch((method, path, init) => {
      if (method === 'GET' && path === '/api/auth/me') return json({ user: USER, settings: current, banks: [] });
      if (method === 'PATCH' && path === '/api/settings') {
        const body = JSON.parse(String(init?.body)) as Partial<Settings>;
        bodies.push(body);
        return bodies.length === 1 ? d1.promise : d2.promise;
      }
      return undefined;
    });

    render(<AuthProvider><OptimisticProbe /></AuthProvider>);
    await waitFor(() => expect(screen.getByTestId('palette').textContent).toBe('valley'));

    fireEvent.click(screen.getByRole('button', { name: 'opt-ember' }));
    expect(screen.getByTestId('palette').textContent).toBe('ember');
    expect(document.documentElement.dataset.palette).toBe('ember');

    fireEvent.click(screen.getByRole('button', { name: 'opt-wuling' }));
    expect(screen.getByTestId('palette').textContent).toBe('wuling');
    expect(document.documentElement.dataset.palette).toBe('wuling');

    // 后发请求先返回：确认 wuling（此时先发请求仍未完成）
    current = { ...BASE_SETTINGS, accentPalette: 'wuling' };
    d2.resolve(json({ settings: current }));
    await waitFor(() => expect(settledPromises).toHaveLength(2));
    await settledPromises[1];
    expect(screen.getByTestId('palette').textContent).toBe('wuling');

    // 先发请求后返回（服务端旧快照 ember）：不得回退新选择，也不覆盖 confirmed 状态
    d1.resolve(json({ settings: { ...BASE_SETTINGS, accentPalette: 'ember' } }));
    await settledPromises[0];
    await new Promise((r) => setTimeout(r, 20));
    expect(document.documentElement.dataset.palette).toBe('wuling');
    expect(screen.getByTestId('palette').textContent).toBe('wuling');
    expect(bodies).toEqual([{ accentPalette: 'ember' }, { accentPalette: 'wuling' }]);
  });

  it('乐观主题立即切换 data-theme；PATCH 失败回滚到最后确认状态并保留错误反馈', async () => {
    let current: Settings = { ...BASE_SETTINGS };
    const errResp = deferred<Response>();
    stubFetch((method, path) => {
      if (method === 'GET' && path === '/api/auth/me') return json({ user: USER, settings: current, banks: [] });
      if (method === 'PATCH' && path === '/api/settings') return errResp.promise;
      return undefined;
    });

    render(<AuthProvider><OptimisticProbe /></AuthProvider>);
    await waitFor(() => expect(screen.getByTestId('palette').textContent).toBe('valley'));
    expect(document.documentElement.dataset.theme).toBe('light');

    fireEvent.click(screen.getByRole('button', { name: 'opt-dark' }));
    expect(screen.getByTestId('palette').textContent).toBe('valley');
    expect(document.documentElement.dataset.theme).toBe('dark');

    errResp.reject(new Error('网络连接失败，请检查后端服务是否已启动'));
    await waitFor(() => expect(document.documentElement.dataset.theme).toBe('light'));
    expect(screen.getByTestId('settings-error').textContent).toContain('网络连接失败');
  });

  it('失败回滚使用 ApiError message，且登出后迟到的 PATCH 响应不污染状态', async () => {
    const pending = deferred<Response>();
    const late = deferred<Response>();
    const patchResponses = [pending.promise, late.promise];
    let logoutDone = false;
    stubFetch((method, path) => {
      if (method === 'GET' && path === '/api/auth/me') return json({ user: USER, settings: { ...BASE_SETTINGS }, banks: [] });
      if (method === 'PATCH' && path === '/api/settings') return patchResponses.shift();
      if (method === 'POST' && path === '/api/auth/logout') { logoutDone = true; return new Response(null, { status: 204 }); }
      return undefined;
    });

    render(<AuthProvider><OptimisticProbe /></AuthProvider>);
    await waitFor(() => expect(screen.getByTestId('palette').textContent).toBe('valley'));

    // First failure rollback to confirmed valley
    fireEvent.click(screen.getByRole('button', { name: 'opt-ember' }));
    expect(document.documentElement.dataset.palette).toBe('ember');
    pending.resolve(json({ error: { code: 'SAVE_FAILED', message: '配色保存失败' } }, 500));
    await waitFor(() => expect(screen.getByTestId('palette').textContent).toBe('valley'));
    expect(document.documentElement.dataset.palette).toBe('valley');
    expect(screen.getByTestId('settings-error').textContent).toBe('配色保存失败');

    // Second pending PATCH, then logout, then late resolve
    fireEvent.click(screen.getByRole('button', { name: 'opt-ember' }));
    expect(document.documentElement.dataset.palette).toBe('ember');
    fireEvent.click(screen.getByRole('button', { name: 'opt-logout' }));
    await waitFor(() => expect(logoutDone).toBe(true));
    late.resolve(json({ settings: { ...BASE_SETTINGS, accentPalette: 'ember' } }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('palette').textContent).toBe('none');
    expect(document.documentElement.dataset.palette).toBe('valley');
  });
});

