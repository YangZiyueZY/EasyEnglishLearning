import { AiError, isAbortError, redactSecrets } from './errors';
import type { ProviderId } from './types';

export type ProviderApiKind = 'openai' | 'anthropic' | 'gemini';

export interface ProviderDef {
  id: ProviderId;
  name: string;
  latin: string;
  kind: ProviderApiKind;
  /** 官方默认 Base URL；custom 为空（必须由用户填写）。 */
  defaultBaseUrl: string;
  defaultModel: string;
  /** 接口模型列表不可用或失败时的内置候选。 */
  candidates: readonly string[];
  /** 是否允许不填 API Key（本机代理）。 */
  keyOptional: boolean;
  requiresBaseUrl: boolean;
  note: string;
}

export const PROVIDERS: Record<ProviderId, ProviderDef> = {
  openai: {
    id: 'openai',
    name: 'OpenAI',
    latin: 'OPENAI',
    kind: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    candidates: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1', 'gpt-5-mini', 'gpt-5'],
    keyOptional: false,
    requiresBaseUrl: false,
    note: 'OpenAI 官方接口；浏览器直连请求 /models 与 /chat/completions，图片以 image_url data URL 发送。',
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic Claude',
    latin: 'ANTHROPIC',
    kind: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-5',
    candidates: [
      'claude-sonnet-4-5',
      'claude-sonnet-4-5-20250929',
      'claude-haiku-4-5',
      'claude-opus-4-1',
      'claude-3-5-sonnet-latest',
      'claude-3-5-haiku-latest',
    ],
    keyOptional: false,
    requiresBaseUrl: false,
    note: 'Claude 官方接口；/v1/models 与 /v1/messages，浏览器直连会自动带上 anthropic-dangerous-direct-browser-access 头。',
  },
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    latin: 'GEMINI',
    kind: 'gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.5-flash',
    candidates: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash', 'gemini-1.5-flash'],
    keyOptional: false,
    requiresBaseUrl: false,
    note: 'Gemini 官方 REST 接口；x-goog-api-key 请求头，/v1beta/models 与 :generateContent（inline_data 传图）。',
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    latin: 'DEEPSEEK',
    kind: 'openai',
    defaultBaseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    candidates: ['deepseek-chat', 'deepseek-reasoner'],
    keyOptional: false,
    requiresBaseUrl: false,
    note: 'DeepSeek 官方 OpenAI 兼容接口；若所选模型不支持图片输入会返回错误，请改用其他提供商或自定义兼容接口。',
  },
  qwen: {
    id: 'qwen',
    name: '通义千问',
    latin: 'DASHSCOPE',
    kind: 'openai',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-vl-plus',
    candidates: [
      'qwen-vl-plus',
      'qwen-vl-max',
      'qwen-vl-plus-latest',
      'qwen-vl-max-latest',
      'qwen2.5-vl-72b-instruct',
      'qwen2.5-vl-32b-instruct',
    ],
    keyOptional: false,
    requiresBaseUrl: false,
    note: '阿里云 DashScope OpenAI 兼容模式；建议选择 qwen-vl 系列视觉模型。模型列表接口可能不可用，可直接点选内置候选或手动输入。',
  },
  zhipu: {
    id: 'zhipu',
    name: '智谱 GLM',
    latin: 'ZHIPU',
    kind: 'openai',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4v-flash',
    candidates: ['glm-4v-flash', 'glm-4.5v', 'glm-4v-plus', 'glm-4.1v-thinking-flash'],
    keyOptional: false,
    requiresBaseUrl: false,
    note: '智谱开放平台 OpenAI 兼容接口（/api/paas/v4）；建议使用 glm-4v 系列视觉模型。模型列表接口可能不可用，可直接点选内置候选或手动输入。',
  },
  custom: {
    id: 'custom',
    name: '自定义兼容接口',
    latin: 'CUSTOM · OPENAI COMPATIBLE',
    kind: 'openai',
    defaultBaseUrl: '',
    defaultModel: '',
    candidates: [],
    keyOptional: true,
    requiresBaseUrl: true,
    note: '任意 OpenAI 兼容接口；请求 {Base URL}/models 与 {Base URL}/chat/completions。可指向 localhost 的本机代理（One-API、Ollama 等），代理需允许浏览器跨域（CORS）。',
  },
};

