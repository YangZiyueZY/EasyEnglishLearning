export type SourceChoice = 'auto' | 'iciba' | 'baidu' | 'youdao';
export type AudioSourceChoice = 'auto' | 'iciba' | 'baidu' | 'youdao' | 'lxznjy';
export type Accent = 'us' | 'uk';
export type Theme = 'light' | 'dark';
export type WordFontScale = 'standard' | 'large' | 'xlarge' | 'xxlarge';
export type FontFormat = 'ttf' | 'otf' | 'woff' | 'woff2';
export type AccentPalette = 'valley' | 'wuling' | 'ember' | 'abyss' | 'foundation';
export type MotionLevel = 'off' | 'soft' | 'standard' | 'lively';

export type UserRole = 'user' | 'admin';
export interface User { id: number; username: string; timezone: string; role: UserRole; }
export interface CustomFontInfo {
  fileName: string;
  format: FontFormat;
  sizeBytes: number;
  updatedAt: string;
}
export interface Settings {
  currentBankId: number | null;
  audioSource: AudioSourceChoice;
  explainSource: SourceChoice;
  accent: Accent;
  theme: Theme;
  wordFontScale: WordFontScale;
  customFont: CustomFontInfo | null;
  accentPalette: AccentPalette;
  motionLevel: MotionLevel;
  contourEnabled: boolean;
}
export type BankKind = 'official' | 'custom';
export interface Bank {
  id: number; slug: string; title: string; description: string; wordCount: number;
  /** 词库类型；旧接口未返回时按 official 处理。 */
  kind?: BankKind;
  ownerUserId?: number | null;
  version?: string | null;
}
export interface Bootstrap { user: User; settings: Settings; banks: Bank[]; }

