// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SettingsPage } from '../SettingsPage';
import { AuthProvider } from '../../auth/AuthContext';
import { ToastProvider } from '../../components/Toast';
import { api } from '../../api/client';
import type { FontFormat, Settings, User } from '../../api/types';

vi.mock('../../api/client', async () => {
  const actual = await vi.importActual<typeof import('../../api/client')>('../../api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn(),
      updateSettings: vi.fn(),
      uploadFont: vi.fn(),
      deleteFont: vi.fn(),
      getFontFile: vi.fn(),
    },
  };
});

const USER: User = { id: 7, username: 'learner', timezone: 'Asia/Shanghai', role: 'user' };
const BASE_SETTINGS: Settings = {
  currentBankId: 1, audioSource: 'auto', explainSource: 'auto', accent: 'us', theme: 'light',
  wordFontScale: 'standard', customFont: null,
  accentPalette: 'valley', motionLevel: 'standard', contourEnabled: true,
};

class FakeFontFace {
  constructor(_family: string, _source: unknown) {}
  load(): Promise<FakeFontFace> { return Promise.resolve(this); }
}
const fonts = { added: [] as unknown[], deleted: [] as unknown[] };

let state: Settings;

function fontFormatOf(fileName: string): FontFormat {
  return fileName.toLowerCase().split('.').pop() as FontFormat;
}

async function renderPage() {
  render(
    <MemoryRouter>
      <ToastProvider>
        <AuthProvider>
          <SettingsPage />
        </AuthProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { name: '外观' });
}

function selectLabels(): Array<string | null | undefined> {
  return screen.getAllByRole('option').map((option) => option.querySelector('.select-menu__label')?.textContent);
}

beforeEach(() => {
  state = { ...BASE_SETTINGS };
  fonts.added.length = 0;
  fonts.deleted.length = 0;
  vi.stubGlobal('FontFace', FakeFontFace);
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: {
      add: (face: unknown) => { fonts.added.push(face); },
      delete: (face: unknown) => { fonts.deleted.push(face); return true; },
    },
  });
  delete document.documentElement.dataset.wordFont;
  document.documentElement.style.removeProperty('--font-word');

  vi.mocked(api.me).mockImplementation(async () => ({ user: USER, settings: state, banks: [] }));
  vi.mocked(api.updateSettings).mockImplementation(async (patch) => {
    state = { ...state, ...patch };
    return { settings: state };
  });
  vi.mocked(api.getFontFile).mockImplementation(async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'font/ttf' }));
  vi.mocked(api.uploadFont).mockImplementation(async (fileName) => {
    state = {
      ...state,
      customFont: { fileName, format: fontFormatOf(fileName), sizeBytes: 2048, updatedAt: '2026-12-27T12:00:00.000Z' },
    };
    return { settings: state };
  });
  vi.mocked(api.deleteFont).mockImplementation(async () => {
    state = { ...state, customFont: null };
    return { settings: state };
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.wordFont;
  document.documentElement.style.removeProperty('--font-word');
});