export function getProviderDef(id: ProviderId): ProviderDef {
  const def = PROVIDERS[id];
  if (!def) throw new AiError('config', '不支持的 AI 提供商。');
  return def;
}

export function normalizeBaseUrl(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().replace(/\/+$/, '');
  return value || undefined;
}

/** 校验 Base URL 是否为可请求的 http(s) 根地址（不带查询参数/片段，避免密钥进入 URL）。 */
export function baseUrlProblem(baseUrl: string): string | null {
  const value = baseUrl.trim();
  if (!value) return 'Base URL 不能为空';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'Base URL 格式不正确，应以 http:// 或 https:// 开头';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'Base URL 只支持 http:// 或 https://';
  if (url.search || url.hash) return 'Base URL 不能包含查询参数（?）或 # 片段';
  return null;
}

function resolveBaseUrl(def: ProviderDef, baseUrlOverride?: string): string {
  const base = normalizeBaseUrl(baseUrlOverride) ?? normalizeBaseUrl(def.defaultBaseUrl);
  if (!base) throw new AiError('config', `请先填写 ${def.name} 的 Base URL。`, { providerId: def.id });
  const problem = baseUrlProblem(base);
  if (problem) throw new AiError('config', `${def.name}：${problem}。`, { providerId: def.id });
  return base;
}

function resolveConnection(def: ProviderDef, input: { apiKey?: string; baseUrl?: string }): { base: string; key: string } {
  const key = (input.apiKey ?? '').trim();
  if (!def.keyOptional && !key) {
    throw new AiError('config', `请先填写 ${def.name} 的 API Key。`, { providerId: def.id });
  }
  return { base: resolveBaseUrl(def, input.baseUrl), key };
}

