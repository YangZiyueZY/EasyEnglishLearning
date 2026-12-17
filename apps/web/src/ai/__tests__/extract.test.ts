import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiError,
  EXTRACTION_PROMPT,
  buildExtractionPrompt,
  cleanWordToken,
  extractWordsFromImage,
  extractWordsWithConfig,
  markExistingWords,
  parseModelWords,
} from '../index';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function mockFetch() {
  const fn = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  vi.stubGlobal('fetch', fn);
  return fn;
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

describe('识图提示词', () => {
  it('要求模型只返回英文单词 JSON', () => {
    expect(buildExtractionPrompt()).toBe(EXTRACTION_PROMPT);
    expect(EXTRACTION_PROMPT).toContain('JSON');
    expect(EXTRACTION_PROMPT).toContain('"words"');
    expect(EXTRACTION_PROMPT).toContain('英文单词');
    expect(EXTRACTION_PROMPT).toContain('不要输出任何解释');
    expect(EXTRACTION_PROMPT).toContain('小写');
  });
});

describe('模型返回解析与清洗', () => {
  it('解析裸 JSON 对象/数组、代码围栏与夹在说明文字里的 JSON', () => {
    expect(parseModelWords('{"words":["apple","banana"]}').words).toEqual(['apple', 'banana']);
    expect(parseModelWords('["apple","banana"]').words).toEqual(['apple', 'banana']);
    expect(parseModelWords('Here are the words:\n{"words":["apple","banana"]}\nDone.').words).toEqual(['apple', 'banana']);

    const fence = String.fromCharCode(96).repeat(3);
    expect(parseModelWords(fence + 'json\n{"words":["apple","banana"]}\n' + fence).words).toEqual(['apple', 'banana']);
    expect(parseModelWords(fence + '\n{"words":["apple"]}\n' + fence).words).toEqual(['apple']);

    expect(parseModelWords('{"result":["apple"]}').words).toEqual(['apple']);
    expect(parseModelWords('{"words":"apple, banana; apple"}').words).toEqual(['apple', 'banana']);
    expect(parseModelWords('{"words":[{"word":"apple"},{"headword":"Banana"}]}').words).toEqual(['apple', 'banana']);
    expect(parseModelWords('{"words":["1. apple","2) banana"]}').words).toEqual(['apple', 'banana']);
    expect(parseModelWords('{"words":[]}').words).toEqual([]);
  });

  it('清洗、去重并过滤短语、中文、数字等非单词内容', () => {
    const raw = JSON.stringify({
      words: [
        'Apple',
        'APPLE',
        'don\u2019t',
        'well-known',
        'ice cream',
        '苹果',
        'apple123',
        '  "banana"  ',
        'hello!',
        '',
        '1. cat',
        'a_b',
        'cat',
      ],
    });
    const parsed = parseModelWords(raw);
    expect(parsed.words).toEqual(['apple', "don't", 'well-known', 'banana', 'hello', 'cat']);
    expect(parsed.rejected).toEqual(expect.arrayContaining(['ice cream', '苹果', 'apple123', 'a_b']));
    expect(parsed.rejected).not.toContain('Apple');
    expect(parsed.rejected).not.toContain('');
    expect(parsed.truncated).toBe(false);
  });

  it('cleanWordToken 处理边缘标点、列表标记与非法字符', () => {
    expect(cleanWordToken('1) Apple!')).toEqual({ word: 'apple' });
    expect(cleanWordToken('“don’t”')).toEqual({ word: "don't" });
    expect(cleanWordToken('ice cream')).toEqual({ rejected: 'ice cream' });
    expect(cleanWordToken('苹果')).toEqual({ rejected: '苹果' });
    expect(cleanWordToken('apple123')).toEqual({ rejected: 'apple123' });
    expect(cleanWordToken('')).toEqual({});
    expect(cleanWordToken(null)).toEqual({});
  });

  it('超过 2000 个有效单词时截断并标记', () => {
    const words: string[] = [];
    for (let i = 0; i < 2005; i += 1) {
      let n = i;
      let suffix = '';
      do {
        suffix = String.fromCharCode(97 + (n % 26)) + suffix;
        n = Math.floor(n / 26);
      } while (n > 0);
      words.push('w' + suffix);
    }
    const parsed = parseModelWords(JSON.stringify({ words }));
    expect(parsed.words.length).toBe(2000);
    expect(parsed.truncated).toBe(true);
  });

  it('非 JSON、缺少单词数组或空内容时抛 AiError(parse)', async () => {
    const cases = ['', '   ', 'I cannot help with that image.', '{"foo":"bar"}', '{"words": [broken'];
    for (const raw of cases) {
      const err = await captureError(Promise.resolve().then(() => parseModelWords(raw)));
      expect(err).toBeInstanceOf(AiError);
      expect(err.code).toBe('parse');
      expect(err.message.length).toBeGreaterThan(0);
    }
  });

  it('markExistingWords 按 normalized 标记已存在词并去重', () => {
    const items = markExistingWords(['apple', 'banana', 'APPLE', 'well-known'], ['Apple', 'ice cream', 'well-known']);
    expect(items).toEqual([
      { word: 'apple', exists: true },
      { word: 'banana', exists: false },
      { word: 'well-known', exists: true },
    ]);
  });
});

describe('图片识词调用', () => {
  it('extractWordsFromImage 调用视觉接口并解析单词 JSON', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(jsonResponse({
      choices: [{ message: { content: '{"words":["Apple","banana","ice cream"]}' } }],
    }));

    const result = await extractWordsFromImage({
      providerId: 'openai',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini',
      image: { base64: 'AAAA', mimeType: 'image/jpeg' },
    });
    expect(result.words).toEqual(['apple', 'banana']);
    expect(result.rejected).toEqual(['ice cream']);
    expect(result.model).toBe('gpt-4o-mini');
    expect(result.providerId).toBe('openai');
    expect(result.rawText).toContain('"words"');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(url).not.toContain('sk-test');
    const body = JSON.parse(String(init?.body)) as {
      messages: Array<{ content: Array<Record<string, unknown>> }>;
    };
    const content = body.messages[0].content;
    expect(String(content[0].text)).toContain('JSON');
    expect(String(content[0].text)).toContain('words');
    expect(content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } });
  });

  it('extractWordsWithConfig 使用 activeProvider 的本机代理配置（无 Key）', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: '{"words":["hello"]}' } }] }));

    const result = await extractWordsWithConfig(
      {
        activeProvider: 'custom',
        profiles: { custom: { apiKey: '', baseUrl: 'http://localhost:11434/v1', model: 'llava' } },
      },
      { base64: 'BBBB', mimeType: 'image/jpeg' },
    );
    expect(result.words).toEqual(['hello']);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:11434/v1/chat/completions');
    expect(headersOf(init).Authorization).toBeUndefined();
    expect(url.startsWith('http://localhost:11434/')).toBe(true);
  });

  it('extractWordsWithConfig 配置不完整时不发请求并抛配置错误', async () => {
    const fetchMock = mockFetch();
    const err = await captureError(extractWordsWithConfig(
      { activeProvider: 'openai', profiles: {} },
      { base64: 'AAAA', mimeType: 'image/jpeg' },
    ));
    expect(err.code).toBe('config');
    expect(err.message).toMatch(/AI 配置不完整/);
    expect(err.message).toMatch(/API Key/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('extractWordsFromImage 透传 CORS 错误与模型非 JSON 错误', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const cors = await captureError(extractWordsFromImage({
      providerId: 'deepseek',
      apiKey: 'sk-test',
      image: { base64: 'AAAA', mimeType: 'image/jpeg' },
    }));
    expect(cors.code).toBe('cors');
    expect(cors.message).toMatch(/本机代理/);
    expect(cors.message).not.toContain('sk-test');

    fetchMock.mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'not json at all' } }] }));
    const bad = await captureError(extractWordsFromImage({
      providerId: 'openai',
      apiKey: 'sk-test',
      image: { base64: 'AAAA', mimeType: 'image/jpeg' },
    }));
    expect(bad.code).toBe('parse');
  });

  it('Anthropic 响应经识图解析', async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(jsonResponse({
      content: [{ type: 'text', text: '{"words":["claude","sonnet"]}' }],
    }));
    const result = await extractWordsFromImage({
      providerId: 'anthropic',
      apiKey: 'sk-ant',
      image: { base64: 'AAAA', mimeType: 'image/jpeg' },
    });
    expect(result.words).toEqual(['claude', 'sonnet']);
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.anthropic.com/v1/messages');
  });
});

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}
