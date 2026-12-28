import { appError } from '../lib/errors.ts';
import {
  AI_PROVIDERS,
  isAiProviderId,
  normalizeAiBaseUrl,
  resolveAiModel,
  type AiProviderId,
  type ResolvedAiSettings,
} from './aiSettings.ts';

export const VISION_TIMEOUT_MS = 55_000;
export const MAX_UPSTREAM_RESPONSE_BYTES = 2_000_000;

/** Must stay equivalent to apps/web/src/ai/extract.ts EXTRACTION_PROMPT. */
export const EXTRACTION_PROMPT = [
  '你是一个英语单词识别助手。请仔细查看图片，找出图片中出现的所有英文单词（印刷体、手写、标签、书页、屏幕文字都可以）。',
  '要求：',
  '1. 只提取英文单词，不要提取中文、数字、音标、标点或整句。',
  "2. 每个单词必须是单个英文单词（可包含词内撇号或连字符，例如 don't、well-known）；遇到短语请拆成单个单词，但不要输出词组。",
  '3. 统一转为小写，去掉重复词。',
  '4. 只返回一个 JSON 对象，格式为 {"words": ["apple", "banana"]}。',
  '5. 不要输出任何解释、Markdown 代码块、编号或额外文字。',
].join('\n');

export type VisionMimeType = 'image/jpeg' | 'image/png' | 'image/webp';

export interface VisionRequestInput {
  providerId: AiProviderId;
  apiKey?: string;
  baseUrl: string;
  model: string;
  imageBase64: string;
  mimeType: VisionMimeType;
  prompt?: string;
}

export interface VisionHttpRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  providerId: AiProviderId;
  model: string;
}

function upstreamFailure() {
  return appError(502, 'AI_UPSTREAM_FAILED');
}

function upstreamTimeout() {
  return appError(504, 'AI_UPSTREAM_TIMEOUT');
}

function versionRoot(base: string, version: '/v1' | '/v1beta'): string {
  return base.endsWith(version) ? base.slice(0, -version.length) : base;
}

