import type { Db } from '../db.ts';
import { appError } from '../errors.ts';

export const AI_PROVIDER_IDS = ['openai', 'anthropic', 'gemini', 'deepseek', 'qwen', 'zhipu', 'custom'] as const;
export type AiProviderId = (typeof AI_PROVIDER_IDS)[number];
export type AiProviderKind = 'openai' | 'anthropic' | 'gemini';

export interface AiProviderMeta {
  kind: AiProviderKind;
  /** 官方默认接口根地址；custom 为空。 */
  defaultBaseUrl: string;
  /** 官方默认模型；custom 为空。 */
  defaultModel: string;
  /** 本机代理可省略 Key（仅 custom）。 */
  keyOptional: boolean;
  requiresBaseUrl: boolean;
}

/** 与 apps/api/src/services/aiSettings.ts 对齐的 7 个提供商元数据。 */
export const AI_PROVIDERS: Record<AiProviderId, AiProviderMeta> = {
  openai: {
    kind: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    keyOptional: false,
    requiresBaseUrl: false,
  },
  anthropic: {
    kind: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-5',
    keyOptional: false,
    requiresBaseUrl: false,
  },
  gemini: {
    kind: 'gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultModel: 'gemini-2.5-flash',
    keyOptional: false,
    requiresBaseUrl: false,
  },
  deepseek: {
    kind: 'openai',
    defaultBaseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    keyOptional: false,
    requiresBaseUrl: false,
  },
  qwen: {
    kind: 'openai',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-vl-plus',
    keyOptional: false,
    requiresBaseUrl: false,
  },
  zhipu: {
    kind: 'openai',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4v-flash',
    keyOptional: false,
    requiresBaseUrl: false,
  },
  custom: {
    kind: 'openai',
    defaultBaseUrl: '',
    defaultModel: '',
    keyOptional: true,
    requiresBaseUrl: true,
  },
};

export function isAiProviderId(value: unknown): value is AiProviderId {
  return typeof value === 'string' && (AI_PROVIDER_IDS as readonly string[]).includes(value);
}

export interface AiSettingsRow {
  id: number;
  enabled: number;
  provider_id: AiProviderId;
  base_url: string;
  model: string;
  api_key: string;
  updated_by: number | null;
  updated_at: string;
}

export interface AdminAiSettings {
  enabled: boolean;
  providerId: AiProviderId;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  updatedAt: string;
}

export interface AiSettingsPatch {
  enabled?: boolean;
  providerId?: AiProviderId;
  baseUrl?: string | null;
  model?: string;
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface AiDefaultsForUser {
  available: boolean;
  providerId: AiProviderId | null;
  model: string | null;
}

/** Internal-only resolved config for the proxy; never serialize this to a response. */
export interface ResolvedAiSettings {
  providerId: AiProviderId;
  baseUrl: string;
  model: string;
  apiKey: string;
}

/** Strip surrounding whitespace and trailing slashes; an empty value means use the provider default. */
export function normalizeAiBaseUrl(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\/+$/, '');
}

/** Human-readable Base URL problem; messages never contain a credential. */
export function aiBaseUrlProblem(baseUrl: string): string | null {
  const value = baseUrl.trim();
  if (!value) return 'Base URL 不能为空';
  if (/\s/.test(value)) return 'Base URL 不能包含空白字符';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'Base URL 格式不正确，应以 http:// 或 https:// 开头';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'Base URL 只支持 http:// 或 https://';
  if (url.username || url.password) return 'Base URL 不能包含用户名或密码';
  if (url.search || url.hash || value.includes('?') || value.includes('#')) {
    return 'Base URL 不能包含查询参数（?）或片段（#）';
  }
  return null;
}

export function resolveAiBaseUrl(providerId: AiProviderId, raw: string | null | undefined): string {
  return normalizeAiBaseUrl(raw) || AI_PROVIDERS[providerId].defaultBaseUrl;
}

