import type { Db } from '../db.ts';
import { openPrimaryDb, rowChanges } from '../db.ts';
import type { Env, EnrichmentMessage } from '../env.ts';
import type { Accent, DictionaryDefinition, DictionaryExample, DictionaryResult, SourceChoice } from '../types.ts';
import { lookupWord } from './dictionary.ts';

export type EnrichmentStatus = 'pending' | 'done' | 'failed';

export interface EnrichmentDefinition {
  zh?: string | null;
  pos?: string | null;
  en?: string | null;
}

export interface EnrichmentExample {
  en?: string | null;
  zh?: string | null;
}

/**
 * Minimal shape needed to enrich a custom-bank word. The existing
 * DictionaryResult is structurally compatible, so the default lookup can
 * return it directly and tests can inject a tiny mock.
 */
export interface EnrichmentResult {
  word?: string | null;
  phonetic?: string | null;
  phoneticUs?: string | null;
  phoneticUk?: string | null;
  definitions?: EnrichmentDefinition[] | null;
  examples?: EnrichmentExample[] | null;
  meaningZh?: string | null;
  pos?: string | null;
  source?: string | null;
  requestedSource?: string | null;
  fallback?: boolean;
  fetchedAt?: string | null;
}

export type EnrichmentLookup = (
  db: Db,
  word: string,
  source: SourceChoice,
  accent: Accent,
  nowIso: string,
) => Promise<EnrichmentResult | null | undefined>;

/** Initial concurrency, mirroring the API's in-process queue. */
export const ENRICHMENT_CONCURRENCY = 3;
/** Maximum word ids carried by one queue message. */
export const ENRICHMENT_MESSAGE_WORDS = 100;
/** Delivery attempts before a word is persisted as failed. */
export const MAX_ENRICHMENT_ATTEMPTS = 3;
/** Hard cap for ids accepted from a single (possibly malformed) message. */
export const MAX_ENRICHMENT_MESSAGE_WORDS = 1000;
export const ENRICHMENT_RETRY_DELAY_SECONDS = 30;

const ENRICHMENT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const ONLINE_SOURCES = new Set(['iciba', 'baidu', 'youdao']);

/**
 * Test seam: when set, every enrichment worker resolves words through this
 * function instead of services/dictionary.ts. Pass null to restore the
 * default lookup (which calls lookupWord on a primary Db session).
 */
let lookupOverride: EnrichmentLookup | null = null;

export function setEnrichmentLookup(lookup: EnrichmentLookup | null): void {
  lookupOverride = lookup;
}

export function getEnrichmentLookupOverride(): EnrichmentLookup | null {
  return lookupOverride;
}

export function resolveEnrichmentLookup(): EnrichmentLookup {
  return async (db, word, source, accent, nowIso) => {
    const override = lookupOverride;
    if (override) return await override(db, word, source, accent, nowIso);
    return await lookupWord(db, word, source, accent, nowIso);
  };
}

function nonEmptyText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export interface PreparedEnrichment {
  phoneticUs: string | null;
  phoneticUk: string | null;
  meaningZh: string;
  pos: string | null;
  definitionsJson: string;
  examplesJson: string;
}

/**
 * Convert a lookup result into the columns we persist. Returns null when the
 * result carries no usable definition (the word is marked failed).
 */
