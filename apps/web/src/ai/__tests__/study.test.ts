// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AI_CONFIG_STORAGE_KEY,
  AiError,
  buildTextRequest,
  parseTextResponse,
  requestAiStudyText,
  requestText,
  summarizeLocalStudyRuntime,
  type AiConfig,
  type ProviderId,
} from "../index";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function mockFetch() {
  const fn = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  vi.stubGlobal("fetch", fn);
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
  throw new Error("expected promise to reject");
}

function saveConfig(config: AiConfig): void {
  window.localStorage.setItem(AI_CONFIG_STORAGE_KEY, JSON.stringify(config));
}

const WORDS = [
  { headword: "apple", meaningZh: "苹果" },
  { headword: "travel", meaningZh: "旅行" },
];

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("文本生成请求构造（7 类 provider 复用现有配置）", () => {
  it("OpenAI 兼容 provider 使用 /chat/completions、Bearer 头与纯文本 messages", () => {
    const prompt = "Write a passage about apple.";
    const cases: Array<[ProviderId, string]> = [
      ["openai", "https://api.openai.com/v1/chat/completions"],
      ["deepseek", "https://api.deepseek.com/chat/completions"],
      ["qwen", "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"],
      ["zhipu", "https://open.bigmodel.cn/api/paas/v4/chat/completions"],
    ];
    for (const [providerId, url] of cases) {
      const req = buildTextRequest({ providerId, apiKey: "sk-text", prompt });
      expect(req.method).toBe("POST");
      expect(req.url).toBe(url);
      expect(req.headers.Authorization).toBe("Bearer sk-text");
      expect(req.headers["Content-Type"]).toBe("application/json");
      expect(req.url).not.toContain("sk-text");
      const body = JSON.parse(req.body ?? "{}") as {
        model: string;
        stream: boolean;
        messages: Array<{ role: string; content: unknown }>;
      };
      expect(body.stream).toBe(false);
      expect(body.messages).toEqual([{ role: "user", content: prompt }]);
      expect(body.model.length).toBeGreaterThan(0);
      expect(req.model).toBe(body.model);
    }
  });

  it("自定义兼容接口可使用本机 Base URL，且允许不填 Key", () => {
    const req = buildTextRequest({
      providerId: "custom",
      baseUrl: "http://localhost:11434/v1/",
      model: "llama3",
      prompt: "PROMPT",
    });
    expect(req.url).toBe("http://localhost:11434/v1/chat/completions");
    expect(req.headers.Authorization).toBeUndefined();
    const body = JSON.parse(req.body ?? "{}") as { model: string };
    expect(body.model).toBe("llama3");
  });

  it("Anthropic 使用 /v1/messages、x-api-key 与浏览器直连头", () => {
    const req = buildTextRequest({ providerId: "anthropic", apiKey: "sk-ant-text", prompt: "PROMPT" });
    expect(req.url).toBe("https://api.anthropic.com/v1/messages");
    expect(req.headers["x-api-key"]).toBe("sk-ant-text");
    expect(req.headers["anthropic-version"]).toBe("2023-06-01");
    expect(req.headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    expect(req.url).not.toContain("sk-ant-text");
    const body = JSON.parse(req.body ?? "{}") as {
      model: string;
      max_tokens: number;
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(body.model).toBe("claude-sonnet-4-5");
    expect(body.max_tokens).toBeGreaterThan(0);
    expect(body.messages).toEqual([{ role: "user", content: "PROMPT" }]);
  });

  it("Gemini 使用 :generateContent、x-goog-api-key 与 JSON 响应模式", () => {
    const req = buildTextRequest({
      providerId: "gemini",
      apiKey: "AIza-text",
      model: "models/gemini-2.5-flash",
      prompt: "PROMPT",
    });
    expect(req.model).toBe("gemini-2.5-flash");
    expect(req.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
    expect(req.headers["x-goog-api-key"]).toBe("AIza-text");
    expect(req.url).not.toContain("AIza-text");
    const body = JSON.parse(req.body ?? "{}") as {
      contents: Array<{ parts: Array<{ text: string }> }>;
      generationConfig: { responseMimeType: string; maxOutputTokens: number };
    };
    expect(body.contents[0].parts[0]).toEqual({ text: "PROMPT" });
    expect(body.generationConfig.responseMimeType).toBe("application/json");
  });

  it("缺少凭据、Base URL 非法或提示词为空时抛出中文配置错误", () => {
    expect(() => buildTextRequest({ providerId: "openai", prompt: "P" })).toThrowError(/API Key/);
    expect(() => buildTextRequest({ providerId: "custom", baseUrl: "http://localhost:3000/v1", model: "", prompt: "P" })).toThrowError(/模型/);
    expect(() => buildTextRequest({ providerId: "openai", apiKey: "k", prompt: "   " })).toThrowError(/提示词为空/);
  });
});

describe("文本响应解析与请求", () => {
  it("解析 OpenAI / Anthropic / Gemini 的纯文本响应", () => {
    expect(parseTextResponse("openai", { choices: [{ message: { content: "{\"passage\":\"ok\"}" } }] })).toBe("{\"passage\":\"ok\"}");
    expect(parseTextResponse("deepseek", {
      choices: [{ message: { content: [{ type: "text", text: "{\"passage\":" }, { type: "text", text: "\"ok\"}" }] } }],
    })).toBe("{\"passage\":\n\"ok\"}");
    expect(parseTextResponse("anthropic", {
      content: [{ type: "text", text: "{\"passage\":" }, { type: "tool_use" }, { type: "text", text: "\"ok\"}" }],
    })).toBe("{\"passage\":\n\"ok\"}");
    expect(parseTextResponse("gemini", {
      candidates: [{ content: { parts: [{ text: "{\"passage\":" }, { text: "\"ok\"}" }] }, finishReason: "STOP" }],
    })).toBe("{\"passage\":\"ok\"}");
  });

  it("文本响应异常时抛出可读错误", () => {
    expect(() => parseTextResponse("openai", { choices: [] })).toThrowError(/没有返回内容/);
    expect(() => parseTextResponse("openai", { choices: [{ message: { content: null, refusal: "no" } }] })).toThrowError(/拒绝/);
    expect(() => parseTextResponse("gemini", { promptFeedback: { blockReason: "SAFETY" } })).toThrowError(/SAFETY/);
    expect(() => parseTextResponse("gemini", { candidates: [{ finishReason: "MAX_TOKENS" }] })).toThrowError(/MAX_TOKENS/);
    expect(() => parseTextResponse("anthropic", {})).toThrowError(/没有返回内容/);
    expect(() => parseTextResponse("openai", "oops")).toThrowError(/无法识别/);
  });

  it("requestText 直连 provider、返回文本与模型，且 Key 不出现在 URL", async () => {
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: "{\"passage\":\"ok\"}" } }] }));
    const result = await requestText({ providerId: "openai", apiKey: "sk-req", model: "gpt-4o-mini", prompt: "PROMPT" });
    expect(result).toEqual({ text: "{\"passage\":\"ok\"}", model: "gpt-4o-mini", providerId: "openai" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(url).not.toContain("sk-req");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("omit");
    expect(headersOf(init).Authorization).toBe("Bearer sk-req");
  });
});

