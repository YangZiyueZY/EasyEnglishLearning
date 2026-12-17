// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AI_CONFIG_CHANGE_EVENT,
  AI_CONFIG_STORAGE_KEY,
  AiError,
  clearAiConfig,
  createDefaultAiConfig,
  getActiveRuntime,
  isProfileConfigured,
  profileProblems,
  readAiConfig,
  sanitizeAiConfig,
  subscribeAiConfig,
  writeAiConfig,
} from '../index';

beforeEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('AI 配置本地存取', () => {
  it('空存储时返回默认配置', () => {
    expect(readAiConfig()).toEqual({ activeProvider: 'openai', profiles: {} });
  });

  it('损坏 JSON、非对象或存储异常时回退默认配置，不抛错', () => {
    window.localStorage.setItem(AI_CONFIG_STORAGE_KEY, '{not json');
    expect(readAiConfig()).toEqual(createDefaultAiConfig());

    window.localStorage.setItem(AI_CONFIG_STORAGE_KEY, '[]');
    expect(readAiConfig()).toEqual(createDefaultAiConfig());

    window.localStorage.setItem(AI_CONFIG_STORAGE_KEY, '"text"');
    expect(readAiConfig()).toEqual(createDefaultAiConfig());

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    expect(readAiConfig()).toEqual(createDefaultAiConfig());
  });

  it('sanitizeAiConfig 忽略未知 provider、未知字段与非法类型', () => {
    const raw = {
      activeProvider: 'unknown',
      extra: 'drop-me',
      profiles: {
        deepseek: {
          apiKey: '  sk-deep  ',
          model: ' deepseek-chat ',
          models: ['a', 'a', '', 42, 'b'],
          modelsFetchedAt: '2026-12-17T10:00:00.000Z',
          unknown: 1,
        },
        openai: {
          apiKey: 123,
          baseUrl: 'https://example.com/v1///',
          models: 'nope',
          modelsFetchedAt: 'bad-date',
        },
        qwen: null,
        unknown: { apiKey: 'sk-nope' },
      },
    };
    const clean = sanitizeAiConfig(raw);
    expect(clean.activeProvider).toBe('openai');
    expect(Object.keys(clean.profiles).sort()).toEqual(['deepseek', 'openai']);
    expect(clean.profiles.deepseek).toEqual({
      apiKey: 'sk-deep',
      model: 'deepseek-chat',
      models: ['a', 'b'],
      modelsFetchedAt: '2026-12-17T10:00:00.000Z',
    });
    expect(clean.profiles.openai).toEqual({
      apiKey: '',
      baseUrl: 'https://example.com/v1',
    });
    expect((clean as unknown as Record<string, unknown>).extra).toBeUndefined();
    expect((clean.profiles as Record<string, unknown>).unknown).toBeUndefined();
  });

  it('忽略原型污染键', () => {
    const polluted = JSON.parse('{"profiles":{"__proto__":{"apiKey":"sk-proto"},"openai":{"apiKey":"sk-ok"}}}') as unknown;
    const clean = sanitizeAiConfig(polluted);
    expect(Object.keys(clean.profiles)).toEqual(['openai']);
    expect(({} as Record<string, unknown>).apiKey).toBeUndefined();
    expect(Object.getPrototypeOf(clean.profiles)).toBe(Object.prototype);
  });

  it('保存后读取往返一致，并规范化空白与末尾斜杠', () => {
    const written = writeAiConfig({
      activeProvider: 'custom',
      profiles: {
        custom: { apiKey: '', baseUrl: 'http://localhost:11434/v1/', model: ' qwen2.5vl:7b ' },
        deepseek: {
          apiKey: ' sk-test-secret ',
          model: 'deepseek-chat',
          models: ['deepseek-chat', 'deepseek-reasoner'],
          modelsFetchedAt: '2026-12-17T10:00:00.000Z',
        },
      },
    });

    expect(written.profiles.custom).toEqual({
      apiKey: '',
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen2.5vl:7b',
    });
    expect(written.profiles.deepseek?.apiKey).toBe('sk-test-secret');

    const storedRaw = window.localStorage.getItem(AI_CONFIG_STORAGE_KEY);
    expect(storedRaw).toBeTruthy();
    const stored = JSON.parse(storedRaw ?? '{}') as { activeProvider: string; profiles: Record<string, { baseUrl?: string }> };
    expect(stored.activeProvider).toBe('custom');
    expect(stored.profiles.custom.baseUrl).toBe('http://localhost:11434/v1');

    expect(readAiConfig()).toEqual(written);
  });

  it('保存/读取/清除不写 console', () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method));
    writeAiConfig({ activeProvider: 'openai', profiles: { openai: { apiKey: 'sk-no-log', model: 'gpt-4o-mini' } } });
    readAiConfig();
    clearAiConfig();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('保存失败时抛出中文错误且不包含 API Key', () => {
    const secret = 'sk-super-secret-value';
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });

    let caught: unknown;
    try {
      writeAiConfig({ activeProvider: 'openai', profiles: { openai: { apiKey: secret, model: 'gpt-4o-mini' } } });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AiError);
    expect((caught as AiError).code).toBe('storage');
    expect((caught as AiError).message).toMatch(/保存失败/);
    expect((caught as AiError).message).toMatch(/本地存储/);
    expect((caught as AiError).message).not.toContain(secret);
  });

  it('清除配置会删除 localStorage 键、触发通知并通知订阅者', () => {
    writeAiConfig({ activeProvider: 'deepseek', profiles: { deepseek: { apiKey: 'sk-x', model: 'deepseek-chat' } } });

    const events: string[] = [];
    const onChange = () => { events.push('change'); };
    window.addEventListener(AI_CONFIG_CHANGE_EVENT, onChange);
    const seen: string[] = [];
    const unsubscribe = subscribeAiConfig((config) => { seen.push(config.activeProvider); });

    clearAiConfig();

    window.removeEventListener(AI_CONFIG_CHANGE_EVENT, onChange);
    unsubscribe();

    expect(window.localStorage.getItem(AI_CONFIG_STORAGE_KEY)).toBeNull();
    expect(readAiConfig()).toEqual(createDefaultAiConfig());
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(seen).toEqual(['openai']);
  });

  it('清除失败时抛出中文错误', () => {
    writeAiConfig({ activeProvider: 'openai', profiles: { openai: { apiKey: 'sk-x', model: 'gpt-4o-mini' } } });
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    let caught: unknown;
    try {
      clearAiConfig();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AiError);
    expect((caught as AiError).code).toBe('storage');
    expect((caught as AiError).message).toMatch(/清除失败/);
  });

  it('读取时兼容合法 activeProvider 但 profile 字段类型非法的情况', () => {
    window.localStorage.setItem(
      AI_CONFIG_STORAGE_KEY,
      JSON.stringify({
        activeProvider: 'gemini',
        profiles: { gemini: { apiKey: 5, baseUrl: 7, model: null, models: 'x' } },
      }),
    );
    expect(readAiConfig()).toEqual({ activeProvider: 'gemini', profiles: {} });
  });
});

