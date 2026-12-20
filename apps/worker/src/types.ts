export type SourceChoice = 'auto' | 'iciba' | 'baidu' | 'youdao';
export type Accent = 'us' | 'uk';
export type OnlineSource = 'iciba' | 'baidu' | 'youdao';
export type AudioSource = OnlineSource;

export interface DictionaryDefinition {
  pos?: string;
  zh: string;
  en?: string;
}

export interface DictionaryExample {
  en: string;
  zh?: string;
}

export interface DictionaryResult {
  word: string;
  phonetic: string | null;
  phoneticUs: string | null;
  phoneticUk: string | null;
  definitions: DictionaryDefinition[];
  examples: DictionaryExample[];
  source: 'iciba' | 'baidu' | 'youdao' | 'local';
  requestedSource: SourceChoice;
  fallback: boolean;
  fetchedAt: string;
}

export interface ParsedEntry {
  word: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  definitions: DictionaryDefinition[];
  examples: DictionaryExample[];
}

export interface IcibaEntry extends ParsedEntry {
  audioUs: string | null;
  audioUk: string | null;
  audioTts: string | null;
}

export type Theme = 'light' | 'dark';
export type SessionKind = 'learn' | 'review' | 'anti';
export type SessionPhase = 'screening' | 'recognizing' | 'testing' | 'reviewing' | 'anti_answering' | 'completed';
export type SessionStatus = 'active' | 'completed' | 'abandoned';
export type SessionResult = 'known' | 'forgot';
export type WordStatus = 'known' | 'to_learn' | 'learning' | 'learned';
export type SessionWordSource = 'screened_unknown' | 'today' | 'weighted' | 'due';
export type BankKind = 'official' | 'custom';
export type UserRole = 'user' | 'admin';

export interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  timezone: string;
  role: UserRole;
  disabled_at: string | null;
  last_login_at: string | null;
  created_at: string;
}

export interface SettingsRow {
  user_id: number;
  current_bank_id: number | null;
  audio_source: SourceChoice;
  explain_source: SourceChoice;
  accent: Accent;
  theme: Theme;
  updated_at: string;
}

export interface BankRow {
  id: number;
  slug: string;
  title: string;
  description: string;
  source_book_id: string | null;
  sort_order: number;
  kind: BankKind;
  owner_user_id: number | null;
  version: string | null;
  created_at: string;
}

export interface BankApi {
  id: number;
  slug: string;
  title: string;
  description: string;
  wordCount: number;
  kind: BankKind;
  ownerUserId: number | null;
  version: string | null;
}

export interface WordRow {
  id: number;
  bank_id: number;
  rank: number;
  headword: string;
  normalized: string;
  phonetic_us: string | null;
  phonetic_uk: string | null;
  meaning_zh: string;
  pos: string | null;
  definitions_json: string;
  examples_json: string;
  synonyms_json: string;
  phrases_json: string;
  memory_note: string | null;
  audio_us_param: string | null;
  audio_uk_param: string | null;
  enrichment_status: 'pending' | 'done' | 'failed';
  enriched_at: string | null;
  created_at: string;
}

export interface WordApi {
  id: number;
  headword: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  meaningZh: string;
  pos: string | null;
}

export interface StudySessionRow {
  id: number;
  user_id: number;
  bank_id: number;
  kind: SessionKind;
  phase: SessionPhase;
  status: SessionStatus;
  local_date: string;
  timezone: string;
  revision: number;
  summary_json: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface SessionWordRow {
  session_id: number;
  word_id: number;
  source: SessionWordSource;
  group_no: number | null;
  position: number;
  heard_at: string | null;
  result: SessionResult | null;
  answered_at: string | null;
  answered_on: string | null;
  weight: number | null;
}

export function mapWord(row: Pick<WordRow, 'id' | 'headword' | 'phonetic_us' | 'phonetic_uk' | 'meaning_zh' | 'pos'>): WordApi {
  return {
    id: row.id,
    headword: row.headword,
    phoneticUs: row.phonetic_us,
    phoneticUk: row.phonetic_uk,
    meaningZh: row.meaning_zh,
    pos: row.pos,
  };
}