export function normalizeEnrichment(result: EnrichmentResult | null | undefined): PreparedEnrichment | null {
  if (!result || typeof result !== 'object') return null;

  const definitions: Array<{ zh: string; pos?: string; en?: string }> = [];
  for (const item of Array.isArray(result.definitions) ? result.definitions : []) {
    if (!item || typeof item !== 'object') continue;
    const zh = nonEmptyText(item.zh);
    if (!zh) continue;
    const def: { zh: string; pos?: string; en?: string } = { zh };
    const pos = nonEmptyText(item.pos);
    if (pos) def.pos = pos;
    const en = nonEmptyText(item.en);
    if (en) def.en = en;
    definitions.push(def);
  }

  const explicitMeaning = nonEmptyText(result.meaningZh);
  const meaningZh = explicitMeaning ?? definitions.map((d) => d.zh).join('；');
  if (!meaningZh) return null;

  const pos = nonEmptyText(result.pos) ?? definitions.find((d) => d.pos)?.pos ?? null;

  const examples: Array<{ en: string; zh?: string }> = [];
  for (const item of Array.isArray(result.examples) ? result.examples : []) {
    if (!item || typeof item !== 'object') continue;
    const en = nonEmptyText(item.en);
    if (!en) continue;
    const example: { en: string; zh?: string } = { en };
    const zh = nonEmptyText(item.zh);
    if (zh) example.zh = zh;
    examples.push(example);
  }

  const finalDefinitions = definitions.length > 0
    ? definitions
    : [{ zh: meaningZh, ...(pos ? { pos } : {}) }];

  return {
    phoneticUs: nonEmptyText(result.phoneticUs) ?? nonEmptyText(result.phonetic),
    phoneticUk: nonEmptyText(result.phoneticUk),
    meaningZh,
    pos,
    definitionsJson: JSON.stringify(finalDefinitions.slice(0, 12)),
    examplesJson: JSON.stringify(examples.slice(0, 8)),
  };
}

export interface EnrichmentMessageInput extends EnrichmentMessage {
  /** 1-based delivery attempt supplied by the queue consumer. */
  attempts?: number;
}

function normalizeWordIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const ids: number[] = [];
  const seen = new Set<number>();
  for (const raw of value) {
    let n: number;
    if (typeof raw === 'number') n = raw;
    else if (typeof raw === 'string' && /^\d+$/.test(raw)) n = Number(raw);
    else continue;
    if (!Number.isSafeInteger(n) || n <= 0 || seen.has(n)) continue;
    seen.add(n);
    ids.push(n);
    if (ids.length >= MAX_ENRICHMENT_MESSAGE_WORDS) break;
  }
  return ids;
}