export function resolveAiModel(providerId: AiProviderId, raw: string | null | undefined): string {
  let resolved = (raw ?? '').trim() || AI_PROVIDERS[providerId].defaultModel;
  if (providerId === 'gemini') resolved = resolved.replace(/^models\//i, '');
  return resolved;
}

type ConfigShape = Pick<AiSettingsRow, 'provider_id' | 'base_url' | 'model' | 'api_key'>;

function configProblems(config: ConfigShape): string[] {
  const meta = AI_PROVIDERS[config.provider_id];
  if (!meta) return ['不支持的 AI 提供商'];
  const problems: string[] = [];
  const rawBase = normalizeAiBaseUrl(config.base_url);
  if (rawBase) {
    const issue = aiBaseUrlProblem(rawBase);
    if (issue) problems.push(issue);
  } else if (meta.requiresBaseUrl) {
    problems.push('尚未填写 Base URL');
  }
  const effectiveBase = rawBase || meta.defaultBaseUrl;
  if (effectiveBase) {
    const issue = aiBaseUrlProblem(effectiveBase);
    if (issue && !problems.includes(issue)) problems.push(issue);
  }
  const model = resolveAiModel(config.provider_id, config.model);
  if (!model) problems.push('尚未选择或填写模型');
  if (!meta.keyOptional && !config.api_key.trim()) problems.push('尚未填写 API Key');
  return problems;
}

function effectiveBaseFor(providerId: AiProviderId, rawBaseUrl: string): string {
  return normalizeAiBaseUrl(rawBaseUrl) || AI_PROVIDERS[providerId].defaultBaseUrl;
}

function mapAdminSettings(row: AiSettingsRow): AdminAiSettings {
  return {
    enabled: row.enabled === 1,
    providerId: row.provider_id,
    baseUrl: normalizeAiBaseUrl(row.base_url),
    model: resolveAiModel(row.provider_id, row.model),
    hasApiKey: row.api_key.trim().length > 0,
    updatedAt: row.updated_at,
  };
}

/** Read the singleton row, inserting the default draft on first use. */
export async function ensureAiSettings(db: Db, nowIso: string): Promise<AiSettingsRow> {
  let row = await db.first<AiSettingsRow>('SELECT * FROM ai_default_settings WHERE id = 1');
  if (!row) {
    await db.run(
      `INSERT OR IGNORE INTO ai_default_settings
         (id, enabled, provider_id, base_url, model, api_key, updated_by, updated_at)
       VALUES (1, 0, 'openai', '', ?, '', NULL, ?)`,
      [AI_PROVIDERS.openai.defaultModel, nowIso],
    );
    row = await db.first<AiSettingsRow>('SELECT * FROM ai_default_settings WHERE id = 1');
  }
  if (!row) throw new Error('ai_default_settings unavailable');
  return row;
}

export async function getAdminAiSettings(db: Db, nowIso: string): Promise<AdminAiSettings> {
  return mapAdminSettings(await ensureAiSettings(db, nowIso));
}

export async function updateAiSettings(
  db: Db,
  patch: AiSettingsPatch,
  updatedBy: number | null,
  nowIso: string,
): Promise<AdminAiSettings> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw appError(400, 'VALIDATION_ERROR', '请求参数不合法');
  }
  if (patch.apiKey !== undefined && patch.clearApiKey !== undefined) {
    throw appError(400, 'VALIDATION_ERROR', 'apiKey 与 clearApiKey 不能同时提交');
  }
  const current = await ensureAiSettings(db, nowIso);
  const providerId = patch.providerId ?? current.provider_id;
  if (!isAiProviderId(providerId)) {
    throw appError(400, 'VALIDATION_ERROR', '不支持的 AI 提供商');
  }
  const providerChanged = providerId !== current.provider_id;
  const currentBaseRaw = normalizeAiBaseUrl(current.base_url);

  let nextBaseRaw: string;
  if (patch.baseUrl !== undefined) {
    nextBaseRaw = normalizeAiBaseUrl(patch.baseUrl);
  } else if (providerChanged) {
    // Switching provider without an explicit override falls back to that provider's default endpoint.
    nextBaseRaw = '';
  } else {
    nextBaseRaw = currentBaseRaw;
  }
  if (nextBaseRaw) {
    const issue = aiBaseUrlProblem(nextBaseRaw);
    if (issue) throw appError(400, 'VALIDATION_ERROR', issue);
  }

  if (patch.model !== undefined && (typeof patch.model !== 'string' || patch.model.trim().length > 200)) {
    throw appError(400, 'VALIDATION_ERROR', '模型名称最多 200 个字符');
  }
  let nextModel: string;
  if (patch.model !== undefined) {
    nextModel = resolveAiModel(providerId, patch.model);
  } else if (providerChanged) {
    nextModel = resolveAiModel(providerId, '');
  } else {
    nextModel = resolveAiModel(providerId, current.model);
  }

  let nextKey = current.api_key.trim();
  if (patch.apiKey !== undefined) {
    if (typeof patch.apiKey !== 'string' || !patch.apiKey.trim()) {
      throw appError(400, 'VALIDATION_ERROR', 'API Key 不能为空');
    }
    if (patch.apiKey.trim().length > 512) {
      throw appError(400, 'VALIDATION_ERROR', 'API Key 最多 512 个字符');
    }
    nextKey = patch.apiKey.trim();
  } else if (patch.clearApiKey === true) {
    nextKey = '';
  } else {
    // Never send an old credential to a different provider or endpoint.
    const currentEffectiveBase = effectiveBaseFor(current.provider_id, current.base_url);
    const nextEffectiveBase = effectiveBaseFor(providerId, nextBaseRaw);
    if (providerChanged || currentEffectiveBase !== nextEffectiveBase) nextKey = '';
  }

  const nextEnabled = patch.enabled ?? current.enabled === 1;
  const candidate: ConfigShape = {
    provider_id: providerId,
    base_url: nextBaseRaw,
    model: nextModel,
    api_key: nextKey,
  };
  if (nextEnabled) {
    const problems = configProblems(candidate);
    if (problems.length > 0) {
      throw appError(400, 'VALIDATION_ERROR', `默认 AI 配置不完整：${problems.join('；')}`);
    }
  }

  await db.run(
    `UPDATE ai_default_settings SET
       enabled = ?, provider_id = ?, base_url = ?, model = ?, api_key = ?, updated_by = ?, updated_at = ?
     WHERE id = 1`,
    [nextEnabled ? 1 : 0, providerId, nextBaseRaw, nextModel, nextKey, updatedBy, nowIso],
  );
  const row = await db.first<AiSettingsRow>('SELECT * FROM ai_default_settings WHERE id = 1');
  if (!row) throw new Error('ai_default_settings unavailable');
  return mapAdminSettings(row);
}

/** Internal proxy config, or null when the master switch/default is unusable. */
export async function resolveUsableAiSettings(db: Db, nowIso: string, aiImageEnabled: boolean): Promise<ResolvedAiSettings | null> {
  if (!aiImageEnabled) return null;
  const row = await ensureAiSettings(db, nowIso);
  if (row.enabled !== 1) return null;
  if (configProblems(row).length > 0) return null;
  const baseUrl = resolveAiBaseUrl(row.provider_id, row.base_url);
  const model = resolveAiModel(row.provider_id, row.model);
  if (!baseUrl || !model) return null;
  return { providerId: row.provider_id, baseUrl, model, apiKey: row.api_key.trim() };
}

export async function getAiDefaultsForUser(db: Db, nowIso: string, aiImageEnabled: boolean): Promise<AiDefaultsForUser> {
  const usable = await resolveUsableAiSettings(db, nowIso, aiImageEnabled);
  if (!usable) return { available: false, providerId: null, model: null };
  return { available: true, providerId: usable.providerId, model: usable.model };
}