export interface Word {
  id: number; headword: string; phoneticUs: string | null; phoneticUk: string | null;
  meaningZh: string; pos: string | null;
  marked?: boolean;
}
export interface ScreeningItem extends Word { decision: 'known' | 'unknown' | null; }
export interface ScreeningStats {
  known: number; unknown: number; limit: 45; remainingUnseen: number;
  canUndo: boolean; lastStepNo: number | null;
}
export interface ScreeningStep { stepNo: number; wordId: number; decision: 'known' | 'unknown'; }
export type SessionKind = 'learn' | 'review' | 'anti';
export type SessionPhase = 'screening' | 'recognizing' | 'testing' | 'reviewing' | 'anti_answering' | 'completed';
export type SessionStatus = 'active' | 'completed' | 'abandoned';
export interface SessionWord extends Word {
  marked: boolean;
  heard: boolean;
  answer: 'known' | 'forgot' | null;
  answeredAt: string | null;
  source: 'screened_unknown' | 'today' | 'weighted' | 'due';
  groupNo: number | null;
  position: number;
  weight: number | null;
}
export interface FinalReviewAnswer { wordId: number; result: 'known' | 'forgot'; answeredAt: string; }
export interface FinalReviewState {
  round: number;
  wordIds: number[];
  answers: FinalReviewAnswer[];
  initialWrongWordIds: number[];
  stats: { total: number; answered: number; known: number; forgotten: number };
}
export interface FinalReviewRoundSummary {
  round: number; total: number; known: number; forgotten: number;
}
export interface FinalReviewReport {
  initialWrongCount: number;
  rounds: FinalReviewRoundSummary[];
  finalWrongCount: number;
}
export interface SessionReport {
  kind: 'learn_test' | 'review' | 'anti';
  total: number; known: number; forgotten: number;
  accuracy: number | null;
  forgottenWords: Array<{ id: number; headword: string; meaningZh: string }>;
  sessionTotal: number | null;
  sessionKnown: number | null;
  remainingDue: number | null;
  finalReview?: FinalReviewReport | null;
  completedAt: string;
}
export interface SessionSnapshot {
  id: number; bankId: number; bankTitle: string;
  kind: SessionKind; phase: SessionPhase; status: SessionStatus;
  testStage: 'initial' | 'final';
  localDate: string; revision: number; createdAt: string; updatedAt: string;
  screening: { items: ScreeningItem[]; stats: ScreeningStats } | null;
  words: SessionWord[];
  groups: Array<{ groupNo: number; wordIds: number[] }>;
  stats: { total: number; answered: number; known: number; forgotten: number } | null;
  finalReview: FinalReviewState | null;
  report: SessionReport | null;
}
export interface ActiveSessionRef { id: number; phase: string; }
export interface AntiToday {
  localDate: string;
  status: 'none' | 'available' | 'in_progress' | 'done';
  dueCount: number; overdueCount: number; activeSessionId: number | null;
  todayReport: SessionReport | null;
}
export interface CalendarDay {
  date: string; dueCount: number; doneCount: number; pendingCount: number;
  answeredCount: number; lateCount: number;
  state: 'none' | 'planned' | 'done' | 'today' | 'overdue' | 'makeup';
}
export interface HomeStats {
  total: number; known: number; toLearn: number; learning: number; learned: number; unseen: number;
  inLearning: number; learnedTotal: number; remaining: number; todayLearned: number;
}
export interface HomeData {
  bank: Bank;
  stats: HomeStats;
  activeSessions: { learn: ActiveSessionRef | null; review: ActiveSessionRef | null; anti: ActiveSessionRef | null; };
  reviewPool: { mCount: number; pCount: number; total: number; };
  anti: AntiToday;
  today: string;
}
export interface CalendarData { today: string; from: string; to: string; days: CalendarDay[]; }
export interface PrintWord { id: number; headword: string; phoneticUs: string | null; phoneticUk: string | null; meaningZh: string; pos: string | null; }
export interface PrintData { bank: Bank; date: string; count: number; words: PrintWord[]; }
export interface DictionaryDefinition { pos?: string; zh: string; en?: string; }
export interface DictionaryExample { en: string; zh?: string; }
export interface DictionaryResult {
  word: string; phonetic: string | null; phoneticUs: string | null; phoneticUk: string | null;
  definitions: DictionaryDefinition[]; examples: DictionaryExample[];
  source: 'iciba' | 'baidu' | 'youdao' | 'local'; requestedSource: SourceChoice; fallback: boolean; fetchedAt: string;
}
export interface QuickLookupMark { wordId: number; bankId: number; marked: boolean; }
export interface QuickLookupResult extends DictionaryResult {
  queriedWord: string;
  matchedWord: string;
  lemmaFallback: boolean;
  mark: QuickLookupMark | null;
}
export interface ScreenResponse { step: ScreeningStep; stats: ScreeningStats; }
export interface UndoResponse { undoneStep: ScreeningStep; restoredDecision: 'known' | 'unknown' | null; stats: ScreeningStats; }
export interface HeardResponse { wordId: number; heard: true; learnedOn: string | null; }
export interface AnswerResponse {
  accepted: boolean; item: { wordId: number; result: 'known' | 'forgot'; answeredAt: string };
  stats: { total: number; answered: number; known: number; forgotten: number };
}
export interface MarkWordResponse { wordId: number; marked: boolean; }
export interface MarkedWordsResponse { bankId: number; count: number; words: Word[]; }
export type AiStudySource = 'local' | 'site';
export interface AiStudyQuestion {
  question: string;
  options: string[];
  answerIndex: number;
  explanation: string;
}
export interface AiStudyContent { passage: string; questions: AiStudyQuestion[]; }
export interface AiStudySaved {
  content: AiStudyContent;
  wordIds: number[];
  source: AiStudySource;
  providerId: string | null;
  model: string | null;
  generatedAt: string;
}
export interface AiStudySnapshot {
  bankId: number;
  bankTitle: string;
  date: string;
  words: Word[];
  saved: AiStudySaved | null;
}
export interface CreateSessionResponse { sessionId: number; created: boolean; }
export interface DailyReportResponse { report: SessionReport; }
export interface CompleteSessionResponse { report: SessionReport | null; snapshot: SessionSnapshot; }

