import type {
  AnswerResponse, AntiToday, Bank, Bootstrap, CalendarData, CreateSessionResponse, CompleteSessionResponse,
  AiStudySnapshot, DictionaryResult, HeardResponse, HomeData, MarkedWordsResponse, MarkWordResponse, PrintData, QuickLookupResult, ScreenResponse, SessionKind, SessionSnapshot,
  Settings, AudioSourceChoice, SourceChoice, Accent, UndoResponse,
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

async function parseError(res: Response): Promise<ApiError> {
  let body: any = null;
  try { body = await res.json(); } catch { /* non-json */ }
  const err = body?.error;
  if (err && typeof err.code === 'string') {
    return new ApiError(res.status, err.code, err.message || '请求失败', err.details);
  }
  return new ApiError(res.status, 'HTTP_ERROR', res.status === 0 ? '网络连接失败' : '请求失败，请稍后重试');
}

/** Default request timeout (ms). Individual callers can override or pass <=0 / Infinity to disable. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export interface RequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (MUTATING.has(method)) headers['X-Requested-With'] = 'easily-english';

  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  const callerSignal = options.signal;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort(callerSignal.reason);
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  try {
    const res = await fetch(path, {
      method,
      headers,
      credentials: 'include',
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    if (res.status === 204) return undefined as T;
    if (!res.ok) throw await parseError(res);
    return (await res.json()) as T;
  } catch (e) {
    if (timedOut) throw new ApiError(0, 'REQUEST_TIMEOUT', '请求超时，请稍后重试');
    if (e instanceof ApiError || (e as Error | undefined)?.name === 'AbortError') throw e;
    throw new ApiError(0, 'NETWORK_ERROR', '网络连接失败，请检查后端服务是否已启动');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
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
    res = await fetch(path, { headers: { Accept: '*/*' }, credentials: 'include' });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', '网络连接失败，无法下载文件');
  }
  if (!res.ok) throw await parseError(res);
  const blob = await res.blob();
  return { blob, filename: filenameFromDisposition(res.headers.get('Content-Disposition')) };
}

export const api = {
  me: () => request<Bootstrap>('/api/auth/me'),
  login: (username: string, password: string) => request<Bootstrap>('/api/auth/login', { method: 'POST', body: { username, password } }),
  register: (username: string, password: string, inviteCode?: string) =>
    request<Bootstrap>('/api/auth/register', { method: 'POST', body: { username, password, inviteCode: inviteCode || undefined } }),
  logout: () => request<void>('/api/auth/logout', { method: 'POST' }),
  updateSettings: (patch: Partial<Settings>) => request<{ settings: Settings }>('/api/settings', { method: 'PATCH', body: patch }),
  uploadFont: (fileName: string, dataBase64: string) =>
    request<{ settings: Settings }>('/api/settings/font', { method: 'PUT', body: { fileName, dataBase64 } }),
  deleteFont: () => request<{ settings: Settings }>('/api/settings/font', { method: 'DELETE' }),
  async getFontFile(): Promise<Blob> {
    const { blob } = await downloadFile('/api/settings/font/file');
    return blob;
  },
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
  complete: (id: number) => request<CompleteSessionResponse>(`/api/sessions/${id}/complete`, { method: 'POST', body: {} }),
  markWord: (wordId: number, marked: boolean) =>
    request<MarkWordResponse>(`/api/words/${wordId}/mark`, { method: 'PUT', body: { marked } }),
  getMarkedWords: (bankId: number) =>
    request<MarkedWordsResponse>(`/api/words/marked?bankId=${bankId}`),
  getAiStudy: (bankId: number) => request<AiStudySnapshot>(`/api/ai-study?bankId=${bankId}`),
  saveAiStudy: (bankId: number, rawText: string, providerId: string, model: string) =>
    request<AiStudySnapshot>('/api/ai-study', { method: 'POST', body: { bankId, rawText, providerId, model } }),
  generateAiStudy: (bankId: number) =>
    request<AiStudySnapshot>('/api/ai-study/generate', { method: 'POST', body: { bankId } }),
  lookup: (word: string, source?: SourceChoice, accent?: Accent) => {
    const q = new URLSearchParams({ word });
    if (source) q.set('source', source);
    if (accent) q.set('accent', accent);
    return request<DictionaryResult>(`/api/dictionary/lookup?${q.toString()}`);
  },
  quickLookup: (word: string) => {
    const q = new URLSearchParams({ word });
    return request<QuickLookupResult>(`/api/dictionary/quick?${q.toString()}`);
  },
  getDailyWords: (bankId: number, date: string) => request<PrintData>(`/api/print/daily?bankId=${bankId}&date=${date}`),
  audioUrl: (word: string, source: AudioSourceChoice, accent: Accent) => {
    const q = new URLSearchParams({ word, source, accent });
    return `/api/dictionary/audio?${q.toString()}`;
  },
  async downloadPdf(bankId: number, date: string, ipa: boolean, accent: Accent = 'uk'): Promise<Blob> {
    const q = new URLSearchParams({ bankId: String(bankId), date, ipa: ipa ? '1' : '0', accent });
    let res: Response;
    try {
      res = await fetch(`/api/print/pdf?${q.toString()}`, { headers: { 'X-Requested-With': 'easily-english' }, credentials: 'include' });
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
  adminLogin: (username: string, password: string) => request<{ user: User }>('/api/admin/login', { method: 'POST', body: { username, password } }),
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
