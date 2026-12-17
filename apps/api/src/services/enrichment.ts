import { config } from '../config.ts';
import type { DB } from '../db/client.ts';
import type { WordRow } from '../lib/rows.ts';
import { buildLocalDictionaryResult, lookupWord } from './dictionary.ts';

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
  phonetic?: string | null;
  phoneticUs?: string | null;
  phoneticUk?: string | null;
  definitions?: EnrichmentDefinition[] | null;
  examples?: EnrichmentExample[] | null;
  meaningZh?: string | null;
  pos?: string | null;
}

export type EnrichmentLookup = (word: string) => Promise<EnrichmentResult | null | undefined>;

export const ENRICHMENT_CONCURRENCY = 3;

/**
 * Test seam: when set, every enrichment worker (including ones created
 * later) resolves words through this function instead of the dictionary
 * service. Pass null to restore the default lookup.
 */
let lookupOverride: EnrichmentLookup | null = null;

export function setEnrichmentLookup(lookup: EnrichmentLookup | null): void {
  lookupOverride = lookup;
}

export function getEnrichmentLookupOverride(): EnrichmentLookup | null {
  return lookupOverride;
}

/**
 * Local-only lookup used while running unit tests: it reuses definitions that
 * already exist in the words table and never touches the network, so a test
 * that forgets to inject a mock lookup still cannot reach the internet.
 */
function createLocalOnlyLookup(db: DB, now: () => Date): EnrichmentLookup {
  return async (word: string): Promise<EnrichmentResult | null> => {
    const normalized = word.trim().toLowerCase();
    if (!normalized) return null;
    let row: WordRow | undefined;
    try {
      row = db
        .prepare("SELECT * FROM words WHERE normalized = ? AND TRIM(meaning_zh) <> '' ORDER BY id ASC LIMIT 1")
        .get(normalized) as WordRow | undefined;
    } catch {
      return null;
    }
    if (!row) return null;
    return buildLocalDictionaryResult(row, 'auto', 'us', now().toISOString());
  };
}

/** Default lookup backed by the existing dictionary service (auto / us). */
export function createDictionaryLookup(db: DB, now: () => Date): EnrichmentLookup {
  if (config.isTest) return createLocalOnlyLookup(db, now);
  return async (word: string): Promise<EnrichmentResult> => {
    const result = await lookupWord(db, word, 'auto', 'us', now().toISOString());
    return result;
  };
}