/* ---------- 词库中心 / 自建词库 ---------- */
export type WordbookCatalogStatus = 'idle' | 'downloading' | 'ready' | 'failed';
export type WordbookManifestSource = 'remote' | 'cache' | 'local' | 'none';
export interface WordbookManifestInfo {
  source: WordbookManifestSource;
  fetchedAt: string | null;
  stale: boolean;
  error?: string | null;
}
export interface WordbookCatalogItem {
  slug: string;
  title: string;
  description: string;
  sourceBookId: string | null;
  sortOrder: number;
  version: string | null;
  zipUrl: string;
  sha256: string | null;
  fileSize: number | null;
  wordCount: number;
  /** 后台任务状态；`downloading` 可能是新版本导入中，此时 bankId 非 null 的旧版本仍可正常选择。 */
  status: WordbookCatalogStatus;
  /** 已入库的官方词库 id；非 null 即表示当前可用，不受后台更新状态阻塞。 */
  bankId: number | null;
  downloadedAt: string | null;
  lastError: string | null;
  updateAvailable: boolean;
  bankWordCount: number | null;
}
export interface WordbookListResponse {
  manifest: WordbookManifestInfo;
  catalog: WordbookCatalogItem[];
  customBanks: Bank[];
}
/** select 只切换/返回当前可用词库，不会同步下载整本或启动后台导入。 */
export interface SelectCatalogResponse { bank: Bank; catalog: WordbookCatalogItem; }

export type EnrichmentStatus = 'pending' | 'done' | 'failed';
export interface CustomWord {
  id: number;
  headword: string;
  normalized: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  meaningZh: string | null;
  pos: string | null;
  enrichmentStatus: EnrichmentStatus;
  createdAt: string;
}
export interface CustomBankDetail {
  bank: Bank;
  words: CustomWord[];
  total: number;
  filteredTotal: number;
  pendingEnrichment: number;
}
export interface CustomBankInput { title: string; description?: string; }
export interface CustomBankPatch { title?: string; description?: string; }
export interface CustomWordPatch { headword?: string; meaningZh?: string; phoneticUs?: string; phoneticUk?: string; pos?: string; }
export type CustomWordInput =
  | string
  | { headword: string; meaningZh?: string; phoneticUs?: string; phoneticUk?: string; pos?: string; definitions?: unknown; examples?: unknown };
export interface InvalidWord { value: string; reason: string; }
export interface AddCustomWordsResult {
  added: number;
  skipped: number;
  invalid: InvalidWord[];
  pendingEnrichment: number;
}
export interface ImportCustomBankResult extends AddCustomWordsResult { total: number; }
export interface DeleteCustomBankResult { ok: true; currentBankId: number | null; }
export interface BatchDeleteWordsResult { deleted: number; }
export interface EnrichCustomBankResult { queued: number; }
export type CustomBankImportFormat = 'json' | 'csv' | 'text';
export type CustomBankExportFormat = 'json' | 'csv';

/* ---------- 站点配置（公开） ---------- */
export interface PublicSiteFeatures {
  customBanks: boolean;
  aiImageRecognition: boolean;
}
export interface PublicSite {
  siteName: string;
  siteSubtitle: string;
  announcement: string;
  registrationOpen: boolean;
  inviteRequired: boolean;
  maintenanceMode: boolean;
  defaultTheme: Theme;
  features: PublicSiteFeatures;
  updatedAt: string;
}

