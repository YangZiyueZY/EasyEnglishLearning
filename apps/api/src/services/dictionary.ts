import {
  lookupDictionary, type Accent, type DictionaryDefinition, type DictionaryExample, type DictionaryResult, type SourceChoice,
} from '../providers/dictionary.ts';
import type { DB } from '../db/client.ts';
import { AppError, appError } from '../lib/errors.ts';
import type { WordRow } from '../lib/rows.ts';
import type { QuickLookupMark, QuickLookupResult } from '../lib/api-types.ts';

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

/** Function used to resolve one spelling to a dictionary result; injectable for tests. */
export type DictionaryLookupFn = (word: string) => Promise<DictionaryResult>;

function hasDefinitions(result: DictionaryResult | null | undefined): result is DictionaryResult {
  return !!result && Array.isArray(result.definitions) && result.definitions.length > 0;
}

function isWordNotFound(error: unknown): boolean {
  return error instanceof AppError && error.code === 'WORD_NOT_FOUND';
}

/**
 * Conservative English lemma candidates for quick lookup fallback. Only common
 * inflection patterns are derived (plurals / third-person -s, -es, -ies; past
 * -ed / -ied and doubled consonants; -ing with e-drop or doubled consonants).
 * No external dictionary or stemmer is used; anything else returns [].
 */
export function lemmaCandidates(raw: string): string[] {
  const word = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const out: string[] = [];
  const add = (candidate: string, minLength = 2): void => {
    if (candidate.length < minLength || candidate === word) return;
    if (!/^[a-z]+$/.test(candidate)) return;
    if (!out.includes(candidate)) out.push(candidate);
  };
  if (!/^[a-z]+$/.test(word) || word.length < 3) return out;

  // Plurals / third-person singular.
  if (word.endsWith('ies') && word.length > 4) add(word.slice(0, -3) + 'y');
  if (word.endsWith('ves') && word.length > 4) {
    add(word.slice(0, -3) + 'f');
    add(word.slice(0, -3) + 'fe');
  }
  if (word.endsWith('es') && word.length > 3) {
    const stem = word.slice(0, -2);
    // -es is the suffix after x/z/ch/sh/o or a doubled s (boxes, watches, goes, kisses);
    // otherwise prefer dropping only -s first (cakes, movies, uses).
    if (/(?:xes|zes|ches|shes|oes|sses)$/.test(word)) {
      add(stem);
      add(word.slice(0, -1));
    } else {
      add(word.slice(0, -1));
      add(stem);
    }
  } else if (word.endsWith('s') && !word.endsWith('ss') && word.length > 2) {
    add(word.slice(0, -1));
  }

  // Past tense / past participle.
  if (word.endsWith('ied') && word.length > 4) add(word.slice(0, -3) + 'y');
  if (word.endsWith('ed') && word.length > 3) {
    const doubled = word.length > 4 && word[word.length - 3] === word[word.length - 4];
    if (doubled) add(word.slice(0, -3), 3);
    add(word.slice(0, -2), 3);
    add(word.slice(0, -1), 3);
  }

  // Present participle.
  if (word.endsWith('ing') && word.length > 4) {
    const doubled = word.length > 5 && word[word.length - 4] === word[word.length - 5];
    if (doubled) add(word.slice(0, -4), 3);
    add(word.slice(0, -3), 3);
    add(word.slice(0, -3) + 'e', 3);
  }
  return out;
}

/**
 * Mark metadata for quick lookup: only words in the user's current bank that
 * are already being learned (learning/learned) expose a mark; otherwise null.
 */
export function findQuickLookupMark(
  db: DB,
  userId: number,
  bankId: number | null,
  matchedWord: string,
): QuickLookupMark | null {
  if (bankId === null || bankId === undefined) return null;
  const normalized = matchedWord.trim().toLowerCase();
  if (!normalized) return null;
  const row = db.prepare(
    `SELECT w.id AS word_id,
            uw.bank_id AS bank_id,
            EXISTS(
              SELECT 1 FROM user_word_marks m WHERE m.user_id = ? AND m.word_id = w.id
            ) AS marked
       FROM words w
       JOIN user_words uw
         ON uw.word_id = w.id AND uw.user_id = ? AND uw.bank_id = w.bank_id
      WHERE w.bank_id = ? AND w.normalized = ?
        AND uw.status IN ('learning', 'learned')
      ORDER BY w.id ASC
      LIMIT 1`,
  ).get(userId, userId, bankId, normalized) as
    | { word_id: number; bank_id: number; marked: number }
    | undefined;
  if (!row) return null;
  return { wordId: Number(row.word_id), bankId: Number(row.bank_id), marked: Boolean(row.marked) };
}

/**
 * Quick lookup for example-sentence word clicks: exact dictionary lookup first,
 * then conservative lemma candidates, then mark metadata for the matched word.
 * Preserves the existing lookupWord result/caching/fallback behaviour for each
 * lookup attempt; throws 404 WORD_NOT_FOUND when nothing matches anywhere.
 */
export async function quickLookup(
  db: DB,
  userId: number,
  rawWord: string,
  source: SourceChoice,
  accent: Accent,
  bankId: number | null,
  nowIso: string,
  lookup: DictionaryLookupFn = (word) => lookupWord(db, word, source, accent, nowIso),
): Promise<QuickLookupResult> {
  const queriedWord = rawWord.trim();
  if (!queriedWord) throw appError(400, 'VALIDATION_ERROR', '缺少 word 参数', { field: 'word' });

  const tryLookup = async (word: string): Promise<DictionaryResult | null> => {
    try {
      const found = await lookup(word);
      return hasDefinitions(found) ? found : null;
    } catch (error) {
      if (isWordNotFound(error)) return null;
      throw error;
    }
  };

  let result: DictionaryResult | null = null;
  let matchedWord = queriedWord;
  let lemmaFallback = false;

  const exact = await tryLookup(queriedWord);
  if (exact) {
    result = exact;
    matchedWord = exact.word?.trim() || queriedWord;
  } else {
    for (const candidate of lemmaCandidates(queriedWord)) {
      const found = await tryLookup(candidate);
      if (found) {
        result = found;
        matchedWord = found.word?.trim() || candidate;
        lemmaFallback = true;
        break;
      }
    }
  }

  if (!result) throw appError(404, 'WORD_NOT_FOUND');
  const mark = findQuickLookupMark(db, userId, bankId, matchedWord);
  return { ...result, queriedWord, matchedWord, lemmaFallback, mark };
}
