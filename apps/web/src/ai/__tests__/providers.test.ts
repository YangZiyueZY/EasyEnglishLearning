import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiError,
  PROVIDERS,
  PROVIDER_IDS,
  buildModelsRequest,
  buildVisionRequest,
  fetchModels,
  parseModelsResponse,
  parseVisionResponse,
  requestVision,
  resolveModel,
  type ProviderId,
} from '../index';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function mockFetch() {
  const fn = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  vi.stubGlobal('fetch', fn);
  return fn;
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

async function captureError(promise: Promise<unknown>): Promise<AiError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof AiError) return err;
    throw err;
  }
  throw new Error('expected promise to reject');
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Provider 定义与请求构造', () => {
  it('定义 7 个 provider 及默认地址、模型与内置候选', () => {
    expect([...PROVIDER_IDS]).toEqual(['openai', 'anthropic', 'gemini', 'deepseek', 'qwen', 'zhipu', 'custom']);
    expect(PROVIDERS.openai.defaultBaseUrl).toBe('https://api.openai.com/v1');
    expect(PROVIDERS.anthropic.defaultBaseUrl).toBe('https://api.anthropic.com');
    expect(PROVIDERS.gemini.defaultBaseUrl).toBe('https://generativelanguage.googleapis.com');
    expect(PROVIDERS.deepseek.defaultBaseUrl).toBe('https://api.deepseek.com');
    expect(PROVIDERS.qwen.defaultBaseUrl).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1');
    expect(PROVIDERS.zhipu.defaultBaseUrl).toBe('https://open.bigmodel.cn/api/paas/v4');
    expect(PROVIDERS.custom.requiresBaseUrl).toBe(true);
    expect(PROVIDERS.custom.keyOptional).toBe(true);
    expect(PROVIDERS.custom.defaultBaseUrl).toBe('');
    expect(PROVIDERS.qwen.candidates.length).toBeGreaterThan(0);
    expect(PROVIDERS.zhipu.candidates.length).toBeGreaterThan(0);
    for (const id of PROVIDER_IDS) {
      expect(PROVIDERS[id].id).toBe(id);
      expect(PROVIDERS[id].name.length).toBeGreaterThan(0);
    }
  });

  it('OpenAI 兼容 provider 使用 /models 与 Bearer 头，密钥不进入 URL', () => {
    const key = 'sk-test-secret';
    const cases: Array<[ProviderId, string]> = [
      ['openai', 'https://api.openai.com/v1/models'],
      ['deepseek', 'https://api.deepseek.com/models'],
      ['qwen', 'https://dashscope.aliyuncs.com/compatible-mode/v1/models'],
      ['zhipu', 'https://open.bigmodel.cn/api/paas/v4/models'],
    ];
    for (const [providerId, url] of cases) {
      const req = buildModelsRequest({ providerId, apiKey: key });
      expect(req.method).toBe('GET');
      expect(req.url).toBe(url);
      expect(req.headers.Authorization).toBe('Bearer ' + key);
      expect(req.url).not.toContain(key);
    }
  });

  it('自定义 OpenAI 兼容接口使用用户 Base URL，API Key 可留空', () => {
    const keyless = buildModelsRequest({ providerId: 'custom', baseUrl: 'http://localhost:11434/v1/', apiKey: '' });
    expect(keyless.url).toBe('http://localhost:11434/v1/models');
    expect(keyless.headers.Authorization).toBeUndefined();

    const withKey = buildModelsRequest({ providerId: 'custom', baseUrl: 'http://localhost:3000/v1', apiKey: 'local-token' });
    expect(withKey.url).toBe('http://localhost:3000/v1/models');
    expect(withKey.headers.Authorization).toBe('Bearer local-token');
  });

  it('Anthropic 使用 /v1/models、x-api-key 与浏览器直连头', () => {
    const key = 'sk-ant-secret';
    const req = buildModelsRequest({ providerId: 'anthropic', apiKey: key });
    expect(req.url).toBe('https://api.anthropic.com/v1/models?limit=1000');
    expect(req.headers['x-api-key']).toBe(key);
    expect(req.headers['anthropic-version']).toBe('2023-06-01');
    expect(req.headers['anthropic-dangerous-direct-browser-access']).toBe('true');
    expect(req.url).not.toContain(key);

    const override = buildModelsRequest({ providerId: 'anthropic', apiKey: key, baseUrl: 'https://proxy.example.com/v1/' });
    expect(override.url).toBe('https://proxy.example.com/v1/models?limit=1000');
  });

  it('Gemini 使用 /v1beta/models 与 x-goog-api-key 头，不把密钥放查询参数', () => {
    const key = 'AIza-secret';
    const req = buildModelsRequest({ providerId: 'gemini', apiKey: key });
    expect(req.url).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000');
    expect(req.headers['x-goog-api-key']).toBe(key);
    expect(req.url).not.toContain(key);
    expect(req.url).not.toContain('key=');

    const override = buildModelsRequest({ providerId: 'gemini', apiKey: key, baseUrl: 'https://proxy.example.com/v1beta' });
    expect(override.url).toBe('https://proxy.example.com/v1beta/models?pageSize=1000');
  });

  it('缺少凭据或 Base URL 非法时给出中文配置错误', () => {
    expect(() => buildModelsRequest({ providerId: 'openai' })).toThrowError(/API Key/);
    let caught: unknown;
    try {
      buildModelsRequest({ providerId: 'openai' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AiError);
    expect((caught as AiError).code).toBe('config');

    expect(() => buildModelsRequest({ providerId: 'custom' })).toThrowError(/Base URL/);
    expect(() => buildModelsRequest({ providerId: 'custom', baseUrl: 'ftp://localhost/v1' })).toThrowError(/http/);
    expect(() => buildModelsRequest({ providerId: 'custom', baseUrl: 'http://localhost:3000/v1?key=abc' })).toThrowError(/查询参数/);
    expect(() => buildModelsRequest({ providerId: 'qwen', apiKey: 'k', baseUrl: 'not-a-url' })).toThrowError(/格式不正确/);
  });

  it('resolveModel 处理 Gemini models/ 前缀与自定义空模型', () => {
    expect(resolveModel(PROVIDERS.gemini, 'models/gemini-2.5-flash')).toBe('gemini-2.5-flash');
    expect(resolveModel(PROVIDERS.openai, '')).toBe('gpt-4o-mini');
    expect(() => resolveModel(PROVIDERS.custom, '   ')).toThrowError(/模型/);
  });
});

