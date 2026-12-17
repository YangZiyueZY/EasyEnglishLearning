export type SourceChoice = 'auto' | 'iciba' | 'baidu' | 'youdao';
export type Accent = 'us' | 'uk';
export type Theme = 'light' | 'dark';

export interface User { id: number; username: string; timezone: string; }
export interface Settings {
  currentBankId: number | null;
  audioSource: SourceChoice;
  explainSource: SourceChoice;
  accent: Accent;
  theme: Theme;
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
  heard: boolean;
  answer: 'known' | 'forgot' | null;
  answeredAt: string | null;
  source: 'screened_unknown' | 'today' | 'weighted' | 'due';
  groupNo: number | null;
  position: number;
  weight: number | null;
}
export interface SessionReport {
  kind: 'learn_test' | 'review' | 'anti';
  total: number; known: number; forgotten: number;
  accuracy: number | null;
  forgottenWords: Array<{ id: number; headword: string; meaningZh: string }>;
  sessionTotal: number | null;
  sessionKnown: number | null;
  remainingDue: number | null;
  completedAt: string;
}
export interface SessionSnapshot {
  id: number; bankId: number; bankTitle: string;
  kind: SessionKind; phase: SessionPhase; status: SessionStatus;
  localDate: string; revision: number; createdAt: string; updatedAt: string;
  screening: { items: ScreeningItem[]; stats: ScreeningStats } | null;
  words: SessionWord[];
  groups: Array<{ groupNo: number; wordIds: number[] }>;
  stats: { total: number; answered: number; known: number; forgotten: number } | null;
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
export interface ScreenResponse { step: ScreeningStep; stats: ScreeningStats; }
export interface UndoResponse { undoneStep: ScreeningStep; stats: ScreeningStats; }
export interface HeardResponse { wordId: number; heard: true; learnedOn: string | null; }
export interface AnswerResponse {
  accepted: boolean; item: { wordId: number; result: 'known' | 'forgot'; answeredAt: string };
  stats: { total: number; answered: number; known: number; forgotten: number };
}
export interface CreateSessionResponse { sessionId: number; created: boolean; }
export interface DailyReportResponse { report: SessionReport; }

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
  status: WordbookCatalogStatus;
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