export function resolveModel(def: ProviderDef, model?: string): string {
  let resolved = (model ?? '').trim() || def.defaultModel;
  if (def.id === 'gemini') resolved = resolved.replace(/^models\//i, '');
  if (!resolved) {
    throw new AiError('config', `请先选择或填写 ${def.name} 的模型名称。`, { providerId: def.id });
  }
  return resolved;
}

function versionRoot(base: string, version: '/v1' | '/v1beta'): string {
  return base.endsWith(version) ? base.slice(0, -version.length) : base;
}

function authHeaders(def: ProviderDef, key: string): Record<string, string> {
  switch (def.kind) {
    case 'openai':
      return key ? { Authorization: `Bearer ${key}` } : {};
    case 'anthropic':
      return {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      };
    case 'gemini':
      return { 'x-goog-api-key': key };
  }
}

function modelsUrl(def: ProviderDef, base: string): string {
  switch (def.kind) {
    case 'openai':
      return `${base}/models`;
    case 'anthropic':
      return `${versionRoot(base, '/v1')}/v1/models?limit=1000`;
    case 'gemini':
      return `${versionRoot(base, '/v1beta')}/v1beta/models?pageSize=1000`;
  }
}

function generationUrl(def: ProviderDef, base: string, model: string): string {
  switch (def.kind) {
    case 'openai':
      return `${base}/chat/completions`;
    case 'anthropic':
      return `${versionRoot(base, '/v1')}/v1/messages`;
    case 'gemini':
      return `${versionRoot(base, '/v1beta')}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  }
}

export interface HttpRequestSpec {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}

export interface ModelsRequestInput {
  providerId: ProviderId;
  apiKey?: string;
  baseUrl?: string;
}

export function buildModelsRequest(input: ModelsRequestInput): HttpRequestSpec {
  const def = getProviderDef(input.providerId);
  const { base, key } = resolveConnection(def, input);
  return {
    url: modelsUrl(def, base),
    method: 'GET',
    headers: { Accept: 'application/json', ...authHeaders(def, key) },
  };
}

export interface VisionRequestInput {
  providerId: ProviderId;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  imageBase64: string;
  mimeType?: string;
  prompt: string;
}

export interface VisionRequestSpec extends HttpRequestSpec {
  model: string;
}

export function buildVisionRequest(input: VisionRequestInput): VisionRequestSpec {
  const def = getProviderDef(input.providerId);
  const { base, key } = resolveConnection(def, input);
  const model = resolveModel(def, input.model);
  const mimeType = (input.mimeType ?? 'image/jpeg').trim().toLowerCase();
  if (!mimeType.startsWith('image/')) {
    throw new AiError('config', '仅支持图片格式（image/*）。', { providerId: def.id });
  }
  const base64 = input.imageBase64.trim();
  if (!base64) {
    throw new AiError('config', '图片数据为空，请重新选择图片。', { providerId: def.id });
  }
  const dataUrl = `data:${mimeType};base64,${base64}`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...authHeaders(def, key),
  };

  let body: Record<string, unknown>;
  if (def.kind === 'openai') {
    body = {
      model,
      stream: false,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: input.prompt },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
    };
  } else if (def.kind === 'anthropic') {
    body = {
      model,
      max_tokens: 2048,
      system: input.prompt,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: mimeType, data: base64 } },
            { type: 'text', text: '请识别图片中的英文单词，并只返回 JSON。' },
          ],
        },
      ],
    };
  } else {
    body = {
      systemInstruction: { parts: [{ text: input.prompt }] },
      contents: [
        {
          role: 'user',
          parts: [
            { inline_data: { mime_type: mimeType, data: base64 } },
            { text: '请识别图片中的英文单词，并只返回 JSON。' },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        responseMimeType: 'application/json',
        maxOutputTokens: 8192,
      },
    };
  }

  return { url: generationUrl(def, base, model), method: 'POST', headers, body: JSON.stringify(body), model };
}

export interface TextRequestInput {
  providerId: ProviderId;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  prompt: string;
}

export interface TextRequestSpec extends HttpRequestSpec {
  model: string;
}

/** 纯文本生成请求：复用现有 provider 的鉴权、Base URL 与模型解析，不要求额外配置 Key。 */
export function buildTextRequest(input: TextRequestInput): TextRequestSpec {
  const def = getProviderDef(input.providerId);
  const { base, key } = resolveConnection(def, input);
  const model = resolveModel(def, input.model);
  const prompt = input.prompt.trim();
  if (!prompt) throw new AiError('config', '生成提示词为空，请重试或更换模型。', { providerId: def.id });
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...authHeaders(def, key),
  };

  let body: Record<string, unknown>;
  if (def.kind === 'openai') {
    body = {
      model,
      stream: false,
      messages: [{ role: 'user', content: prompt }],
    };
  } else if (def.kind === 'anthropic') {
    body = {
      model,
      max_tokens: 4096,
      messages: [{ role: 'user', content: prompt }],
    };
  } else {
    body = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.6,
        responseMimeType: 'application/json',
        maxOutputTokens: 8192,
      },
    };
  }

  return { url: generationUrl(def, base, model), method: 'POST', headers, body: JSON.stringify(body), model };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function extractErrorDetail(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (!isRecord(payload)) return '';
  const err = payload.error;
  if (typeof err === 'string') return err;
  if (isRecord(err)) {
    for (const key of ['message', 'msg', 'detail']) {
      if (typeof err[key] === 'string') return err[key] as string;
    }
  }
  for (const key of ['message', 'msg', 'detail', 'error_description', 'error_msg']) {
    if (typeof payload[key] === 'string') return payload[key] as string;
  }
  return '';
}

function formatHttpMessage(status: number, rawDetail: string, safeDetail: string): string {
  let base: string;
  if (status === 401) base = 'API Key 无效或未通过认证（HTTP 401）';
  else if (status === 403) base = '没有访问权限、Key 受限或账号不可用（HTTP 403）';
  else if (status === 404) base = '接口地址或模型不存在（HTTP 404），请检查 Base URL 与模型名';
  else if (status === 429) base = '请求过于频繁或额度不足（HTTP 429）';
  else if (status === 400) {
    base = /api[\s_-]?key/i.test(rawDetail) && /invalid|not valid|错误|无效/i.test(rawDetail)
      ? 'API Key 无效或参数不被接受（HTTP 400）'
      : '请求被提供商拒绝（HTTP 400）';
  } else if (status >= 500) base = `提供商服务暂时不可用（HTTP ${status}）`;
  else base = `请求失败（HTTP ${status}）`;
  return safeDetail ? `${base}：${safeDetail}` : base;
}

async function buildHttpError(res: Response, def: ProviderDef, secret?: string): Promise<AiError> {
  let detail = '';
  try {
    const raw = await res.text();
    if (raw) {
      const trimmed = raw.trim();
      try {
        detail = extractErrorDetail(JSON.parse(trimmed) as unknown);
      } catch {
        detail = /<[a-z][\s\S]*>/i.test(trimmed) ? '' : trimmed.slice(0, 240);
      }
    }
  } catch {
    detail = '';
  }
  // 用原始详情判断错误类别（例如 API key not valid），再把可能回显的密钥抹掉后拼进提示。
  const rawDetail = detail.replace(/\s+/g, ' ').trim();
  const safeDetail = redactSecrets(rawDetail, [secret]).slice(0, 300);
  return new AiError('http', formatHttpMessage(res.status, rawDetail, safeDetail), { status: res.status, providerId: def.id });
}

function corsMessage(def: ProviderDef): string {
  if (def.id === 'custom') {
    return '无法连接自定义接口：请确认 Base URL 正确、本机代理已启动并允许浏览器跨域（CORS）。本机代理示例：One-API http://localhost:3000/v1、Ollama http://localhost:11434/v1；也可以改用支持官方直连的提供商。';
  }
  return `无法连接 ${def.name}：可能是网络不可用、Base URL 不正确，或浏览器跨域（CORS）限制。请换用支持官方直连的提供商，或到 AI 配置中把 Base URL 改为本机代理（如 localhost 的 One-API / Ollama）。`;
}

async function execute(spec: HttpRequestSpec, def: ProviderDef, secret: string | undefined, signal?: AbortSignal): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(spec.url, {
      method: spec.method,
      headers: spec.headers,
      body: spec.body,
      signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      throw new AiError('aborted', '请求已取消。', { providerId: def.id });
    }
    throw new AiError('cors', corsMessage(def), { providerId: def.id });
  }

  if (!res.ok) throw await buildHttpError(res, def, secret);

  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new AiError('parse', `${def.name} 返回了无法解析的响应（不是有效 JSON）。`, { providerId: def.id });
  }

  // 有些兼容代理会以 HTTP 200 返回 { error: ... }。
  if (isRecord(payload) && payload.error) {
    const detail = redactSecrets(extractErrorDetail(payload), [secret]).slice(0, 300);
    throw new AiError('http', `${def.name} 返回错误：${detail || '未知错误'}`, { providerId: def.id });
  }
  return payload;
}

export interface ModelListResult {
  models: string[];
  fetchedAt: string;
}

export function parseModelsResponse(providerId: ProviderId, payload: unknown): string[] {
  const def = getProviderDef(providerId);
  let items: unknown[];
  if (Array.isArray(payload)) {
    items = payload;
  } else if (isRecord(payload)) {
    if (Array.isArray(payload.data)) items = payload.data;
    else if (Array.isArray(payload.models)) items = payload.models;
    else {
      throw new AiError('parse', `模型列表响应格式无法识别（${def.name}）。`, { providerId });
    }
  } else {
    throw new AiError('parse', `模型列表响应格式无法识别（${def.name}）。`, { providerId });
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    let rawId = '';
    if (typeof item === 'string') {
      rawId = item;
    } else if (isRecord(item)) {
      if (def.kind === 'gemini') {
        const methods = item.supportedGenerationMethods;
        if (Array.isArray(methods) && !methods.includes('generateContent')) continue;
      }
      if (typeof item.id === 'string') rawId = item.id;
      else if (typeof item.name === 'string') rawId = item.name;
      else if (typeof item.model === 'string') rawId = item.model;
      else if (typeof item.model_name === 'string') rawId = item.model_name;
    }
    let id = rawId.trim();
    if (def.id === 'gemini') id = id.replace(/^models\//i, '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 1000) break;
  }
  return out;
}

export interface FetchModelsInput {
  providerId: ProviderId;
  apiKey?: string;
  baseUrl?: string;
  signal?: AbortSignal;
}

export async function fetchModels(input: FetchModelsInput): Promise<ModelListResult> {
  const def = getProviderDef(input.providerId);
  const spec = buildModelsRequest(input);
  const payload = await execute(spec, def, input.apiKey, input.signal);
  return { models: parseModelsResponse(input.providerId, payload), fetchedAt: new Date().toISOString() };
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (isRecord(part) && typeof part.text === 'string') return part.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

interface ParseTextOptions {
  /** 请求类型，用于拼出“模型拒绝了识图/文本生成请求”。 */
  action: string;
  /** Gemini 未返回文本但 finishReason 非 STOP 时的名词（识图用“单词”，文本用“内容”）。 */
  emptyNoun: string;
}

function parseModelTextResponse(providerId: ProviderId, payload: unknown, opts: ParseTextOptions): string {
  const def = getProviderDef(providerId);
  if (!isRecord(payload)) {
    throw new AiError('parse', `${def.name} 返回了无法识别的响应。`, { providerId });
  }
  let text = '';

  if (def.kind === 'openai') {
    const choices = payload.choices;
    if (Array.isArray(choices) && choices.length > 0 && isRecord(choices[0])) {
      const choice = choices[0];
      const message = isRecord(choice.message) ? choice.message : undefined;
      text = contentToText(message?.content);
      if (!text && typeof choice.text === 'string') text = choice.text;
      if (!text && typeof message?.refusal === 'string' && message.refusal.trim()) {
        throw new AiError('empty', `模型拒绝了${opts.action}请求：${message.refusal.trim().slice(0, 160)}`, { providerId });
      }
    }
  } else if (def.kind === 'anthropic') {
    const content = payload.content;
    if (Array.isArray(content)) {
      text = content
        .map((block) => (isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
        .filter(Boolean)
        .join('\n');
    }
  } else {
    const feedback = isRecord(payload.promptFeedback) ? payload.promptFeedback : undefined;
    if (feedback && typeof feedback.blockReason === 'string') {
      throw new AiError('empty', `模型拒绝了${opts.action}请求（${feedback.blockReason}）。`, { providerId });
    }
    const candidates = payload.candidates;
    if (Array.isArray(candidates) && candidates.length > 0 && isRecord(candidates[0])) {
      const candidate = candidates[0];
      const content = isRecord(candidate.content) ? candidate.content : undefined;
      if (Array.isArray(content?.parts)) {
        text = content.parts
          .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
          .filter(Boolean)
          .join('');
      }
      if (!text && typeof candidate.finishReason === 'string' && candidate.finishReason !== 'STOP') {
        throw new AiError('empty', `模型没有返回${opts.emptyNoun}（finishReason: ${candidate.finishReason}），请重试或更换模型。`, { providerId });
      }
    }
  }

  const cleaned = text.trim();
  if (!cleaned) {
    throw new AiError('empty', `${def.name} 没有返回内容，请重试或更换模型。`, { providerId });
  }
  return cleaned;
}

export function parseVisionResponse(providerId: ProviderId, payload: unknown): string {
  return parseModelTextResponse(providerId, payload, { action: '识图', emptyNoun: '单词' });
}

/** 解析各 provider 的纯文本响应；失败时抛出可读的 AiError。 */
export function parseTextResponse(providerId: ProviderId, payload: unknown): string {
  return parseModelTextResponse(providerId, payload, { action: '文本生成', emptyNoun: '内容' });
}

export interface VisionResult {
  text: string;
  model: string;
  providerId: ProviderId;
}

export async function requestVision(input: VisionRequestInput & { signal?: AbortSignal }): Promise<VisionResult> {
  const def = getProviderDef(input.providerId);
  const spec = buildVisionRequest(input);
  const payload = await execute(spec, def, input.apiKey, input.signal);
  return { text: parseVisionResponse(input.providerId, payload), model: spec.model, providerId: input.providerId };
}

export interface TextResult {
  text: string;
  model: string;
  providerId: ProviderId;
}

/** 调用现有 provider 的纯文本生成接口并返回解析后的文本。 */
export async function requestText(input: TextRequestInput & { signal?: AbortSignal }): Promise<TextResult> {
  const def = getProviderDef(input.providerId);
  const spec = buildTextRequest(input);
  const payload = await execute(spec, def, input.apiKey, input.signal);
  return { text: parseTextResponse(input.providerId, payload), model: spec.model, providerId: input.providerId };
}
