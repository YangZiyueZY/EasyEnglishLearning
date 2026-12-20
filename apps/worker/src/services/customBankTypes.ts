import type { BankApi } from '../types.ts';

export type EnrichmentStatus = 'pending' | 'done' | 'failed';

/** Word shape returned by the custom-bank APIs (contract section 5). */
export interface CustomWordApi {
  id: number;
  headword: string;
  normalized: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  meaningZh: string;
  pos: string | null;
  enrichmentStatus: EnrichmentStatus;
  createdAt: string;
}

/** User supplied word payload accepted by add / import. */
export interface CustomWordInput {
  headword: string;
  meaningZh?: string;
  phoneticUs?: string | null;
  phoneticUk?: string | null;
  pos?: string | null;
  definitions?: unknown[];
  examples?: unknown[];
}

export interface InvalidWordEntry {
  value: string;
  reason: string;
}

export interface AddWordsResult {
  added: number;
  skipped: number;
  invalid: InvalidWordEntry[];
  pendingEnrichment: number;
}

export interface ImportWordsResult extends AddWordsResult {
  /** Number of entries parsed from the import payload (added + skipped + invalid). */
  total: number;
}

export interface CustomBankDetailResponse {
  bank: BankApi;
  words: CustomWordApi[];
  total: number;
  filteredTotal: number;
  pendingEnrichment: number;
}

export interface CustomBankDeleteResponse {
  ok: true;
  currentBankId: number | null;
}

export interface CustomBankEnrichResponse {
  queued: number;
}

export type ImportFormat = 'json' | 'csv' | 'text';
export type ExportFormat = 'json' | 'csv';

export interface CustomBankPatch {
  title?: string;
  description?: string;
}

export interface CustomWordPatch {
  headword?: string;
  meaningZh?: string;
  phoneticUs?: string | null;
  phoneticUk?: string | null;
  pos?: string | null;
}

export interface ExportFile {
  filename: string;
  contentType: string;
  body: string;
}
