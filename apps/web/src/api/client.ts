import type {
  AnswerResponse, AntiToday, Bank, Bootstrap, CalendarData, CreateSessionResponse, DailyReportResponse,
  DictionaryResult, HeardResponse, HomeData, PrintData, ScreenResponse, SessionKind, SessionSnapshot,
  Settings, SourceChoice, Accent, UndoResponse,
  AddCustomWordsResult, BatchDeleteWordsResult, CustomBankDetail, CustomBankExportFormat, CustomBankImportFormat,
  CustomBankInput, CustomBankPatch, CustomWord, CustomWordInput, CustomWordPatch, DeleteCustomBankResult,
  EnrichCustomBankResult, ImportCustomBankResult, SelectCatalogResponse, WordbookListResponse,
  PublicSite, User, AdminUser, AdminOverview, AdminUserListQuery, AdminUserListResponse,
  AdminUserCreateInput, AdminUserPatch, AdminSiteSettings, AdminSiteSettingsPatch,
  AdminAiSettings, AdminAiSettingsPatch, SiteAiDefaults, SiteAiExtractResponse,
  AdminUserProgressResponse, AdminProgressCandidatesResponse, AdminProgressAddInput,
  AdminProgressAddResponse, AdminProgressRemoveResponse, ProgressStatusFilter,
} from './types';

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const MUTATING = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

/** D1 Sessions API bookmark 头：Worker 在写请求后返回，前端在后续请求透明回传。 */
export const D1_BOOKMARK_HEADER = 'x-ee-d1-bookmark';
/** 只保存在当前标签页的 sessionStorage，不写入 URL、日志或缓存对象。 */
export const D1_BOOKMARK_STORAGE_KEY = 'ee.d1.bookmark';
const D1_BOOKMARK_MAX_LENGTH = 4096;

function bookmarkStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function normalizeBookmark(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > D1_BOOKMARK_MAX_LENGTH) return null;
  // Header 值只接受可见 ASCII；坏值直接丢弃，避免污染后续请求头。
  if (!/^[\x21-\x7e]+$/.test(trimmed)) return null;
  return trimmed;
}

/** 读取最近一次响应保存的 D1 bookmark；无存储/无值时返回 null。 */
export function getD1Bookmark(): string | null {
  try {
    return normalizeBookmark(bookmarkStorage()?.getItem(D1_BOOKMARK_STORAGE_KEY));
  } catch {
    return null;
  }
}

/** 保存 D1 bookmark；空值、超长或存储不可写时静默忽略，不影响请求。 */
export function saveD1Bookmark(value: string | null | undefined): void {
  const bookmark = normalizeBookmark(value);
  if (!bookmark) return;
  try { bookmarkStorage()?.setItem(D1_BOOKMARK_STORAGE_KEY, bookmark); } catch { /* ignore */ }
}

/** 清除 D1 bookmark；登录/登出时调用，避免跨用户复用同一个会话书签。 */
export function clearD1Bookmark(): void {
  try { bookmarkStorage()?.removeItem(D1_BOOKMARK_STORAGE_KEY); } catch { /* ignore */ }
}

/** 只对同源请求透传 bookmark；第三方地址不携带。 */
function isSameOrigin(path: string): boolean {
  if (!/^[a-z][a-z0-9+.-]*:/i.test(path) && !path.startsWith('//')) return true;
  try {
    if (typeof location === 'undefined') return false;
    return new URL(path, location.href).origin === location.origin;
  } catch {
    return false;
  }
}

function captureBookmark(res: Response): void {
  try {
    const headers = res?.headers;
    if (!headers || typeof headers.get !== 'function') return;
    saveD1Bookmark(headers.get(D1_BOOKMARK_HEADER));
  } catch { /* ignore */ }
}

/**
 * 统一 fetch：带上最近一次保存的 bookmark，并在响应到达时保存新 bookmark。
 * 错误响应也会先保存再交给调用方解析，正常请求/下载/PDF 的返回与错误处理不变。
 */
async function fetchWithBookmark(path: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  if (isSameOrigin(path)) {
    const bookmark = getD1Bookmark();
    if (bookmark && !headers.has(D1_BOOKMARK_HEADER)) headers.set(D1_BOOKMARK_HEADER, bookmark);
  }
  const res = await fetch(path, { ...init, headers });
  captureBookmark(res);
  return res;
}

