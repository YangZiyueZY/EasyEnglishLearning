import { appError } from '../lib/errors.ts';
import {
  AI_PROVIDERS,
  isAiProviderId,
  normalizeAiBaseUrl,
  resolveAiModel,
  type AiProviderId,
  type ResolvedAiSettings,
} from './aiSettings.ts';
import { extractVisionText } from './aiProxy.ts';

export const AI_TEXT_TIMEOUT_MS = 60_000;
const MAX_UPSTREAM_RESPONSE_CHARS = 2_000_000;

export interface AiTextRequestInput {
  providerId: AiProviderId;
  apiKey?: string;
  baseUrl: string;
  model: string;
  prompt: string;
}

export interface AiTextHttpRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  providerId: AiProviderId;
  model: string;
}

export interface AiTextResult {
  text: string;
  model: string;
  providerId: AiProviderId;
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface AiTextDeps {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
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

function textUrl(providerId: AiProviderId, base: string, model: string): string {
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

/** Build the provider-specific plain-text chat request. The API key only enters request headers. */
export function buildTextRequest(input: AiTextRequestInput): AiTextHttpRequest {
  if (!isAiProviderId(input.providerId)) throw appError(409, 'AI_DEFAULT_NOT_CONFIGURED');
  const meta = AI_PROVIDERS[input.providerId];
  const base = normalizeAiBaseUrl(input.baseUrl) || meta.defaultBaseUrl;
  const model = resolveAiModel(input.providerId, input.model);
  const key = (input.apiKey ?? '').trim();
  if (!base || !model || (!meta.keyOptional && !key)) throw appError(409, 'AI_DEFAULT_NOT_CONFIGURED');
  const prompt = input.prompt;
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
      messages: [{ role: 'user', content: prompt }],
    };
  } else if (meta.kind === 'anthropic') {
    body = {
      model,
      max_tokens: 4096,
      messages: [{ role: 'user', content: prompt }],
    };
  } else {
    body = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.4,
        responseMimeType: 'application/json',
        maxOutputTokens: 8192,
      },
    };
  }

  return {
    url: textUrl(input.providerId, base, model),
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    providerId: input.providerId,
    model,
  };
}

export interface AiTextInput {
  settings: ResolvedAiSettings;
  prompt: string;
}

/** Call the admin-configured provider for a text completion. Failures never include credentials or upstream bodies. */
export async function requestAiText(input: AiTextInput, deps: AiTextDeps = {}): Promise<AiTextResult> {
  const spec = buildTextRequest({
    providerId: input.settings.providerId,
    apiKey: input.settings.apiKey,
    baseUrl: input.settings.baseUrl,
    model: input.settings.model,
    prompt: input.prompt,
  });
  const fetchImpl: FetchLike = deps.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const timeoutMs = deps.timeoutMs ?? AI_TEXT_TIMEOUT_MS;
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
      raw = await response.text();
    } catch {
      if (timedOut || controller.signal.aborted) throw upstreamTimeout();
      throw upstreamFailure();
    }
    if (timedOut || controller.signal.aborted) throw upstreamTimeout();
    if (raw.length > MAX_UPSTREAM_RESPONSE_CHARS) throw upstreamFailure();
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
