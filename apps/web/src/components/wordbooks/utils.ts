import { ApiError } from '../../api/client';

/** 统一提取接口/运行时错误的中文提示。 */
export function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message || fallback;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatFileSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** 在浏览器端触发文件下载（导出词表用）。 */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export const AI_CONFIG_STORAGE_KEY = 'ee.ai.config.v1';

const PROVIDER_LABELS: Record<string, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic Claude',
  gemini: 'Google Gemini',
  deepseek: 'DeepSeek',
  qwen: '通义千问（DashScope）',
  zhipu: '智谱 GLM',
  custom: '自定义接口（OpenAI 兼容）',
};

export function providerLabel(id: string | null | undefined): string {
  if (!id) return '未选择';
  return PROVIDER_LABELS[id] ?? id;
}

export interface AiConfigSummary {
  configured: boolean;
  providerId: string | null;
  providerLabel: string;
  model: string | null;
  hasKey: boolean;
}

/**
 * 容错读取 frontend-ai 写入的本地 AI 配置（ee.ai.config.v1）。
 * 只返回摘要：绝不返回或展示 API Key 本身。
 */
export function readAiConfigSummary(): AiConfigSummary {
  const empty: AiConfigSummary = { configured: false, providerId: null, providerLabel: '未配置', model: null, hasKey: false };
  try {
    if (typeof window === 'undefined') return empty;
    const raw = window.localStorage.getItem(AI_CONFIG_STORAGE_KEY);
    if (!raw) return empty;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return empty;
    const cfg = parsed as { activeProvider?: unknown; profiles?: unknown };
    const activeProvider = typeof cfg.activeProvider === 'string' && cfg.activeProvider.trim() ? cfg.activeProvider.trim() : null;
    const profiles = cfg.profiles && typeof cfg.profiles === 'object' ? (cfg.profiles as Record<string, unknown>) : {};
    const profileRaw = activeProvider ? profiles[activeProvider] : undefined;
    const profile = profileRaw && typeof profileRaw === 'object'
      ? (profileRaw as { apiKey?: unknown; model?: unknown })
      : null;
    const hasKey = !!profile && typeof profile.apiKey === 'string' && profile.apiKey.trim().length > 0;
    const model = profile && typeof profile.model === 'string' && profile.model.trim() ? profile.model.trim() : null;
    return {
      configured: hasKey,
      providerId: activeProvider,
      providerLabel: providerLabel(activeProvider),
      model,
      hasKey,
    };
  } catch {
    return empty;
  }
}