/* ---------- 管理后台 ---------- */
export interface AdminUser {
  id: number;
  username: string;
  role: UserRole;
  disabled: boolean;
  disabledAt: string | null;
  timezone: string;
  createdAt: string;
  lastLoginAt: string | null;
  currentBankId: number | null;
  learnedCount: number;
  knownCount: number;
  learningCount: number;
  customBankCount: number;
  activeSessionCount: number;
  studySessionCount: number;
}
export interface AdminOverview {
  users: { total: number; admins: number; enabledAdmins: number; disabled: number };
  learning: { learnedWords: number; studySessions: number };
  banks: { official: number; custom: number };
  catalog: { total: number; ready: number; idle: number; failed: number; downloading: number };
  activeSessions: number;
  recentUsers: AdminUser[];
  site: {
    siteName: string;
    maintenanceMode: boolean;
    registrationEnabled: boolean;
    customBanksEnabled: boolean;
    aiImageEnabled: boolean;
  };
}
export type AdminRoleFilter = '' | 'user' | 'admin';
export type AdminStatusFilter = '' | 'enabled' | 'disabled';
export interface AdminUserListQuery {
  q?: string;
  role?: AdminRoleFilter;
  status?: AdminStatusFilter;
  page?: number;
  limit?: number;
}
export interface AdminUserListResponse {
  users: AdminUser[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  summary: { totalUsers: number; admins: number; disabledUsers: number };
  filters: { q: string; role: AdminRoleFilter; status: AdminStatusFilter };
}
export interface AdminUserCreateInput {
  username: string;
  password: string;
  role?: UserRole;
  timezone?: string;
  disabled?: boolean;
}
export interface AdminUserPatch {
  username?: string;
  timezone?: string;
  role?: UserRole;
  disabled?: boolean;
}
export interface AdminSiteSettings {
  siteName: string;
  siteSubtitle: string;
  announcement: string;
  registrationEnabled: boolean;
  inviteCode: string;
  maintenanceMode: boolean;
  defaultTheme: Theme;
  defaultTimezone: string;
  customBanksEnabled: boolean;
  aiImageEnabled: boolean;
  updatedAt: string;
}
export type AdminSiteSettingsPatch = Partial<Omit<AdminSiteSettings, 'updatedAt'>>;

/* ---------- 站点默认 AI 配置（后端代理，Key 不下发） ---------- */
export type AiProviderName = 'openai' | 'anthropic' | 'gemini' | 'deepseek' | 'qwen' | 'zhipu' | 'custom';
export interface AdminAiSettings {
  enabled: boolean;
  providerId: AiProviderName;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  updatedAt: string;
}
export interface AdminAiSettingsPatch {
  enabled?: boolean;
  providerId?: AiProviderName;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  clearApiKey?: boolean;
}
export interface SiteAiDefaults {
  available: boolean;
  providerId: AiProviderName | null;
  model: string | null;
}
export interface SiteAiExtractResponse {
  text: string;
  model: string;
  providerId: AiProviderName;
}

/* ---------- 管理后台：用户学习进度 ---------- */
export type ProgressWordStatus = 'known' | 'to_learn' | 'learning' | 'learned';
export type ProgressStatusFilter = '' | ProgressWordStatus;
export interface AdminProgressSummary {
  totalTracked: number;
  known: number;
  toLearn: number;
  learning: number;
  learned: number;
  banksWithProgress: number;
  activeSessions: number;
}
export interface AdminProgressBank {
  id: number;
  title: string;
  kind: BankKind;
  wordCount: number;
  tracked: number;
  known: number;
  toLearn: number;
  learning: number;
  learned: number;
}
export interface AdminProgressWord {
  id: number;
  wordId: number;
  bankId: number;
  bankTitle: string;
  headword: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  meaningZh: string;
  pos: string | null;
  status: ProgressWordStatus;
  firstQueuedAt: string | null;
  firstHeardAt: string | null;
  learnedOn: string | null;
  learnedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface AdminProgressUser {
  id: number;
  username: string;
  role: UserRole;
  disabled: boolean;
  timezone: string;
  createdAt: string;
  lastLoginAt: string | null;
}
export interface AdminUserProgressResponse {
  user: AdminProgressUser;
  summary: AdminProgressSummary;
  banks: AdminProgressBank[];
  words: AdminProgressWord[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  filters: { bankId: number | null; status: ProgressStatusFilter; q: string };
}
export interface AdminProgressCandidateWord {
  id: number;
  headword: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  meaningZh: string;
  pos: string | null;
}
export interface AdminProgressCandidatesResponse {
  bank: { id: number; title: string; kind: BankKind; wordCount: number };
  words: AdminProgressCandidateWord[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  filters: { q: string };
}
export interface AdminProgressAddInput { bankId: number; wordIds: number[]; status: 'known'; }
export interface AdminProgressAddResponse { ok: true; added: number; skipped: number; summary: AdminProgressSummary; }
export interface AdminProgressRemoveResponse { ok: true; removed: number; summary: AdminProgressSummary; }