describe('AI 配置校验与生效配置', () => {
  it('官方 provider 必须有 API Key，默认模型可用', () => {
    expect(profileProblems('openai', undefined)).toEqual(['尚未填写 OpenAI 的 API Key']);
    expect(isProfileConfigured('openai', { apiKey: 'sk-test' })).toBe(true);
    expect(isProfileConfigured('openai', { apiKey: '   ' })).toBe(false);
    expect(profileProblems('openai', { apiKey: 'sk-test' }).some((p) => p.includes('模型'))).toBe(false);
  });

  it('自定义接口必须有 Base URL 与模型，API Key 可留空', () => {
    expect(isProfileConfigured('custom', { apiKey: '', baseUrl: 'http://localhost:11434/v1', model: 'llava' })).toBe(true);
    expect(isProfileConfigured('custom', { apiKey: '', model: 'llava' })).toBe(false);
    expect(profileProblems('custom', { apiKey: '', model: 'llava' })).toContain('尚未填写 Base URL');
    expect(profileProblems('custom', { apiKey: '', baseUrl: 'http://localhost:11434/v1', model: '' })).toContain('尚未选择或填写模型');
    expect(profileProblems('custom', { apiKey: '', baseUrl: 'http://localhost:3000/v1?key=abc', model: 'llava' }).some((p) => p.includes('查询参数'))).toBe(true);
    expect(isProfileConfigured('custom', { apiKey: '', baseUrl: 'ftp://localhost/v1', model: 'llava' })).toBe(false);
  });

  it('Base URL 只允许 http(s) 且不能带查询参数', () => {
    expect(profileProblems('openai', { apiKey: 'sk', baseUrl: 'ftp://x' }).some((p) => p.includes('http'))).toBe(true);
    expect(isProfileConfigured('openai', { apiKey: 'sk', baseUrl: 'https://proxy.example.com/v1' })).toBe(true);
  });

  it('getActiveRuntime 返回当前生效 provider、模型与问题列表', () => {
    const ready = getActiveRuntime({ activeProvider: 'deepseek', profiles: { deepseek: { apiKey: 'sk-ds' } } });
    expect(ready.ready).toBe(true);
    expect(ready.model).toBe('deepseek-chat');
    expect(ready.problems).toEqual([]);

    const missing = getActiveRuntime({ activeProvider: 'custom', profiles: {} });
    expect(missing.ready).toBe(false);
    expect(missing.problems).toEqual(expect.arrayContaining(['尚未填写 Base URL', '尚未选择或填写模型']));
  });
});