describe('模型列表拉取', () => {
  it('OpenAI 兼容：解析 data 列表、去重并直连官方地址', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(jsonResponse({
      object: 'list',
      data: [{ id: 'gpt-4o-mini' }, { id: 'gpt-4o' }, { id: 'gpt-4o-mini' }, { id: '' }],
    }));

    const result = await fetchModels({ providerId: 'openai', apiKey: 'sk-test' });
    expect(result.models).toEqual(['gpt-4o-mini', 'gpt-4o']);
    expect(Number.isFinite(Date.parse(result.fetchedAt))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/models');
    expect(url).not.toContain('sk-test');
    expect(init?.method).toBe('GET');
    expect(init?.credentials).toBe('omit');
    expect(init?.referrerPolicy).toBe('no-referrer');
    expect(headersOf(init).Authorization).toBe('Bearer sk-test');
    expect(init?.body).toBeUndefined();
  });

  it('Anthropic：解析 data[].id 并带浏览器直连头', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(jsonResponse({
      data: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-haiku-4-5' }],
      has_more: false,
    }));

    const result = await fetchModels({ providerId: 'anthropic', apiKey: 'sk-ant' });
    expect(result.models).toEqual(['claude-sonnet-4-5', 'claude-haiku-4-5']);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/models?limit=1000');
    expect(headersOf(init)['x-api-key']).toBe('sk-ant');
    expect(headersOf(init)['anthropic-dangerous-direct-browser-access']).toBe('true');
    expect(headersOf(init)['anthropic-version']).toBe('2023-06-01');
  });

  it('Gemini：解析 models[]、过滤非 generateContent 模型并去掉 models/ 前缀', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(jsonResponse({
      models: [
        { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent', 'countTokens'] },
        { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
        { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
      ],
    }));

    const result = await fetchModels({ providerId: 'gemini', apiKey: 'AIza-test' });
    expect(result.models).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000');
    expect(url).not.toContain('AIza-test');
    expect(headersOf(init)['x-goog-api-key']).toBe('AIza-test');
  });

  it('自定义本机代理：无 Key 时不发 Authorization，接口返回空列表也合法', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [{ id: 'llama3' }] }));
    const result = await fetchModels({ providerId: 'custom', baseUrl: 'http://localhost:11434/v1' });
    expect(result.models).toEqual(['llama3']);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:11434/v1/models');
    expect(headersOf(init).Authorization).toBeUndefined();

    fetchMock.mockResolvedValueOnce(jsonResponse({ data: [] }));
    const empty = await fetchModels({ providerId: 'qwen', apiKey: 'sk-qwen' });
    expect(empty.models).toEqual([]);
  });

  it('解析常见包装形态与数组响应', () => {
    expect(parseModelsResponse('openai', { data: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(parseModelsResponse('custom', { models: [{ id: 'm1' }, { model: 'm2' }, { model_name: 'm3' }] })).toEqual(['m1', 'm2', 'm3']);
    expect(parseModelsResponse('openai', { data: [] })).toEqual([]);
    expect(() => parseModelsResponse('openai', { ok: true })).toThrowError(/无法识别/);
  });
});

describe('错误处理与 CORS 提示', () => {
  it('HTTP 401 转为中文提示，且错误信息中不出现 API Key', async () => {
    const fetchMock = mockFetch();
    const secret = 'sk-secret-key-123456';
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'Incorrect API key provided: ' + secret } }, 401));

    const error = await captureError(fetchModels({ providerId: 'openai', apiKey: secret }));
    expect(error.code).toBe('http');
    expect(error.status).toBe(401);
    expect(error.message).toMatch(/API Key 无效/);
    expect(error.message).toMatch(/401/);
    expect(error.message).not.toContain(secret);
    expect(error.message).toContain('***');
  });

  it('网络/CORS 失败时提示官方直连或本机代理，不回显 Key、不回落本项目后端', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    const error = await captureError(fetchModels({ providerId: 'openai', apiKey: 'sk-test' }));
    expect(error.code).toBe('cors');
    expect(error.message).toMatch(/CORS|跨域/);
    expect(error.message).toMatch(/官方直连/);
    expect(error.message).toMatch(/本机代理/);
    expect(error.message).toMatch(/localhost/);
    expect(error.message).toMatch(/One-API/);
    expect(error.message).toMatch(/Ollama/);
    expect(error.message).not.toContain('sk-test');

    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const customError = await captureError(fetchModels({ providerId: 'custom', baseUrl: 'http://localhost:11434/v1' }));
    expect(customError.code).toBe('cors');
    expect(customError.message).toMatch(/One-API/);
    expect(customError.message).toMatch(/官方直连/);
  });

  it('处理 404、200 内嵌 error、非 JSON 响应、异常结构与取消', async () => {
    const fetchMock = mockFetch();

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'model not found' } }, 404));
    const notFound = await captureError(fetchModels({ providerId: 'deepseek', apiKey: 'k' }));
    expect(notFound.code).toBe('http');
    expect(notFound.status).toBe(404);
    expect(notFound.message).toMatch(/404/);

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'quota exceeded' } }));
    const embedded = await captureError(fetchModels({ providerId: 'deepseek', apiKey: 'k' }));
    expect(embedded.code).toBe('http');
    expect(embedded.message).toMatch(/quota exceeded/);

    fetchMock.mockResolvedValueOnce(new Response('<html>oops</html>', { status: 200 }));
    const invalidJson = await captureError(fetchModels({ providerId: 'deepseek', apiKey: 'k' }));
    expect(invalidJson.code).toBe('parse');

    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }));
    const badShape = await captureError(fetchModels({ providerId: 'deepseek', apiKey: 'k' }));
    expect(badShape.code).toBe('parse');

    fetchMock.mockRejectedValueOnce(new DOMException('The operation was aborted.', 'AbortError'));
    const aborted = await captureError(fetchModels({ providerId: 'deepseek', apiKey: 'k' }));
    expect(aborted.code).toBe('aborted');
  });

  it('HTTP 429/5xx 与 400 提供中文状态说明', async () => {
    const fetchMock = mockFetch();

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'rate limit' } }, 429));
    const limited = await captureError(fetchModels({ providerId: 'openai', apiKey: 'k' }));
    expect(limited.status).toBe(429);
    expect(limited.message).toMatch(/请求过于频繁/);

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'boom' } }, 503));
    const unavailable = await captureError(fetchModels({ providerId: 'openai', apiKey: 'k' }));
    expect(unavailable.status).toBe(503);
    expect(unavailable.message).toMatch(/暂时不可用/);

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'API key not valid. Please pass a valid API key.' } }, 400));
    const badKey = await captureError(fetchModels({ providerId: 'gemini', apiKey: 'k' }));
    expect(badKey.status).toBe(400);
    expect(badKey.message).toMatch(/API Key 无效/);
  });
});