/** Split word ids into bounded queue messages ({bankId, wordIds}). */
export function buildEnrichmentMessages(
  bankId: number,
  wordIds: Iterable<number>,
  chunkSize = ENRICHMENT_MESSAGE_WORDS,
): EnrichmentMessage[] {
  if (!Number.isSafeInteger(bankId) || bankId <= 0) return [];
  const unique: number[] = [];
  const seen = new Set<number>();
  for (const id of wordIds) {
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const size = Number.isFinite(chunkSize) && chunkSize >= 1 ? Math.floor(chunkSize) : ENRICHMENT_MESSAGE_WORDS;
  const messages: EnrichmentMessage[] = [];
  for (let i = 0; i < unique.length; i += size) {
    messages.push({ bankId, wordIds: unique.slice(i, i + size) });
  }
  return messages;
}

export interface ProcessEnrichmentOptions {
  now?: () => Date;
  maxAttempts?: number;
  lookup?: EnrichmentLookup;
}

export interface EnrichmentMessageOutcome {
  bankId: number;
  /** Word ids that now have a definition (enriched, already done, or user-supplied). */
  completed: number[];
  /** Word ids whose lookup failed on this attempt. */
  failed: number[];
  /** Word ids that no longer exist in the bank. */
  missing: number[];
  /** Word ids edited while the lookup was in flight; nothing was written. */
  stale: number[];
  /** Whether the failed ids remain pending and the message should be retried. */
  retry: boolean;
}

interface WordStateRow {
  id: number;
  bank_id: number;
  headword: string;
  normalized: string;
  meaning_zh: string;
  enrichment_status: EnrichmentStatus;
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

async function writeDictionaryCache(
  db: Db,
  result: EnrichmentResult,
  row: WordStateRow,
  nowIso: string,
): Promise<void> {
  const source = typeof result.source === 'string' ? result.source : '';
  if (!ONLINE_SOURCES.has(source)) return;
  const definitions: DictionaryDefinition[] = [];
  for (const item of Array.isArray(result.definitions) ? result.definitions : []) {
    if (!item || typeof item !== 'object') continue;
    const zh = nonEmptyText(item.zh);
    if (!zh) continue;
    const definition: DictionaryDefinition = { zh };
    const pos = nonEmptyText(item.pos);
    if (pos) definition.pos = pos;
    const en = nonEmptyText(item.en);
    if (en) definition.en = en;
    definitions.push(definition);
  }
  if (definitions.length === 0) return;
  const examples: DictionaryExample[] = [];
  for (const item of Array.isArray(result.examples) ? result.examples : []) {
    if (!item || typeof item !== 'object') continue;
    const en = nonEmptyText(item.en);
    if (!en) continue;
    const example: DictionaryExample = { en };
    const zh = nonEmptyText(item.zh);
    if (zh) example.zh = zh;
    examples.push(example);
  }
  const fetchedAt = typeof result.fetchedAt === 'string' && Number.isFinite(Date.parse(result.fetchedAt))
    ? result.fetchedAt
    : nowIso;
  const expiresAt = new Date(Date.parse(fetchedAt) + ENRICHMENT_CACHE_TTL_MS).toISOString();
  const payload: DictionaryResult = {
    word: row.headword,
    phonetic: nonEmptyText(result.phonetic) ?? nonEmptyText(result.phoneticUs) ?? nonEmptyText(result.phoneticUk),
    phoneticUs: nonEmptyText(result.phoneticUs),
    phoneticUk: nonEmptyText(result.phoneticUk),
    definitions,
    examples,
    source: source as DictionaryResult['source'],
    requestedSource: 'auto',
    fallback: false,
    fetchedAt,
  };
  const normalized = row.normalized;
  const keys = [`v1:lookup:${source}:us:${normalized}`, `v1:req:auto:us:${normalized}`];
  try {
    // Best effort: lookupWord may already have cached the canonical entry; never
    // overwrite a fresh provider cache row, only warm a missing one.
    await db.batch(keys.map((key) => ({
      sql: `INSERT INTO dictionary_cache (cache_key, word, source, accent, payload_json, fetched_at, expires_at)
            VALUES (?, ?, ?, 'us', ?, ?, ?)
            ON CONFLICT(cache_key) DO NOTHING`,
      params: [key, normalized, source, JSON.stringify(payload), fetchedAt, expiresAt],
    })));
  } catch {
    /* dictionary_cache is disposable; the word definition is already saved */
  }
}

async function processOneMessage(
  db: Db,
  message: EnrichmentMessageInput,
  lookup: EnrichmentLookup,
  now: () => Date,
  maxAttempts: number,
): Promise<EnrichmentMessageOutcome> {
  const bankId = typeof message.bankId === 'number' ? message.bankId : Number(message.bankId);
  const ids = normalizeWordIds(message.wordIds);
  const attempts = typeof message.attempts === 'number' && Number.isFinite(message.attempts) && message.attempts >= 1
    ? Math.floor(message.attempts)
    : 1;
  const outcome: EnrichmentMessageOutcome = {
    bankId: Number.isSafeInteger(bankId) ? bankId : 0,
    completed: [],
    failed: [],
    missing: [],
    stale: [],
    retry: false,
  };
  if (!Number.isSafeInteger(bankId) || bankId <= 0 || ids.length === 0) return outcome;

  // Re-read current state: messages may be duplicated, retried, or stale.
  const rows = await db.all<WordStateRow>(
    `SELECT id, bank_id, headword, normalized, meaning_zh, enrichment_status
     FROM words
     WHERE bank_id = ? AND id IN (SELECT value FROM json_each(?))
     ORDER BY id ASC`,
    [bankId, JSON.stringify(ids)],
  );
  const found = new Set(rows.map((row) => Number(row.id)));
  for (const id of ids) {
    if (!found.has(id)) outcome.missing.push(id);
  }

  const toProcess: WordStateRow[] = [];
  for (const row of rows) {
    const id = Number(row.id);
    if (row.enrichment_status === 'done' || row.meaning_zh.trim().length > 0) {
      outcome.completed.push(id);
      if (row.enrichment_status !== 'done' && row.meaning_zh.trim().length > 0) {
        // The user supplied a meaning while the word was queued: never overwrite it.
        try {
          await db.run(
            "UPDATE words SET enrichment_status = 'done' WHERE id = ? AND bank_id = ? AND enrichment_status <> 'done' AND TRIM(meaning_zh) <> ''",
            [id, bankId],
          );
        } catch {
          /* row deleted concurrently */
        }
      }
      continue;
    }
    toProcess.push(row);
  }

  const nowIso = now().toISOString();
  type WorkResult = { row: WordStateRow; status: 'done' | 'failed' | 'missing' | 'stale' };
  const results = await mapWithConcurrency(toProcess, ENRICHMENT_CONCURRENCY, async (row): Promise<WorkResult> => {
    let raw: EnrichmentResult | null | undefined = null;
    try {
      raw = await lookup(db, row.headword, 'auto', 'us', nowIso);
    } catch {
      raw = null;
    }
    if (!raw) return { row, status: 'failed' };
    const prepared = normalizeEnrichment(raw);
    if (!prepared) return { row, status: 'failed' };

    // Re-read before writing: the word may have been edited or deleted while
    // the (potentially slow) lookup was running.
    const current = await db.first<WordStateRow>(
      'SELECT id, bank_id, headword, normalized, meaning_zh, enrichment_status FROM words WHERE id = ? AND bank_id = ?',
      [row.id, bankId],
    );
    if (!current) return { row, status: 'missing' };
    if (current.enrichment_status === 'done' || current.meaning_zh.trim().length > 0) return { row, status: 'done' };
    if (current.headword !== row.headword || current.normalized !== row.normalized) return { row, status: 'stale' };

    const updated = await db.run(
      `UPDATE words SET
         phonetic_us = COALESCE(?, phonetic_us),
         phonetic_uk = COALESCE(?, phonetic_uk),
         meaning_zh = ?,
         pos = COALESCE(?, pos),
         definitions_json = ?,
         examples_json = ?,
         enrichment_status = 'done',
         enriched_at = ?
       WHERE id = ? AND bank_id = ? AND headword = ? AND normalized = ?
         AND enrichment_status <> 'done' AND TRIM(meaning_zh) = ''`,
      [
        prepared.phoneticUs, prepared.phoneticUk, prepared.meaningZh, prepared.pos,
        prepared.definitionsJson, prepared.examplesJson, nowIso,
        row.id, bankId, row.headword, row.normalized,
      ],
    );
    if (rowChanges(updated) === 0) {
      const after = await db.first<WordStateRow>(
        'SELECT id, bank_id, headword, normalized, meaning_zh, enrichment_status FROM words WHERE id = ? AND bank_id = ?',
        [row.id, bankId],
      );
      if (!after) return { row, status: 'missing' };
      if (after.headword !== row.headword || after.normalized !== row.normalized) return { row, status: 'stale' };
      // A user meaning or another worker won the race; keep it.
      return { row, status: 'done' };
    }
    await writeDictionaryCache(db, raw, row, nowIso);
    return { row, status: 'done' };
  });

  const failedRows: WordStateRow[] = [];
  for (const result of results) {
    const id = Number(result.row.id);
    if (result.status === 'done') outcome.completed.push(id);
    else if (result.status === 'missing') outcome.missing.push(id);
    else if (result.status === 'stale') outcome.stale.push(id);
    else failedRows.push(result.row);
  }

  if (failedRows.length > 0) {
    outcome.failed = failedRows.map((row) => Number(row.id));
    if (attempts >= maxAttempts) {
      await db.batch(failedRows.map((row) => ({
        sql: `UPDATE words SET enrichment_status = 'failed'
              WHERE id = ? AND bank_id = ? AND headword = ? AND normalized = ?
                AND enrichment_status <> 'done' AND TRIM(meaning_zh) = ''`,
        params: [row.id, bankId, row.headword, row.normalized],
      })));
      outcome.retry = false;
    } else {
      // Keep the words pending while the message is retried by the queue.
      await db.batch(failedRows.map((row) => ({
        sql: `UPDATE words SET enrichment_status = 'pending'
              WHERE id = ? AND bank_id = ? AND headword = ? AND normalized = ?
                AND enrichment_status = 'failed'`,
        params: [row.id, bankId, row.headword, row.normalized],
      })));
      outcome.retry = true;
    }
  }
  return outcome;
}

/**
 * Process a list of enrichment messages. Each message re-reads the current
 * word rows, resolves definitions through lookupWord (or an injected test
 * lookup), and conditionally writes words + dictionary_cache. Idempotent and
 * safe to retry; user supplied meanings are never overwritten.
 */
export async function processEnrichmentMessages(
  env: Env,
  messages: EnrichmentMessageInput[],
  options: ProcessEnrichmentOptions = {},
): Promise<EnrichmentMessageOutcome[]> {
  const db = openPrimaryDb(env.DB);
  const now = options.now ?? (() => new Date());
  const lookup = options.lookup ?? resolveEnrichmentLookup();
  const maxAttempts = options.maxAttempts && options.maxAttempts >= 1 ? Math.floor(options.maxAttempts) : MAX_ENRICHMENT_ATTEMPTS;
  const outcomes: EnrichmentMessageOutcome[] = [];
  for (const message of messages) {
    outcomes.push(await processOneMessage(db, message, lookup, now, maxAttempts));
  }
  return outcomes;
}

export interface DispatchEnrichmentOptions {
  now?: () => Date;
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Attempts used by the inline fallback (final-attempt semantics by default). */
  fallbackAttempts?: number;
}

export interface DispatchEnrichmentResult {
  messages: number;
  queued: boolean;
  inline: boolean;
}

/**
 * Hand word ids to the ENRICHMENT_QUEUE producer, chunked into bounded
 * {bankId, wordIds} messages. When the binding is missing (tests / local dev)
 * the same work runs in the background through the exported processor, via
 * waitUntil when available, so the request never waits on dictionary lookups.
 * Enqueue failures are logged and swallowed: enrichment is best effort and
 * must never fail the user's write request.
 */
export async function dispatchEnrichment(
  env: Env,
  bankId: number,
  wordIds: Iterable<number>,
  options: DispatchEnrichmentOptions = {},
): Promise<DispatchEnrichmentResult> {
  const messages = buildEnrichmentMessages(bankId, wordIds);
  if (messages.length === 0) return { messages: 0, queued: false, inline: false };
  const queue = env.ENRICHMENT_QUEUE;
  if (queue) {
    let sent = 0;
    for (const message of messages) {
      try {
        await queue.send(message);
        sent += 1;
      } catch (error) {
        console.error('[enrichment] failed to enqueue message', error);
      }
    }
    return { messages: messages.length, queued: sent > 0, inline: false };
  }

  const fallbackAttempts = options.fallbackAttempts && options.fallbackAttempts >= 1
    ? Math.floor(options.fallbackAttempts)
    : MAX_ENRICHMENT_ATTEMPTS;
  const run = processEnrichmentMessages(
    env,
    messages.map((message) => ({ ...message, attempts: fallbackAttempts })),
    { now: options.now },
  ).catch((error) => {
    console.error('[enrichment] inline fallback failed', error);
    return [];
  });
  if (options.waitUntil) {
    try {
      options.waitUntil(run);
    } catch {
      void run;
    }
  } else {
    void run;
  }
  return { messages: messages.length, queued: true, inline: true };
}
