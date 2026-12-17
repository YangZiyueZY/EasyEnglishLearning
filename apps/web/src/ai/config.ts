import { AiError } from './errors';
import { baseUrlProblem, getProviderDef, normalizeBaseUrl, resolveModel, type ProviderDef } from './providers';
import {
  AI_CONFIG_CHANGE_EVENT,
  AI_CONFIG_STORAGE_KEY,
  DEFAULT_PROVIDER_ID,
  PROVIDER_IDS,
  createDefaultAiConfig,
  isProviderId,
  type AiConfig,
  type AiProfile,
  type ProviderId,
} from './types';

function getStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

function notifyChange(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  if (typeof CustomEvent === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent(AI_CONFIG_CHANGE_EVENT));
  } catch {
    // 忽略：通知失败不影响本地保存
  }
}

function cleanString(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function cleanModelList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const id = item.trim().slice(0, 200);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 1000) break;
  }
  return out;
}

function sanitizeProfile(raw: unknown): AiProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const apiKey = cleanString(obj.apiKey, 512);
  const baseUrl = normalizeBaseUrl(cleanString(obj.baseUrl, 500));
  const model = cleanString(obj.model, 200);
  const models = cleanModelList(obj.models);
  let modelsFetchedAt: string | undefined;
  const fetchedRaw = cleanString(obj.modelsFetchedAt, 64);
  if (fetchedRaw) {
    const time = Date.parse(fetchedRaw);
    if (Number.isFinite(time)) modelsFetchedAt = new Date(time).toISOString();
  }

  const profile: AiProfile = { apiKey };
  if (baseUrl) profile.baseUrl = baseUrl;
  if (model) profile.model = model;
  if (models !== undefined) profile.models = models;
  if (modelsFetchedAt) profile.modelsFetchedAt = modelsFetchedAt;

  const hasData = !!(apiKey || baseUrl || model || (models && models.length > 0) || modelsFetchedAt);
  return hasData ? profile : null;
}

/**
 * 把任意输入收敛为合法的 AiConfig：
 * - 只保留 7 个已知 provider；
 * - 丢弃未知字段、非法类型、无效时间；
 * - activeProvider 无效时回退到第一个已配置的 provider 或默认值。
 */
export function sanitizeAiConfig(input: unknown): AiConfig {
  const clean = createDefaultAiConfig();
  if (!input || typeof input !== 'object' || Array.isArray(input)) return clean;
  const raw = input as Record<string, unknown>;
  const profilesRaw = raw.profiles && typeof raw.profiles === 'object' && !Array.isArray(raw.profiles)
    ? (raw.profiles as Record<string, unknown>)
    : {};

  let firstConfigured: ProviderId | null = null;
  for (const id of PROVIDER_IDS) {
    const profile = sanitizeProfile(profilesRaw[id]);
    if (!profile) continue;
    clean.profiles[id] = profile;
    if (!firstConfigured) firstConfigured = id;
  }

  if (isProviderId(raw.activeProvider)) clean.activeProvider = raw.activeProvider;
  else if (firstConfigured) clean.activeProvider = firstConfigured;
  else clean.activeProvider = DEFAULT_PROVIDER_ID;

  return clean;
}

/** 读取本地 AI 配置；任何损坏/缺失/存储不可用都回退为默认空配置，不抛错。 */
export function readAiConfig(): AiConfig {
  const store = getStorage();
  if (!store) return createDefaultAiConfig();
  let raw: string | null = null;
  try {
    raw = store.getItem(AI_CONFIG_STORAGE_KEY);
  } catch {
    return createDefaultAiConfig();
  }
  if (!raw) return createDefaultAiConfig();
  try {
    return sanitizeAiConfig(JSON.parse(raw) as unknown);
  } catch {
    return createDefaultAiConfig();
  }
}

function storageWriteError(action: '保存' | '清除'): AiError {
  return new AiError(
    'storage',
    `${action}失败：浏览器本地存储不可用或空间已满（可能处于隐私模式，或站点存储被禁用）。`,
  );
}

/** 保存 AI 配置到 localStorage；失败时抛出不含密钥的 AiError。 */
export function writeAiConfig(config: AiConfig): AiConfig {
  const clean = sanitizeAiConfig(config);
  const store = getStorage();
  if (!store) throw storageWriteError('保存');
  try {
    store.setItem(AI_CONFIG_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    throw storageWriteError('保存');
  }
  notifyChange();
  return clean;
}

/** 清除本地 AI 配置（含所有 API Key）；失败时抛出 AiError。 */
export function clearAiConfig(): void {
  const store = getStorage();
  if (!store) throw storageWriteError('清除');
  try {
    store.removeItem(AI_CONFIG_STORAGE_KEY);
  } catch {
    throw storageWriteError('清除');
  }
  notifyChange();
}

/** 订阅本地 AI 配置变化（本页保存/清除，以及其它标签页的 storage 事件）。 */
export function subscribeAiConfig(listener: (config: AiConfig) => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};
  const onChange = () => listener(readAiConfig());
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === AI_CONFIG_STORAGE_KEY) onChange();
  };
  window.addEventListener(AI_CONFIG_CHANGE_EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(AI_CONFIG_CHANGE_EVENT, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

/** 新建某 provider 的空配置（官方 provider 预填默认模型）。 */
export function blankProfile(providerId: ProviderId): AiProfile {
  const def = getProviderDef(providerId);
  return { apiKey: '', model: def.defaultModel || '', models: [] };
}

export function resolveProfileModel(providerId: ProviderId, profile: AiProfile | undefined): string {
  const def = getProviderDef(providerId);
  return (profile?.model ?? '').trim() || def.defaultModel;
}

export function profileProblems(providerId: ProviderId, profile: AiProfile | undefined): string[] {
  const def = getProviderDef(providerId);
  const problems: string[] = [];
  const key = (profile?.apiKey ?? '').trim();
  const base = normalizeBaseUrl(profile?.baseUrl);
  const model = resolveProfileModel(providerId, profile);

  if (!def.keyOptional && !key) problems.push(`尚未填写 ${def.name} 的 API Key`);
  if (def.requiresBaseUrl && !base) problems.push('尚未填写 Base URL');
  if (base) {
    const issue = baseUrlProblem(base);
    if (issue) problems.push(issue);
  }
  if (!model) problems.push('尚未选择或填写模型');
  return problems;
}

export function isProfileConfigured(providerId: ProviderId, profile: AiProfile | undefined): boolean {
  return profileProblems(providerId, profile).length === 0;
}

export interface ActiveRuntime {
  providerId: ProviderId;
  def: ProviderDef;
  profile: AiProfile | undefined;
  model: string;
  problems: string[];
  ready: boolean;
}

/** 当前生效（已保存）的 AI 配置摘要；图片识词使用它。 */
export function getActiveRuntime(config: AiConfig): ActiveRuntime {
  const providerId = config.activeProvider;
  const def = getProviderDef(providerId);
  const profile = config.profiles[providerId];
  return {
    providerId,
    def,
    profile,
    model: resolveProfileModel(providerId, profile),
    problems: profileProblems(providerId, profile),
    ready: profileProblems(providerId, profile).length === 0,
  };
}

/** 把模型名归一化（Gemini 兼容 models/ 前缀），并校验非空。 */
export function normalizeModelName(providerId: ProviderId, model: string | undefined): string {
  return resolveModel(getProviderDef(providerId), model);
}
