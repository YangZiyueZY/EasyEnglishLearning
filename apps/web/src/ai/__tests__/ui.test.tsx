// @vitest-environment jsdom
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AiSettingsPage } from '../../pages/AiSettingsPage';
import { ImageExtractDialog } from '../../components/ImageExtractDialog';
import { ToastProvider } from '../../components/Toast';
import { AI_CONFIG_STORAGE_KEY } from '../index';

function fakeResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function renderSettings() {
  return render(
    <StrictMode>
      <MemoryRouter>
        <ToastProvider>
          <AiSettingsPage />
        </ToastProvider>
      </MemoryRouter>
    </StrictMode>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('AiSettingsPage', () => {
  it('显示 7 个提供商、Key 显示切换、自动拉取模型、保存与清除', async () => {
    const fetchMock = vi.fn(async () => fakeResponse({ data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-4o' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const { container } = renderSettings();

    expect(screen.getByRole('heading', { name: 'AI 识图设置' })).toBeTruthy();
    expect(container.querySelectorAll('input[name="ai-provider"]').length).toBe(7);
    expect(screen.getByRole('heading', { name: '本地配置优先' })).toBeTruthy();
    expect(container.textContent).toContain(AI_CONFIG_STORAGE_KEY);

    const keyInput = container.querySelector('#ai-api-key') as HTMLInputElement;
    expect(keyInput).toBeTruthy();
    expect(keyInput.type).toBe('password');
    fireEvent.click(screen.getByRole('button', { name: '显示 API Key' }));
    expect(keyInput.type).toBe('text');
    fireEvent.click(screen.getByRole('button', { name: '隐藏 API Key' }));
    expect(keyInput.type).toBe('password');

    fireEvent.change(keyInput, { target: { value: 'sk-ui-test' } });
    fireEvent.blur(keyInput);
    await waitFor(() => {
      expect(container.querySelector('#ai-model-select')).toBeTruthy();
    });
    expect(fetchMock).toHaveBeenCalled();
    const urls = fetchMock.mock.calls.map((call) => String((call as unknown[])[0]));
    expect(urls).toContain('https://api.openai.com/v1/models');
    expect(urls.every((url) => !url.includes('sk-ui-test'))).toBe(true);
    const select = container.querySelector('#ai-model-select') as HTMLButtonElement;
    expect(select).toBeTruthy();
    fireEvent.click(select);
    expect(screen.getAllByRole('option')).toHaveLength(3);
    fireEvent.keyDown(select, { key: 'Escape' });

    const form = container.querySelector('form') as HTMLFormElement;
    fireEvent.submit(form);
    const raw = window.localStorage.getItem(AI_CONFIG_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const saved = JSON.parse(raw ?? '{}') as {
      activeProvider: string;
      profiles: { openai: { apiKey: string; model: string; models: string[] } };
    };
    expect(saved.activeProvider).toBe('openai');
    expect(saved.profiles.openai.apiKey).toBe('sk-ui-test');
    expect(saved.profiles.openai.model).toBe('gpt-4o-mini');
    expect(saved.profiles.openai.models).toEqual(['gpt-4o-mini', 'gpt-4o']);
    await waitFor(() => {
      expect(screen.getByText(/已就绪/)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: '清除本地配置' }));
    fireEvent.click(screen.getByRole('button', { name: '确认清除' }));
    expect(window.localStorage.getItem(AI_CONFIG_STORAGE_KEY)).toBeNull();
    await waitFor(() => {
      expect(screen.getByText(/尚未填写 OpenAI 的 API Key/)).toBeTruthy();
    });
  });

  it('StrictMode 下挂载时已有 Key 会自动拉取模型列表（密钥不出现在 URL）', async () => {
    window.localStorage.setItem(
      AI_CONFIG_STORAGE_KEY,
      JSON.stringify({ activeProvider: 'deepseek', profiles: { deepseek: { apiKey: 'sk-ds-ui', model: 'deepseek-chat' } } }),
    );
    const fetchMock = vi.fn(async () => fakeResponse({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const { container } = renderSettings();

    await waitFor(() => {
      expect(container.querySelector('#ai-model-select')).toBeTruthy();
    });
    const select = container.querySelector('#ai-model-select') as HTMLButtonElement;
    expect(select).toBeTruthy();
    fireEvent.click(select);
    expect(screen.getAllByRole('option')).toHaveLength(3);
    fireEvent.keyDown(select, { key: 'Escape' });
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    const urls = fetchMock.mock.calls.map((call) => String((call as unknown[])[0]));
    expect(urls.filter((url) => url === 'https://api.deepseek.com/models').length).toBeGreaterThanOrEqual(1);
    expect(urls.every((url) => url === 'https://api.deepseek.com/models' || url === '/api/ai/defaults')).toBe(true);
    expect(urls.every((url) => !url.includes('sk-ds-ui'))).toBe(true);
  });

  it('切换提供商后可手动输入自定义 Base URL 与模型，保存后生效', () => {
    const { container } = renderSettings();
    const customRadio = container.querySelector('input[name="ai-provider"][value="custom"]') as HTMLInputElement;
    expect(customRadio).toBeTruthy();
    fireEvent.click(customRadio);
    const baseInput = container.querySelector('#ai-base-url') as HTMLInputElement;
    expect(baseInput).toBeTruthy();
    fireEvent.change(baseInput, { target: { value: 'http://localhost:11434/v1' } });
    const modelInput = container.querySelector('#ai-model') as HTMLInputElement;
    fireEvent.change(modelInput, { target: { value: 'llava' } });
    const form = container.querySelector('form') as HTMLFormElement;
    fireEvent.submit(form);
    const raw = window.localStorage.getItem(AI_CONFIG_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const saved = JSON.parse(raw ?? '{}') as {
      activeProvider: string;
      profiles: { custom: { apiKey: string; baseUrl: string; model: string } };
    };
    expect(saved.activeProvider).toBe('custom');
    expect(saved.profiles.custom).toEqual({ apiKey: '', baseUrl: 'http://localhost:11434/v1', model: 'llava' });
  });
});

describe('ImageExtractDialog', () => {
  it('未配置本地 AI 且站点默认不可用时显示说明与前往 AI 配置的链接，关闭时调用 onClose', async () => {
    const onClose = vi.fn();
    const onAddWords = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => fakeResponse({ defaults: { available: false, providerId: null, model: null } })));
    render(
      <MemoryRouter>
        <ImageExtractDialog open onClose={onClose} onAddWords={onAddWords} />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/AI 配置未完成/)).toBeTruthy();
    const link = screen.getByRole('link', { name: '前往 AI 配置' });
    expect(link.getAttribute('href')).toBe('/wordbooks/ai');
    expect(screen.getByRole('dialog', { name: '图片识词' })).toBeTruthy();

    const closeButtons = screen.getAllByRole('button', { name: '关闭' });
    fireEvent.click(closeButtons[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onAddWords).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(AI_CONFIG_STORAGE_KEY)).toBeNull();
  });

  it('本地未配置而管理员默认可用时展示服务端代理来源', async () => {
    const onClose = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => fakeResponse({ defaults: { available: true, providerId: 'deepseek', model: 'deepseek-chat' } })));
    render(
      <MemoryRouter>
        <ImageExtractDialog open onClose={onClose} onAddWords={vi.fn()} />
      </MemoryRouter>,
    );
    expect(await screen.findByText('管理员默认配置 · 经本站服务端代理')).toBeTruthy();
    expect(screen.getByText('DeepSeek · deepseek-chat')).toBeTruthy();
    expect(screen.queryByText(/AI 配置未完成/)).toBeNull();
    expect(screen.getByText(/图片会经本站服务端转发给管理员配置的 AI 提供商/)).toBeTruthy();
  });
});
