/** AI 助学本地 AI 文本生成：复用浏览器本地 AI 配置（与识图共享同一份 Key）。 */
import { buildAiStudyPrompt, type AiStudyTargetWord } from '@easily/shared';
import { getActiveRuntime, readAiConfig } from './config';
import { AiError } from './errors';
import { requestText } from './providers';
import type { AiConfig, ProviderId } from './types';

export interface AiStudyLocalRequestOptions {
  /** 省略时读取浏览器当前本地配置（localStorage ee.ai.config.v1）。 */
  config?: AiConfig;
  signal?: AbortSignal;
}

export interface AiStudyLocalText {
  /** 模型返回的原始文本（JSON 由服务端解析校验后保存）。 */
  rawText: string;
  providerId: ProviderId;
  model: string;
}

export interface LocalStudyRuntimeSummary {
  ready: boolean;
  providerId: ProviderId;
  providerName: string;
  model: string;
  problems: string[];
}

/** 当前本地 AI 配置是否可用于 AI 助学（页面状态展示用，不抛错）。 */
export function summarizeLocalStudyRuntime(config: AiConfig = readAiConfig()): LocalStudyRuntimeSummary {
  const runtime = getActiveRuntime(config);
  return {
    ready: runtime.ready,
    providerId: runtime.providerId,
    providerName: runtime.def.name,
    model: runtime.model,
    problems: runtime.problems,
  };
}

/** 本地 AI 未配置完整时的统一提示；调用方会据此决定是否改用站点默认 AI。 */
export function localStudyNotConfiguredMessage(problems: readonly string[]): string {
  const detail = problems.map((item) => item.trim()).filter(Boolean).join('；');
  return detail ? `本地 AI 未配置完整：${detail}。` : '本地 AI 未配置完整：尚未填写本地 AI 配置。';
}

/** 用本地 AI 生成 AI 助学短文与题目所需的原始文本；不改动任何配置或保存数据。 */
export async function requestAiStudyText(
  words: readonly AiStudyTargetWord[],
  options: AiStudyLocalRequestOptions = {},
): Promise<AiStudyLocalText> {
  const config = options.config ?? readAiConfig();
  const runtime = getActiveRuntime(config);
  if (!runtime.ready) {
    throw new AiError('config', localStudyNotConfiguredMessage(runtime.problems), { providerId: runtime.providerId });
  }
  const prompt = buildAiStudyPrompt(
    words.map((word) => ({ headword: word.headword, meaningZh: word.meaningZh ?? '' })),
  );
  const result = await requestText({
    providerId: runtime.providerId,
    apiKey: runtime.profile?.apiKey,
    baseUrl: runtime.profile?.baseUrl,
    model: runtime.model,
    prompt,
    signal: options.signal,
  });
  return { rawText: result.text, providerId: result.providerId, model: result.model };
}