function authHeaders(providerId: AiProviderId, key: string): Record<string, string> {
  const meta = AI_PROVIDERS[providerId];
  switch (meta.kind) {
    case 'openai':
      return key ? { Authorization: `Bearer ${key}` } : {};
    case 'anthropic':
      return { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
    case 'gemini':
      return { 'x-goog-api-key': key };
  }
}

function visionUrl(providerId: AiProviderId, base: string, model: string): string {
  const meta = AI_PROVIDERS[providerId];
  switch (meta.kind) {
    case 'openai':
      return `${base}/chat/completions`;
    case 'anthropic':
      return `${versionRoot(base, '/v1')}/v1/messages`;
    case 'gemini':
      return `${versionRoot(base, '/v1beta')}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  }
}

/** Build the provider-specific vision request. The API key only enters request headers. */
export function buildVisionRequest(input: VisionRequestInput): VisionHttpRequest {
  if (!isAiProviderId(input.providerId)) throw appError(409, 'AI_DEFAULT_NOT_CONFIGURED');
  const meta = AI_PROVIDERS[input.providerId];
  const base = normalizeAiBaseUrl(input.baseUrl) || meta.defaultBaseUrl;
  const model = resolveAiModel(input.providerId, input.model);
  const key = (input.apiKey ?? '').trim();
  if (!base || !model || (!meta.keyOptional && !key)) throw appError(409, 'AI_DEFAULT_NOT_CONFIGURED');
  const prompt = input.prompt ?? EXTRACTION_PROMPT;
  const mimeType = input.mimeType.trim().toLowerCase();
  const dataUrl = `data:${mimeType};base64,${input.imageBase64}`;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...authHeaders(input.providerId, key),
  };

  let body: Record<string, unknown>;
  if (meta.kind === 'openai') {
    body = {
      model,
      stream: false,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
    };
  } else if (meta.kind === 'anthropic') {
    body = {
      model,
      max_tokens: 2048,
      system: prompt,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: mimeType, data: input.imageBase64 } },
            { type: 'text', text: '请识别图片中的英文单词，并只返回 JSON。' },
          ],
        },
      ],
    };
  } else {
    body = {
      systemInstruction: { parts: [{ text: prompt }] },
      contents: [
        {
          role: 'user',
          parts: [
            { inline_data: { mime_type: mimeType, data: input.imageBase64 } },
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

  return {
    url: visionUrl(input.providerId, base, model),
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    providerId: input.providerId,
    model,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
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

/** Extract plain model text from each provider's response without echoing upstream errors. */
export function extractVisionText(providerId: AiProviderId, payload: unknown): string {
  if (!isRecord(payload) || payload.error) throw upstreamFailure();
  const meta = AI_PROVIDERS[providerId];
  let text = '';

  if (meta.kind === 'openai') {
    const choices = payload.choices;
    if (Array.isArray(choices) && choices.length > 0 && isRecord(choices[0])) {
      const choice = choices[0];
      const message = isRecord(choice.message) ? choice.message : undefined;
      text = contentToText(message?.content);
      if (!text && typeof choice.text === 'string') text = choice.text;
    }
  } else if (meta.kind === 'anthropic') {
    if (Array.isArray(payload.content)) {
      text = payload.content
        .map((block) => (isRecord(block) && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
        .filter(Boolean)
        .join('\n');
    }
  } else {
    const candidates = payload.candidates;
    if (Array.isArray(candidates) && candidates.length > 0 && isRecord(candidates[0])) {
      const content = isRecord(candidates[0].content) ? candidates[0].content : undefined;
      if (Array.isArray(content?.parts)) {
        text = content.parts
          .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
          .filter(Boolean)
          .join('');
      }
    }
  }

  const cleaned = text.trim();
  if (!cleaned) throw upstreamFailure();
  return cleaned;
}

export interface AiVisionInput {
  settings: ResolvedAiSettings;
  imageBase64: string;
  mimeType: VisionMimeType;
}

export interface AiVisionResult {
  text: string;
  model: string;
  providerId: AiProviderId;
}

/**
 * Stream a response body while accumulating UTF-8 bytes; abort reading and
 * cancel the stream immediately once maxBytes is exceeded (never after text()).
 */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number = MAX_UPSTREAM_RESPONSE_BYTES,
  signal?: AbortSignal,
): Promise<string> {
  const cancelQuietly = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    try { await reader.cancel(); } catch { /* already cancelled or released */ }
  };
  const contentLengthRaw = response.headers?.get?.('content-length');
  if (contentLengthRaw) {
    const contentLength = Number(contentLengthRaw);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      throw upstreamFailure();
    }
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const raw = await response.text();
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) throw upstreamFailure();
    return raw;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let total = 0;
  let text = '';

  const readNext = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (!signal) return reader.read();
    if (signal.aborted) return Promise.reject(new Error('aborted'));
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error('aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      reader.read().then(
        (result) => {
          signal.removeEventListener('abort', onAbort);
          resolve(result);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  };

  try {
    for (;;) {
      const { done, value } = await readNext();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await cancelQuietly(reader);
        throw upstreamFailure();
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch (error) {
    await cancelQuietly(reader);
    throw error;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface AiVisionDeps {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

/** Call the admin-configured provider. All failures are normalized and never include credentials. */
export async function requestAiVision(input: AiVisionInput, deps: AiVisionDeps = {}): Promise<AiVisionResult> {
  const spec = buildVisionRequest({
    providerId: input.settings.providerId,
    apiKey: input.settings.apiKey,
    baseUrl: input.settings.baseUrl,
    model: input.settings.model,
    imageBase64: input.imageBase64,
    mimeType: input.mimeType,
  });
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const timeoutMs = deps.timeoutMs ?? VISION_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    let response: Response;
    try {
      response = await fetchImpl(spec.url, {
        method: spec.method,
        headers: spec.headers,
        body: spec.body,
        signal: controller.signal,
        cache: 'no-store',
      });
    } catch {
      if (timedOut || controller.signal.aborted) throw upstreamTimeout();
      throw upstreamFailure();
    }
    if (timedOut || controller.signal.aborted) throw upstreamTimeout();
    if (!response.ok) {
      try { await response.body?.cancel(); } catch { /* ignore */ }
      throw upstreamFailure();
    }
    let raw: string;
    try {
      raw = await readBoundedResponseText(response, MAX_UPSTREAM_RESPONSE_BYTES, controller.signal);
    } catch {
      if (timedOut || controller.signal.aborted) throw upstreamTimeout();
      throw upstreamFailure();
    }
    if (timedOut || controller.signal.aborted) throw upstreamTimeout();
    let payload: unknown;
    try {
      payload = JSON.parse(raw) as unknown;
    } catch {
      throw upstreamFailure();
    }
    const text = extractVisionText(input.settings.providerId, payload);
    return { text, model: spec.model, providerId: input.settings.providerId };
  } finally {
    clearTimeout(timer);
  }
}