/** Resolve the lookup lazily so tests can install an override at any time. */
export function resolveEnrichmentLookup(db: DB, now: () => Date): EnrichmentLookup {
  let fallback: EnrichmentLookup | null = null;
  return async (word: string): Promise<EnrichmentResult | null | undefined> => {
    const override = lookupOverride;
    if (override) return override(word);
    fallback ??= createDictionaryLookup(db, now);
    return fallback(word);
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
 * result carries no usable definition (word marked as failed).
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

export interface EnrichmentQueueOptions {
  db: DB;
  now: () => Date;
  lookup: EnrichmentLookup;
  concurrency?: number;
}

interface WordStateRow {
  enrichment_status: EnrichmentStatus;
  meaning_zh: string;
}

/**
 * In-memory enrichment queue. At most `concurrency` lookups run at once; a
 * failing lookup only marks its word as failed and never rejects upward.
 * No timers are scheduled, so close/stop leaves nothing behind.
 */
export class EnrichmentQueue {
  private readonly db: DB;
  private readonly now: () => Date;
  private readonly lookup: EnrichmentLookup;
  private readonly concurrency: number;
  private readonly pending: number[] = [];
  private readonly queued = new Set<number>();
  private readonly running = new Set<number>();
  private active = 0;
  private stopped = false;
  private scheduled = false;
  private idleWaiters: Array<() => void> = [];

  constructor(options: EnrichmentQueueOptions) {
    this.db = options.db;
    this.now = options.now;
    this.lookup = options.lookup;
    const raw = options.concurrency ?? ENRICHMENT_CONCURRENCY;
    this.concurrency = Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : ENRICHMENT_CONCURRENCY;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  /** Add word ids to the queue (deduplicated; ids already queued are ignored). */
  enqueue(wordIds: Iterable<number>): number {
    if (this.stopped) return 0;
    let added = 0;
    for (const id of wordIds) {
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      if (this.queued.has(id) || this.running.has(id)) continue;
      this.queued.add(id);
      this.pending.push(id);
      added += 1;
    }
    if (added > 0) this.schedule();
    return added;
  }

  /** Re-enqueue every word that is still pending (used at service startup). */
  enqueuePending(): number {
    if (this.stopped) return 0;
    let rows: Array<{ id: number }> = [];
    try {
      rows = this.db
        .prepare("SELECT id FROM words WHERE enrichment_status = 'pending' ORDER BY id ASC")
        .all() as Array<{ id: number }>;
    } catch {
      return 0;
    }
    return this.enqueue(rows.map((row) => row.id));
  }

  /** Resolves once no lookup is running and nothing is waiting. */
  waitForIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /** Stop accepting work and drop queued ids. In-flight lookups finish quietly. */
  stop(): void {
    this.stopped = true;
    this.pending.length = 0;
    this.queued.clear();
    this.running.clear();
    this.resolveIdle();
  }

  private isIdle(): boolean {
    return this.active === 0 && this.pending.length === 0;
  }

  private resolveIdle(): void {
    if (!this.isIdle()) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  private schedule(): void {
    if (this.stopped || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.drain();
    });
  }

  private drain(): void {
    if (this.stopped) {
      this.resolveIdle();
      return;
    }
    while (this.active < this.concurrency && this.pending.length > 0) {
      const wordId = this.pending.shift();
      if (wordId === undefined) break;
      this.queued.delete(wordId);
      this.running.add(wordId);
      this.active += 1;
      void this.runWord(wordId)
        .catch(() => {
          /* lookup/DB failures must never crash the process */
        })
        .finally(() => {
          this.running.delete(wordId);
          this.active -= 1;
          this.drain();
          this.resolveIdle();
        });
    }
    this.resolveIdle();
  }

  private markFailed(wordId: number): void {
    try {
      this.db
        .prepare("UPDATE words SET enrichment_status = 'failed' WHERE id = ? AND enrichment_status <> 'done'")
        .run(wordId);
    } catch {
      /* database closed or row deleted: nothing to do */
    }
  }

  private async runWord(wordId: number): Promise<void> {
    if (this.stopped) return;
    let row: WordRow | undefined;
    try {
      row = this.db.prepare('SELECT * FROM words WHERE id = ?').get(wordId) as WordRow | undefined;
    } catch {
      return;
    }
    if (!row || this.stopped) return;
    if (row.enrichment_status === 'done') return;
    if (row.meaning_zh.trim().length > 0) {
      // Already has a meaning (for example the user supplied one while queued).
      try {
        this.db.prepare("UPDATE words SET enrichment_status = 'done' WHERE id = ? AND enrichment_status <> 'done'").run(wordId);
      } catch {
        /* ignore */
      }
      return;
    }

    let result: EnrichmentResult | null | undefined = null;
    try {
      result = await this.lookup(row.headword);
    } catch {
      result = null;
    }
    if (this.stopped) return;

    let current: WordStateRow | undefined;
    try {
      current = this.db
        .prepare('SELECT enrichment_status, meaning_zh FROM words WHERE id = ?')
        .get(wordId) as WordStateRow | undefined;
    } catch {
      return;
    }
    if (!current || current.enrichment_status === 'done') return;
    if (current.meaning_zh.trim().length > 0) return;

    const prepared = normalizeEnrichment(result);
    if (!prepared) {
      this.markFailed(wordId);
      return;
    }

    const nowIso = this.now().toISOString();
    try {
      this.db.prepare(
        `UPDATE words SET
           phonetic_us = COALESCE(?, phonetic_us),
           phonetic_uk = COALESCE(?, phonetic_uk),
           meaning_zh = ?,
           pos = COALESCE(?, pos),
           definitions_json = ?,
           examples_json = ?,
           enrichment_status = 'done',
           enriched_at = ?
         WHERE id = ? AND enrichment_status <> 'done' AND TRIM(meaning_zh) = ''`,
      ).run(
        prepared.phoneticUs,
        prepared.phoneticUk,
        prepared.meaningZh,
        prepared.pos,
        prepared.definitionsJson,
        prepared.examplesJson,
        nowIso,
        wordId,
      );
    } catch {
      /* ignore: row may have been deleted */
    }
  }
}