describe('SettingsPage 外观：字号与账号字体', () => {
  it('主题配色五选一、动效强度与等高线开关通过 updateSettings 保存', async () => {
    await renderPage();

    const paletteGroup = screen.getByRole('group', { name: /主题配色/ });
    const swatches = within(paletteGroup).getAllByRole('button');
    expect(swatches.map((button) => button.querySelector('.settings-palette__name')?.textContent)).toEqual(['谷地黄', '武陵青', '重燃赤', '浸蓝', '基石蓝']);
    expect(swatches.map((button) => button.getAttribute('data-swatch'))).toEqual(['valley', 'wuling', 'ember', 'abyss', 'foundation']);
    expect(swatches[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(swatches[1]!.getAttribute('aria-pressed')).toBe('false');
    const chipColors = swatches.map((button) => (button.querySelector('.settings-palette__chip') as HTMLElement).style.backgroundColor);
    expect(chipColors).toEqual(['rgb(255, 245, 0)', 'rgb(20, 208, 208)', 'rgb(255, 59, 46)', 'rgb(125, 111, 255)', 'rgb(75, 147, 255)']);

    fireEvent.click(swatches[1]!);
    await waitFor(() => expect(vi.mocked(api.updateSettings)).toHaveBeenCalledWith({ accentPalette: 'wuling' }));
    await waitFor(() => expect(document.documentElement.dataset.palette).toBe('wuling'));
    await waitFor(() => expect(screen.getByRole('group', { name: /主题配色/ }).querySelector('[data-swatch="wuling"]')?.getAttribute('aria-pressed')).toBe('true'));

    const motionTrigger = document.getElementById('settings-motion');
    expect(motionTrigger).toBeTruthy();
    expect(motionTrigger!.textContent).toContain('标准');
    fireEvent.click(motionTrigger!);
    expect(selectLabels()).toEqual(['关闭', '柔和', '标准', '轻快']);
    const off = screen.getAllByRole('option').find((option) => option.querySelector('.select-menu__label')?.textContent === '关闭');
    fireEvent.click(off!);
    await waitFor(() => expect(vi.mocked(api.updateSettings)).toHaveBeenCalledWith({ motionLevel: 'off' }));
    await waitFor(() => expect(document.documentElement.dataset.motion).toBe('off'));
    expect(await screen.findByText(/当前：关闭 · 不使用非必要的过渡与动画/)).toBeTruthy();

    const contour = screen.getByRole('checkbox', { name: /等高线背景/ }) as HTMLInputElement;
    expect(contour.checked).toBe(true);
    fireEvent.click(contour);
    await waitFor(() => expect(vi.mocked(api.updateSettings)).toHaveBeenCalledWith({ contourEnabled: false }));
    await waitFor(() => expect(document.documentElement.dataset.contour).toBe('off'));
    expect((screen.getByRole('checkbox', { name: /等高线背景/ }) as HTMLInputElement).checked).toBe(false);
  });

  it('提供四档字号与单词预览，切换后调用 updateSettings 并同步 data-word-font', async () => {
    await renderPage();

    expect(document.querySelector('.settings-word-preview__word')?.textContent).toBe('serendipity');
    expect(document.querySelector('.settings-word-preview__phonetic')?.textContent).toBe('/ˌserənˈdɪpəti/');
    expect(document.querySelector('.settings-word-preview__zh')?.textContent).toContain('意外发现');
    expect(screen.getByText(/按档位放大单词卡、词典、速查与弹窗/)).toBeTruthy();

    const trigger = document.getElementById('settings-word-scale');
    expect(trigger).toBeTruthy();
    expect(trigger!.textContent).toContain('标准');
    fireEvent.click(trigger!);
    expect(selectLabels()).toEqual(['标准', '大', '特大', '超大']);
    const large = screen.getAllByRole('option').find((option) => option.querySelector('.select-menu__label')?.textContent === '大');
    expect(large).toBeTruthy();
    fireEvent.click(large!);

    await waitFor(() => expect(vi.mocked(api.updateSettings)).toHaveBeenCalledWith({ wordFontScale: 'large' }));
    await waitFor(() => expect(document.documentElement.dataset.wordFont).toBe('large'));
    expect(await screen.findByText(/当前：大 · 约放大 1.12 倍/)).toBeTruthy();
  });

  it('展示当前字体的文件名/格式/大小，删除后恢复默认字体', async () => {
    state = {
      ...BASE_SETTINGS,
      customFont: { fileName: 'LXGW WenKai.ttf', format: 'ttf', sizeBytes: 2 * 1024 * 1024, updatedAt: '2026-12-27T10:00:00.000Z' },
    };
    await renderPage();

    expect(await screen.findByText('LXGW WenKai.ttf')).toBeTruthy();
    expect(screen.getByText('TTF')).toBeTruthy();
    expect(screen.getByText('2 MB')).toBeTruthy();
    expect(screen.getByText('自定义字体')).toBeTruthy();
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--font-word')).toContain('eeCustomFont'));

    fireEvent.click(screen.getByRole('button', { name: /删除字体并恢复默认/ }));
    await waitFor(() => expect(vi.mocked(api.deleteFont)).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText('默认字体')).toBeTruthy());
    expect(await screen.findByText('已删除账号字体，恢复默认字体')).toBeTruthy();
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--font-word')).toBe(''));
    expect(screen.queryByText('LXGW WenKai.ttf')).toBeNull();
  });

  it('上传：校验扩展名与 10MB 上限，授权勾选后才可上传，提交 base64 并显示上传中状态', async () => {
    await renderPage();
    const input = screen.getByLabelText('选择自定义字体文件') as HTMLInputElement;

    fireEvent.change(input, { target: { files: [new File(['x'], 'notes.txt', { type: 'text/plain' })] } });
    expect(await screen.findByText(/仅支持 \.ttf、\.otf、\.woff、\.woff2 字体文件/)).toBeTruthy();
    expect(screen.queryByText('待上传')).toBeNull();

    const tooBig = new File(['x'], 'huge.woff2', { type: 'font/woff2' });
    Object.defineProperty(tooBig, 'size', { value: 10 * 1024 * 1024 + 1 });
    fireEvent.change(input, { target: { files: [tooBig] } });
    expect(await screen.findByText(/字体文件超过 10 MB 上限/)).toBeTruthy();
    expect(vi.mocked(api.uploadFont)).not.toHaveBeenCalled();

    const good = new File(['font-bytes'], 'MyFont.ttf', { type: 'font/ttf' });
    fireEvent.change(input, { target: { files: [good] } });
    expect(await screen.findByText('MyFont.ttf')).toBeTruthy();
    expect(screen.getByText(/待上传/)).toBeTruthy();
    expect(screen.queryByText(/字体文件超过 10 MB 上限/)).toBeNull();

    const uploadButton = screen.getByRole('button', { name: '上传并启用' }) as HTMLButtonElement;
    expect(uploadButton.disabled).toBe(true);
    const consent = screen.getByRole('checkbox', { name: /我确认拥有该字体的使用授权/ }) as HTMLInputElement;
    fireEvent.click(consent);
    expect(consent.checked).toBe(true);
    expect(uploadButton.disabled).toBe(false);

    let release!: (value: { settings: Settings }) => void;
    vi.mocked(api.uploadFont).mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    fireEvent.click(uploadButton);
    const busyButton = await screen.findByRole('button', { name: /正在上传并校验字体/ });
    expect((busyButton as HTMLButtonElement).disabled).toBe(true);
    const uploadCall = vi.mocked(api.uploadFont).mock.calls[0];
    expect(uploadCall?.[0]).toBe('MyFont.ttf');
    expect(uploadCall?.[1]).toBe(btoa('font-bytes'));

    const nextSettings: Settings = {
      ...state,
      customFont: { fileName: 'MyFont.ttf', format: 'ttf', sizeBytes: 9, updatedAt: '2026-12-27T12:00:00.000Z' },
    };
    await act(async () => { release({ settings: nextSettings }); });
    expect(await screen.findByText('账号字体已上传并应用')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('MyFont.ttf')).toBeTruthy());
    expect(screen.queryByText('待上传')).toBeNull();
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--font-word')).toContain('eeCustomFont'));
  });

  it('账号字体加载失败时提示并回退默认字体，可重试加载', async () => {
    state = {
      ...BASE_SETTINGS,
      customFont: { fileName: 'Broken.otf', format: 'otf', sizeBytes: 4096, updatedAt: '2026-12-27T10:00:00.000Z' },
    };
    vi.mocked(api.getFontFile).mockRejectedValueOnce(new Error('字体文件读取失败'));
    await renderPage();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('自定义字体未能应用，已回退到默认字体');
    expect(alert.textContent).toContain('字体文件读取失败');
    expect(screen.getByText('加载失败 · 已回退默认')).toBeTruthy();
    expect(document.documentElement.style.getPropertyValue('--font-word')).toBe('');

    vi.mocked(api.getFontFile).mockResolvedValue(new Blob([new Uint8Array([1, 2, 3])], { type: 'font/otf' }));
    fireEvent.click(within(alert).getByRole('button', { name: /重试加载/ }));
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--font-word')).toContain('eeCustomFont'));
    await waitFor(() => expect(screen.queryByText('加载失败 · 已回退默认')).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
