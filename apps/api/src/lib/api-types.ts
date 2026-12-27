import type { Accent, AudioSourceChoice, SourceChoice } from '../providers/dictionary.ts';
import type { BankApi, SessionKind, SessionPhase, SessionResult, SessionStatus, SessionWordSource, Theme, UserRole, WordApi } from './rows.ts';
export type { Accent, AudioSourceChoice, BankApi, SessionKind, SessionPhase, SessionResult, SessionStatus, SessionWordSource, SourceChoice, Theme, UserRole, WordApi };

export interface UserApi {
  id: number;
  username: string;
  timezone: string;
  role: UserRole;
}

export interface SettingsApi {
  currentBankId: number | null;
  audioSource: AudioSourceChoice;
  explainSource: SourceChoice;
  accent: Accent;
  theme: Theme;
}

export interface BootstrapResponse {
  user: UserApi;
  settings: SettingsApi;
  banks: BankApi[];
}

export interface ScreeningStats {
  known: number;
  unknown: number;
  limit: 45;
  remainingUnseen: number;
  canUndo: boolean;
  lastStepNo: number | null;
}

export interface ScreeningStep {
  stepNo: number;
  wordId: number;
  decision: 'known' | 'unknown';
}

export interface ScreeningItem extends WordApi {
  decision: 'known' | 'unknown' | null;
}

export interface SessionWordApi extends WordApi {
  heard: boolean;
  answer: SessionResult | null;
  answeredAt: string | null;
  source: SessionWordSource;
  groupNo: number | null;
  position: number;
  weight: number | null;
}

export interface SessionReport {
  kind: 'learn_test' | 'review' | 'anti';
  total: number;
  known: number;
  forgotten: number;
  accuracy: number | null;
  forgottenWords: Array<{ id: number; headword: string; meaningZh: string }>;
  sessionTotal: number | null;
  sessionKnown: number | null;
  remainingDue: number | null;
  completedAt: string;
}

export interface SessionWordStats {
  total: number;
  answered: number;
  known: number;
  forgotten: number;
}

export interface SessionSnapshot {
  id: number;
  bankId: number;
  bankTitle: string;
  kind: SessionKind;
  phase: SessionPhase;
  status: SessionStatus;
  localDate: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  screening: { items: ScreeningItem[]; stats: ScreeningStats } | null;
  words: SessionWordApi[];
  groups: Array<{ groupNo: number; wordIds: number[] }>;
  stats: SessionWordStats | null;
  report: SessionReport | null;
}

export interface ActiveSessionRef {
  id: number;
  phase: string;
}

export interface AntiToday {
  localDate: string;
  status: 'none' | 'available' | 'in_progress' | 'done';
  dueCount: number;
  overdueCount: number;
  activeSessionId: number | null;
  todayReport: SessionReport | null;
}

export interface CalendarDay {
  date: string;
  dueCount: number;
  doneCount: number;
  pendingCount: number;
  answeredCount: number;
  lateCount: number;
  state: 'none' | 'planned' | 'done' | 'today' | 'overdue' | 'makeup';
}

export interface CalendarData {
  today: string;
  from: string;
  to: string;
  days: CalendarDay[];
}

export interface HomeStats {
  total: number;
  known: number;
  toLearn: number;
  learning: number;
  learned: number;
  unseen: number;
  inLearning: number;
  learnedTotal: number;
  remaining: number;
  todayLearned: number;
}

export interface HomeData {
  bank: BankApi;
  stats: HomeStats;
  activeSessions: { learn: ActiveSessionRef | null; review: ActiveSessionRef | null; anti: ActiveSessionRef | null };
  reviewPool: { mCount: number; pCount: number; total: number };
  anti: AntiToday;
  today: string;
}

export interface PrintWord {
  id: number;
  headword: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  meaningZh: string;
  pos: string | null;
}

export interface PrintData {
  bank: BankApi;
  date: string;
  count: number;
  words: PrintWord[];
}

export interface AnswerResponse {
  accepted: boolean;
  item: { wordId: number; result: SessionResult; answeredAt: string };
  stats: SessionWordStats;
}

export interface HeardResponse {
  wordId: number;
  heard: true;
  learnedOn: string | null;
}

export interface ScreenResponse {
  step: ScreeningStep;
  stats: ScreeningStats;
}

export interface UndoResponse {
  undoneStep: ScreeningStep;
  stats: ScreeningStats;
}

export interface CreateSessionResponse {
  sessionId: number;
  created: boolean;
}

export interface DailyReportResponse {
  report: SessionReport;
}

export interface ManifestInfo {
  source: 'remote' | 'cache' | 'local' | 'none';
  fetchedAt: string | null;
  stale: boolean;
  error: string | null;
}

export interface CatalogBook {
  slug: string;
  title: string;
  description: string;
  sourceBookId: string | null;
  sortOrder: number;
  version: string;
  zipUrl: string;
  sha256: string;
  fileSize: number;
  wordCount: number;
  status: 'idle' | 'downloading' | 'ready' | 'failed';
  bankId: number | null;
  downloadedAt: string | null;
  lastError: string | null;
  updateAvailable: boolean;
  bankWordCount: number | null;
}

export interface WordbooksResponse {
  manifest: ManifestInfo;
  catalog: CatalogBook[];
  customBanks: BankApi[];
}

export interface SelectWordbookResponse {
  bank: BankApi;
  catalog: CatalogBook;
}
