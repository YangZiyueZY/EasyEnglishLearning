/** AI 配置只保存在浏览器本地；不随账号同步，也不发送到本项目服务端。 */

export const PROVIDER_IDS = [
  'openai',
  'anthropic',
  'gemini',
  'deepseek',
  'qwen',
  'zhipu',
  'custom',
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export const DEFAULT_PROVIDER_ID: ProviderId = 'openai';
export const AI_CONFIG_STORAGE_KEY = 'ee.ai.config.v1';
export const AI_CONFIG_CHANGE_EVENT = 'ee-ai-config-change';

export interface AiProfile {
  apiKey: string;
  /** 可选：覆盖官方 Base URL，或自定义接口必填的根地址。 */
  baseUrl?: string;
  model?: string;
  /** 最近一次从接口拉取到的模型列表（仅缓存）。 */
  models?: string[];
  /** models 的拉取时间（ISO）。 */
  modelsFetchedAt?: string;
}

export interface AiConfig {
  activeProvider: ProviderId;
  profiles: Partial<Record<ProviderId, AiProfile>>;
}

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && (PROVIDER_IDS as readonly string[]).includes(value);
}

export function createDefaultAiConfig(): AiConfig {
  return { activeProvider: DEFAULT_PROVIDER_ID, profiles: {} };
}
