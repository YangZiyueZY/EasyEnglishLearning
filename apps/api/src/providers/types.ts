export type SourceChoice = 'auto' | 'iciba' | 'baidu' | 'youdao';
export type AudioSourceChoice = 'auto' | 'iciba' | 'baidu' | 'youdao' | 'lxznjy';
export type Accent = 'us' | 'uk';
export type OnlineSource = 'iciba' | 'baidu' | 'youdao';
export type AudioSource = OnlineSource | 'lxznjy';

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

/** Normalised result produced by each online source parser. */
export interface ParsedEntry {
  word: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  definitions: DictionaryDefinition[];
  examples: DictionaryExample[];
}

export interface IcibaEntry extends ParsedEntry {
  /** US (American) pronunciation audio URL. */
  audioUs: string | null;
  /** UK (British) pronunciation audio URL. */
  audioUk: string | null;
  /** Generic TTS fallback audio URL. */
  audioTts: string | null;
}