describe("AI 助学本地文本生成", () => {
  it("本地未配置时抛出明确的未配置错误，且不发起请求", async () => {
    const fetchMock = mockFetch();
    const error = await captureError(requestAiStudyText(WORDS));
    expect(error.code).toBe("config");
    expect(error.message).toMatch(/未配置/);
    expect(error.message).toMatch(/本地 AI/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("当前 provider 配置不完整时错误中列出缺失项", async () => {
    saveConfig({ activeProvider: "openai", profiles: { openai: { apiKey: "", model: "gpt-4o-mini" } } });
    const error = await captureError(requestAiStudyText(WORDS));
    expect(error.code).toBe("config");
    expect(error.message).toMatch(/本地 AI 未配置完整/);
    expect(error.message).toMatch(/API Key/);
  });

  it("summary 反映当前本地配置是否 ready", () => {
    expect(summarizeLocalStudyRuntime().ready).toBe(false);
    saveConfig({ activeProvider: "deepseek", profiles: { deepseek: { apiKey: "sk-ds", model: "deepseek-chat" } } });
    const summary = summarizeLocalStudyRuntime();
    expect(summary.ready).toBe(true);
    expect(summary.providerName).toBe("DeepSeek");
    expect(summary.model).toBe("deepseek-chat");
    expect(summary.problems).toEqual([]);
  });

  it("使用当前本地配置构建 AI 助学 prompt、调用 provider 并返回 rawText/provider/model", async () => {
    saveConfig({
      activeProvider: "deepseek",
      profiles: { deepseek: { apiKey: "sk-study", model: "deepseek-chat" } },
    });
    const raw = "{\"passage\":\"An apple and travel.\",\"questions\":[]}";
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: raw } }] }));
    const result = await requestAiStudyText(WORDS);
    expect(result).toEqual({ rawText: raw, providerId: "deepseek", model: "deepseek-chat" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.deepseek.com/chat/completions");
    expect(url).not.toContain("sk-study");
    expect(headersOf(init).Authorization).toBe("Bearer sk-study");
    const body = JSON.parse(String(init?.body)) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe("deepseek-chat");
    const prompt = body.messages[0].content;
    expect(prompt).toContain("apple — 苹果");
    expect(prompt).toContain("travel — 旅行");
    expect(prompt).toContain("5 single-choice questions");
    expect(prompt).toContain("JSON object");
  });

  it("显式传入 config 时优先使用它，custom 本机代理可不带 Authorization", async () => {
    const config: AiConfig = {
      activeProvider: "custom",
      profiles: { custom: { apiKey: "", baseUrl: "http://localhost:3000/v1", model: "local-model" } },
    };
    const fetchMock = mockFetch();
    fetchMock.mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: "{\"passage\":\"ok\"}" } }] }));
    const result = await requestAiStudyText(WORDS, { config });
    expect(result.providerId).toBe("custom");
    expect(result.model).toBe("local-model");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:3000/v1/chat/completions");
    expect(headersOf(init).Authorization).toBeUndefined();
  });

  it("本地 provider 失败时抛出原 AiError，便于页面回退站点默认 AI", async () => {
    saveConfig({ activeProvider: "openai", profiles: { openai: { apiKey: "sk-fail", model: "gpt-4o-mini" } } });
    const fetchMock = mockFetch();
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const error = await captureError(requestAiStudyText(WORDS));
    expect(error.code).toBe("cors");
    expect(error.message).toMatch(/CORS|跨域/);
    expect(error.message).not.toContain("sk-fail");
  });
});