describe('视觉请求与响应解析', () => {
  const image = { imageBase64: 'AAAA', mimeType: 'image/jpeg', prompt: 'PROMPT' };

  it('OpenAI 兼容视觉请求：/chat/completions + image_url data URL', () => {
    const req = buildVisionRequest({ providerId: 'qwen', apiKey: 'sk-qwen', model: 'qwen-vl-plus', ...image });
    expect(req.method).toBe('POST');
    expect(req.url).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
    expect(req.headers.Authorization).toBe('Bearer sk-qwen');
    expect(req.headers['Content-Type']).toBe('application/json');
    expect(req.url).not.toContain('sk-qwen');

    const body = JSON.parse(req.body ?? '{}') as {
      model: string;
      stream: boolean;
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    expect(body.model).toBe('qwen-vl-plus');
    expect(body.stream).toBe(false);
    const content = body.messages[0].content;
    expect(content[0]).toEqual({ type: 'text', text: 'PROMPT' });
    expect(content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } });
  });

  it('自定义兼容接口视觉请求可无 Key', () => {
    const req = buildVisionRequest({ providerId: 'custom', baseUrl: 'http://localhost:11434/v1', model: 'llava', ...image });
    expect(req.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(req.headers.Authorization).toBeUndefined();
    const body = JSON.parse(req.body ?? '{}') as { model: string };
    expect(body.model).toBe('llava');
  });

  it('Anthropic 视觉请求：/v1/messages + base64 image block + 直连头', () => {
    const req = buildVisionRequest({ providerId: 'anthropic', apiKey: 'sk-ant', ...image });
    expect(req.url).toBe('https://api.anthropic.com/v1/messages');
    expect(req.headers['x-api-key']).toBe('sk-ant');
    expect(req.headers['anthropic-version']).toBe('2023-06-01');
    expect(req.headers['anthropic-dangerous-direct-browser-access']).toBe('true');
    expect(req.url).not.toContain('sk-ant');

    const body = JSON.parse(req.body ?? '{}') as {
      model: string;
      max_tokens: number;
      system: string;
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    expect(body.model).toBe('claude-sonnet-4-5');
    expect(body.max_tokens).toBeGreaterThan(0);
    expect(body.system).toBe('PROMPT');
    const blocks = body.messages[0].content;
    expect(blocks[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } });
    expect(blocks[1].type).toBe('text');
  });

  it('Gemini 视觉请求：:generateContent + inline_data + x-goog-api-key', () => {
    const req = buildVisionRequest({
      providerId: 'gemini',
      apiKey: 'AIza-test',
      model: 'models/gemini-2.5-flash',
      ...image,
    });
    expect(req.model).toBe('gemini-2.5-flash');
    expect(req.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
    expect(req.headers['x-goog-api-key']).toBe('AIza-test');
    expect(req.url).not.toContain('AIza-test');

    const body = JSON.parse(req.body ?? '{}') as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
      generationConfig: { responseMimeType: string };
    };
    expect(body.contents[0].parts[0]).toEqual({ inline_data: { mime_type: 'image/jpeg', data: 'AAAA' } });
    expect(body.generationConfig.responseMimeType).toBe('application/json');
  });

  it('视觉请求参数缺失时抛出中文配置错误', () => {
    expect(() => buildVisionRequest({ providerId: 'openai', model: 'gpt-4o-mini', ...image })).toThrowError(/API Key/);
    expect(() => buildVisionRequest({ providerId: 'custom', baseUrl: 'http://localhost:11434/v1', model: '', ...image })).toThrowError(/模型/);
    expect(() => buildVisionRequest({ providerId: 'openai', apiKey: 'k', imageBase64: '', mimeType: 'image/jpeg', prompt: 'p' })).toThrowError(/图片数据为空/);
    expect(() => buildVisionRequest({ providerId: 'openai', apiKey: 'k', imageBase64: 'AAAA', mimeType: 'text/plain', prompt: 'p' })).toThrowError(/图片格式/);
  });

  it('解析各 provider 的视觉响应文本', () => {
    expect(parseVisionResponse('openai', { choices: [{ message: { content: '{"words":["apple"]}' } }] })).toBe('{"words":["apple"]}');
    expect(parseVisionResponse('deepseek', {
      choices: [{ message: { content: [{ type: 'text', text: '{"words":' }, { type: 'text', text: '["apple"]}' }] } }],
    })).toBe('{"words":\n["apple"]}');
    expect(parseVisionResponse('anthropic', {
      content: [{ type: 'text', text: '{"words":' }, { type: 'tool_use' }, { type: 'text', text: '["apple"]}' }],
    })).toBe('{"words":\n["apple"]}');
    expect(parseVisionResponse('gemini', {
      candidates: [{ content: { parts: [{ text: '{"words":' }, { text: '["apple"]}' }] }, finishReason: 'STOP' }],
    })).toBe('{"words":["apple"]}');
  });

  it('视觉响应异常时抛出可读错误', () => {
    expect(() => parseVisionResponse('openai', { choices: [] })).toThrowError(/没有返回内容/);
    expect(() => parseVisionResponse('openai', { choices: [{ message: { content: null, refusal: 'no' } }] })).toThrowError(/拒绝/);
    expect(() => parseVisionResponse('gemini', { promptFeedback: { blockReason: 'SAFETY' } })).toThrowError(/SAFETY/);
    expect(() => parseVisionResponse('gemini', { candidates: [{ finishReason: 'MAX_TOKENS' }] })).toThrowError(/MAX_TOKENS/);
    expect(() => parseVisionResponse('anthropic', {})).toThrowError(/没有返回内容/);
    expect(() => parseVisionResponse('openai', 'oops')).toThrowError(/无法识别/);
  });

  it('requestVision 直连 provider 并返回文本与模型', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"words":["apple"]}' } }] }));

    const result = await requestVision({
      providerId: 'openai',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini',
      imageBase64: 'AAAA',
      mimeType: 'image/jpeg',
      prompt: 'PROMPT',
    });
    expect(result.text).toBe('{"words":["apple"]}');
    expect(result.model).toBe('gpt-4o-mini');
    expect(result.providerId).toBe('openai');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(url).not.toContain('sk-test');
    expect(init?.method).toBe('POST');
    expect(init?.credentials).toBe('omit');
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: Array<{ image_url?: { url: string } }> }> };
    expect(body.messages[0].content[1].image_url?.url).toBe('data:image/jpeg;base64,AAAA');
  });

  it('requestVision 遇到 fetch TypeError 时给出 CORS/本机代理提示', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const error = await captureError(requestVision({
      providerId: 'gemini',
      apiKey: 'AIza-test',
      imageBase64: 'AAAA',
      prompt: 'p',
    }));
    expect(error.code).toBe('cors');
    expect(error.message).toMatch(/CORS|跨域/);
    expect(error.message).toMatch(/本机代理/);
    expect(error.message).not.toContain('AIza-test');
  });
});
