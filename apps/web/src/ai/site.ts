import { api } from '../api/client';
import type { SiteAiDefaults } from '../api/types';
export type { SiteAiDefaults } from '../api/types';
import { AiError, isAbortError } from './errors';
import { parseModelWords, type ExtractedWords } from './extract';
import type { PreparedImage } from './image';
import { isProviderId, type ProviderId } from './types';

/** 站点默认 AI 不可用（未启用、未配置或读取失败）时的统一摘要。 */
export const UNAVAILABLE_SITE_AI_DEFAULTS: SiteAiDefaults = {
  available: false,
  providerId: null,
  model: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 只接受结构完整的默认摘要；available 为真但缺少提供商或模型时按不可用处理。 */
export function normalizeSiteAiDefaults(raw: unknown): SiteAiDefaults {
  if (!isRecord(raw)) return { ...UNAVAILABLE_SITE_AI_DEFAULTS };
  const providerId = isProviderId(raw.providerId) ? raw.providerId : null;
  const model = typeof raw.model === 'string' ? raw.model.trim() : '';
  if (raw.available !== true || !providerId || !model) return { ...UNAVAILABLE_SITE_AI_DEFAULTS };
  return { available: true, providerId, model };
}

/**
 * 读取管理员默认 AI 摘要；任何网络/后端/响应结构错误都视为“不可用”，永不抛错。
 * 这样本地配置路径不会因为站点默认接口失败而失效。
 */
export async function loadSiteAiDefaults(): Promise<SiteAiDefaults> {
  try {
    const res = await api.getAiDefaults();
    return normalizeSiteAiDefaults(res && res.defaults);
  } catch {
    return { ...UNAVAILABLE_SITE_AI_DEFAULTS };
  }
}

function abortError(): AiError {
  return new AiError('aborted', '请求已取消。');
}

/** 站点默认请求的 API 封装不接受 signal；这里用竞速让调用方能立即取消等待（请求结果随后被忽略）。 */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
    );
  });
}

export interface SiteExtractResult extends ExtractedWords {
  rawText: string;
  model: string;
  providerId: ProviderId;
}

/**
 * 通过本站服务端使用管理员默认 Key 识图。图片仅用于本次请求，由服务端转发给上游提供商，
 * 前端不会接触、存储或回显管理员 Key。失败时抛出原错误（不自动切换其它来源）。
 */
export async function extractWordsWithSiteAi(
  image: Pick<PreparedImage, 'base64' | 'mimeType'>,
  signal?: AbortSignal,
): Promise<SiteExtractResult> {
  if (signal?.aborted) throw abortError();
  let res: unknown;
  try {
    res = await raceAbort(api.extractImageWithSiteAi(image.base64, image.mimeType), signal);
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) throw abortError();
    throw err;
  }
  if (signal?.aborted) throw abortError();
  if (!isRecord(res) || typeof res.text !== 'string' || !isProviderId(res.providerId)) {
    throw new AiError('parse', '站点默认 AI 返回了无法识别的响应，请稍后重试。');
  }
  const parsed = parseModelWords(res.text);
  return {
    ...parsed,
    rawText: res.text,
    model: typeof res.model === 'string' ? res.model.trim() : '',
    providerId: res.providerId,
  };
}

/** 站点默认摘要的提供商展示名（未知 id 原样展示，不抛错）。 */
export function siteAiProviderLabel(providerId: string | null | undefined): string {
  return providerId || '未配置';
}