async function parseError(res: Response): Promise<ApiError> {
  let body: any = null;
  try { body = await res.json(); } catch { /* non-json */ }
  const err = body?.error;
  if (err && typeof err.code === 'string') {
    return new ApiError(res.status, err.code, err.message || '请求失败', err.details);
  }
  return new ApiError(res.status, 'HTTP_ERROR', res.status === 0 ? '网络连接失败' : '请求失败，请稍后重试');
}

async function request<T>(path: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (MUTATING.has(method)) headers['X-Requested-With'] = 'easily-english';
  let res: Response;
  try {
    res = await fetchWithBookmark(path, {
      method,
      headers,
      credentials: 'include',
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(0, 'NETWORK_ERROR', '网络连接失败，请检查后端服务是否已启动');
  }
  if (res.status === 204) return undefined as T;
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as T;
}

/** 解析 Content-Disposition 里的文件名（支持 RFC 5987 filename*）。 */
function filenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i.exec(header);
  if (star) {
    const raw = star[1].trim().replace(/^"|"$/g, '');
    try { return decodeURIComponent(raw); } catch { return raw; }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plain ? plain[1].trim() : null;
}

/** 带登录凭据下载文件；GET 不需要 CSRF 头。失败时按 ApiError 解析 JSON 错误体。 */
async function downloadFile(path: string): Promise<{ blob: Blob; filename: string | null }> {
  let res: Response;
  try {
    res = await fetchWithBookmark(path, { headers: { Accept: '*/*' }, credentials: 'include' });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', '网络连接失败，无法下载文件');
  }
  if (!res.ok) throw await parseError(res);
  const blob = await res.blob();
  return { blob, filename: filenameFromDisposition(res.headers.get('Content-Disposition')) };
}

export const api = {
  me: () => request<Bootstrap>('/api/auth/me'),
  login: (username: string, password: string) => {
    clearD1Bookmark();
    return request<Bootstrap>('/api/auth/login', { method: 'POST', body: { username, password } });
  },
  register: (username: string, password: string, inviteCode?: string) => {
    clearD1Bookmark();
    return request<Bootstrap>('/api/auth/register', { method: 'POST', body: { username, password, inviteCode: inviteCode || undefined } });
  },
  async logout(): Promise<void> {
    clearD1Bookmark();
    try {
      await request<void>('/api/auth/logout', { method: 'POST' });
    } finally {
      clearD1Bookmark();
    }
  },
  updateSettings: (patch: Partial<Settings>) => request<{ settings: Settings }>('/api/settings', { method: 'PATCH', body: patch }),
  getHome: (bankId: number) => request<HomeData>(`/api/banks/${bankId}/home`),
  getAntiToday: (bankId: number) => request<AntiToday>(`/api/anti/today?bankId=${bankId}`),
  getCalendar: (bankId: number, from: string, to: string) =>
    request<CalendarData>(`/api/anti/calendar?bankId=${bankId}&from=${from}&to=${to}`),
  createSession: (kind: SessionKind, bankId: number) =>
    request<CreateSessionResponse>('/api/sessions', { method: 'POST', body: { kind, bankId } }),
  getSession: (id: number) => request<SessionSnapshot>(`/api/sessions/${id}`),
  screen: (id: number, wordId: number, decision: 'known' | 'unknown') =>
    request<ScreenResponse>(`/api/sessions/${id}/screen`, { method: 'POST', body: { wordId, decision } }),
  undo: (id: number) => request<UndoResponse>(`/api/sessions/${id}/screen/undo`, { method: 'POST', body: {} }),
  startRecognize: (id: number) => request<SessionSnapshot>(`/api/sessions/${id}/start-recognize`, { method: 'POST', body: {} }),
  heard: (id: number, wordId: number) =>
    request<HeardResponse>(`/api/sessions/${id}/heard`, { method: 'POST', body: { wordId } }),
  startTest: (id: number) => request<SessionSnapshot>(`/api/sessions/${id}/start-test`, { method: 'POST', body: {} }),
  answer: (id: number, wordId: number, result: 'known' | 'forgot') =>
    request<AnswerResponse>(`/api/sessions/${id}/answer`, { method: 'POST', body: { wordId, result } }),
  complete: (id: number) => request<DailyReportResponse>(`/api/sessions/${id}/complete`, { method: 'POST', body: {} }),
  lookup: (word: string, source?: SourceChoice, accent?: Accent) => {
    const q = new URLSearchParams({ word });
    if (source) q.set('source', source);
    if (accent) q.set('accent', accent);
    return request<DictionaryResult>(`/api/dictionary/lookup?${q.toString()}`);
  },
  getDailyWords: (bankId: number, date: string) => request<PrintData>(`/api/print/daily?bankId=${bankId}&date=${date}`),
  audioUrl: (word: string, source: SourceChoice, accent: Accent) => {
    const q = new URLSearchParams({ word, source, accent });
    return `/api/dictionary/audio?${q.toString()}`;
  },
  async downloadPdf(bankId: number, date: string, ipa: boolean): Promise<Blob> {
    const q = new URLSearchParams({ bankId: String(bankId), date, ipa: ipa ? '1' : '0' });
    let res: Response;
    try {
      res = await fetchWithBookmark(`/api/print/pdf?${q.toString()}`, { headers: { 'X-Requested-With': 'easily-english' }, credentials: 'include' });
    } catch {
      throw new ApiError(0, 'NETWORK_ERROR', '网络连接失败，无法导出 PDF');
    }
    if (!res.ok) throw await parseError(res);
    return await res.blob();
  },

  /* ---------- 词库中心 / 官方词库 ---------- */
  listWordbooks: (options: { refresh?: boolean } = {}) =>
    request<WordbookListResponse>(`/api/wordbooks${options.refresh ? '?refresh=1' : ''}`),
  refreshWordbooks: () => request<WordbookListResponse>('/api/wordbooks/refresh', { method: 'POST', body: {} }),
  selectCatalogBook: (slug: string) =>
    request<SelectCatalogResponse>(`/api/wordbooks/catalog/${encodeURIComponent(slug)}/select`, { method: 'POST', body: {} }),

  /* ---------- 自建词库 ---------- */
  createCustomBank: (input: CustomBankInput) =>
    request<{ bank: Bank }>('/api/custom-banks', { method: 'POST', body: input }),
  getCustomBank: (id: number, params: { q?: string; limit?: number; offset?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.q) q.set('q', params.q);
    if (params.limit !== undefined) q.set('limit', String(params.limit));
    if (params.offset !== undefined) q.set('offset', String(params.offset));
    const qs = q.toString();
    return request<CustomBankDetail>(`/api/custom-banks/${id}${qs ? `?${qs}` : ''}`);
  },
  updateCustomBank: (id: number, patch: CustomBankPatch) =>
    request<{ bank: Bank }>(`/api/custom-banks/${id}`, { method: 'PATCH', body: patch }),
  deleteCustomBank: (id: number) =>
    request<DeleteCustomBankResult>(`/api/custom-banks/${id}`, { method: 'DELETE' }),
  addCustomWords: (id: number, words: CustomWordInput[]) =>
    request<AddCustomWordsResult>(`/api/custom-banks/${id}/words`, { method: 'POST', body: { words } }),
  updateCustomWord: (id: number, wordId: number, patch: CustomWordPatch) =>
    request<{ word: CustomWord }>(`/api/custom-banks/${id}/words/${wordId}`, { method: 'PATCH', body: patch }),
  deleteCustomWord: (id: number, wordId: number) =>
    request<{ ok: true }>(`/api/custom-banks/${id}/words/${wordId}`, { method: 'DELETE' }),
  batchDeleteCustomWords: (id: number, wordIds: number[]) =>
    request<BatchDeleteWordsResult>(`/api/custom-banks/${id}/words/batch-delete`, { method: 'POST', body: { wordIds } }),
  importCustomBank: (id: number, format: CustomBankImportFormat, content: string) =>
    request<ImportCustomBankResult>(`/api/custom-banks/${id}/import`, { method: 'POST', body: { format, content } }),
  exportCustomBank: (id: number, format: CustomBankExportFormat) =>
    downloadFile(`/api/custom-banks/${id}/export?format=${format}`),
  enrichCustomBank: (id: number) =>
    request<EnrichCustomBankResult>(`/api/custom-banks/${id}/enrich`, { method: 'POST', body: {} }),

  /* ---------- 站点配置（公开） ---------- */
  getSite: () => request<{ site: PublicSite }>('/api/site'),

  /* ---------- 管理后台 ---------- */
  adminLogin: (username: string, password: string) => {
    clearD1Bookmark();
    return request<{ user: User }>('/api/admin/login', { method: 'POST', body: { username, password } });
  },
  adminOverview: () => request<AdminOverview>('/api/admin/overview'),
  adminListUsers: (query: AdminUserListQuery = {}) => {
    const q = new URLSearchParams();
    if (query.q) q.set('q', query.q);
    if (query.role) q.set('role', query.role);
    if (query.status) q.set('status', query.status);
    if (query.page !== undefined) q.set('page', String(query.page));
    if (query.limit !== undefined) q.set('limit', String(query.limit));
    const qs = q.toString();
    return request<AdminUserListResponse>(`/api/admin/users${qs ? `?${qs}` : ''}`);
  },
  adminGetUser: (id: number) => request<{ user: AdminUser }>(`/api/admin/users/${id}`),
  adminCreateUser: (input: AdminUserCreateInput) =>
    request<{ user: AdminUser }>('/api/admin/users', { method: 'POST', body: input }),
  adminUpdateUser: (id: number, patch: AdminUserPatch) =>
    request<{ user: AdminUser }>(`/api/admin/users/${id}`, { method: 'PATCH', body: patch }),
  adminResetPassword: (id: number, password: string) =>
    request<{ ok: true; revokedSessions: number }>(`/api/admin/users/${id}/reset-password`, { method: 'POST', body: { password } }),
  adminLogoutUser: (id: number) =>
    request<{ ok: true; revokedSessions: number }>(`/api/admin/users/${id}/logout`, { method: 'POST', body: {} }),
  adminDeleteUser: (id: number) =>
    request<{ ok: true }>(`/api/admin/users/${id}`, { method: 'DELETE' }),
  adminGetSettings: () => request<{ settings: AdminSiteSettings }>('/api/admin/settings'),
  adminUpdateSettings: (patch: AdminSiteSettingsPatch) =>
    request<{ settings: AdminSiteSettings }>('/api/admin/settings', { method: 'PATCH', body: patch }),

  /* ---------- 管理员：默认 AI 配置与用户学习进度 ---------- */
  adminGetAiSettings: () => request<{ settings: AdminAiSettings }>('/api/admin/ai-settings'),
  adminUpdateAiSettings: (patch: AdminAiSettingsPatch) =>
    request<{ settings: AdminAiSettings }>('/api/admin/ai-settings', { method: 'PATCH', body: patch }),
  getAiDefaults: () => request<{ defaults: SiteAiDefaults }>('/api/ai/defaults'),
  extractImageWithSiteAi: (imageBase64: string, mimeType: string) =>
    request<SiteAiExtractResponse>('/api/ai/extract', { method: 'POST', body: { imageBase64, mimeType } }),
  adminGetUserProgress: (id: number, query: {
    bankId?: number; status?: ProgressStatusFilter; q?: string; page?: number; limit?: number;
  } = {}) => {
    const q = new URLSearchParams();
    if (query.bankId) q.set('bankId', String(query.bankId));
    if (query.status) q.set('status', query.status);
    if (query.q) q.set('q', query.q);
    if (query.page !== undefined) q.set('page', String(query.page));
    if (query.limit !== undefined) q.set('limit', String(query.limit));
    const qs = q.toString();
    return request<AdminUserProgressResponse>(`/api/admin/users/${id}/progress${qs ? `?${qs}` : ''}`);
  },
  adminGetProgressCandidates: (id: number, query: { bankId: number; q?: string; page?: number; limit?: number }) => {
    const q = new URLSearchParams({ bankId: String(query.bankId) });
    if (query.q) q.set('q', query.q);
    if (query.page !== undefined) q.set('page', String(query.page));
    if (query.limit !== undefined) q.set('limit', String(query.limit));
    return request<AdminProgressCandidatesResponse>(`/api/admin/users/${id}/progress/candidates?${q.toString()}`);
  },
  adminAddProgressWords: (id: number, input: AdminProgressAddInput) =>
    request<AdminProgressAddResponse>(`/api/admin/users/${id}/progress/words`, { method: 'POST', body: input }),
  adminRemoveProgressWord: (id: number, wordId: number) =>
    request<AdminProgressRemoveResponse>(`/api/admin/users/${id}/progress/words/${wordId}`, { method: 'DELETE' }),
};

export type { Bank };
