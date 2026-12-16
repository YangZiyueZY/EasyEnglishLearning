import {
  lookupDictionary, type Accent, type DictionaryDefinition, type DictionaryExample, type DictionaryResult, type SourceChoice,
} from '../providers/dictionary.ts';
import type { DB } from '../db/client.ts';
import { appError } from '../lib/errors.ts';
import type { WordRow } from '../lib/rows.ts';

export function findLocalWord(db: DB, word: string): WordRow | undefined {
  const normalized = word.trim().toLowerCase();
  if (!normalized) return undefined;
  return db.prepare(
    'SELECT * FROM words WHERE normalized = ? OR lower(headword) = ? ORDER BY id ASC LIMIT 1',
  ).get(normalized, normalized) as WordRow | undefined;
}

function parseJsonArray(text: string | null | undefined): unknown[] {
  if (!text) return [];
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function localDefinitions(row: WordRow): DictionaryDefinition[] {
  const definitions: DictionaryDefinition[] = [];
  for (const item of parseJsonArray(row.definitions_json)) {
    if (typeof item === 'string' && item.trim()) {
      definitions.push({ zh: item.trim() });
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const zh = typeof obj.zh === 'string' ? obj.zh
        : typeof obj.meaningZh === 'string' ? obj.meaningZh
        : typeof obj.meaning === 'string' ? obj.meaning
        : typeof obj.translation === 'string' ? obj.translation
        : null;
      if (zh && zh.trim()) {
        const def: DictionaryDefinition = { zh: zh.trim() };
        if (typeof obj.pos === 'string' && obj.pos.trim()) def.pos = obj.pos.trim();
        if (typeof obj.en === 'string' && obj.en.trim()) def.en = obj.en.trim();
        definitions.push(def);
      }
    }
  }
  if (definitions.length === 0 && row.meaning_zh.trim()) {
    const parts = row.meaning_zh.split(/\n+|；|;/).map((part) => part.trim()).filter(Boolean);
    for (const part of parts) {
      const def: DictionaryDefinition = { zh: part };
      if (row.pos) def.pos = row.pos;
      definitions.push(def);
    }
  }
  return definitions;
}

function localExamples(row: WordRow): DictionaryExample[] {
  const examples: DictionaryExample[] = [];
  for (const item of parseJsonArray(row.examples_json)) {
    if (typeof item === 'string' && item.trim()) {
      examples.push({ en: item.trim() });
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const en = typeof obj.en === 'string' ? obj.en : typeof obj.sentence === 'string' ? obj.sentence : null;
      if (en && en.trim()) {
        const example: DictionaryExample = { en: en.trim() };
        if (typeof obj.zh === 'string' && obj.zh.trim()) example.zh = obj.zh.trim();
        else if (typeof obj.translation === 'string' && obj.translation.trim()) example.zh = obj.translation.trim();
        examples.push(example);
      }
    }
  }
  return examples;
}

export function buildLocalDictionaryResult(row: WordRow, requestedSource: SourceChoice, accent: Accent, nowIso: string): DictionaryResult {
  const phoneticUs = row.phonetic_us ?? null;
  const phoneticUk = row.phonetic_uk ?? null;
  return {
    word: row.headword,
    phonetic: accent === 'uk' ? (phoneticUk ?? phoneticUs) : (phoneticUs ?? phoneticUk),
    phoneticUs,
    phoneticUk,
    definitions: localDefinitions(row),
    examples: localExamples(row),
    source: 'local',
    requestedSource,
    fallback: true,
    fetchedAt: nowIso,
  };
}

/**
 * Dictionary lookup wrapper. The data module owns source fallback, caching and timeout handling;
 * this wrapper only guarantees the route never turns a lookup failure into a 5xx:
 * (a) provider throws code='WORD_NOT_FOUND' -> 404 WORD_NOT_FOUND (unless local words table has the word);
 * (b) any other failure -> fall back to local words table, else 404 WORD_NOT_FOUND.
 */
export async function lookupWord(db: DB, rawWord: string, source: SourceChoice, accent: Accent, nowIso: string): Promise<DictionaryResult> {
  const word = rawWord.trim();
  let result: DictionaryResult | null = null;
  let providerError: unknown = null;
  try {
    result = await lookupDictionary(db, word, source, accent);
  } catch (error) {
    providerError = error;
  }
  if (result) {
    const isEmptyLocal = result.source === 'local' && (!result.definitions || result.definitions.length === 0);
    if (!isEmptyLocal) {
      const local = findLocalWord(db, word);
      if (local) {
        if (!result.phoneticUs && local.phonetic_us) result.phoneticUs = local.phonetic_us;
        if (!result.phoneticUk && local.phonetic_uk) result.phoneticUk = local.phonetic_uk;
        if (!result.phonetic) result.phonetic = result.phoneticUs ?? result.phoneticUk ?? null;
      }
      return result;
    }
  }
  const local = findLocalWord(db, word);
  if (local) return buildLocalDictionaryResult(local, source, accent, nowIso);
  const code = providerError && typeof providerError === 'object' ? (providerError as { code?: unknown }).code : undefined;
  // Whether the provider signalled WORD_NOT_FOUND or failed unexpectedly, there is no local data either.
  void code;
  throw appError(404, 'WORD_NOT_FOUND');
}
