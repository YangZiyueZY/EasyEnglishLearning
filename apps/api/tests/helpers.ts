import type { FastifyInstance } from 'fastify';
import { antiOccurrencePlan } from '@easily/shared';
import { applySchema, openDb, type DB } from '../src/db/client.ts';
import { buildApp } from '../src/app.ts';

export type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

export interface Harness {
  db: DB;
  app: FastifyInstance;
  now: Date;
  setNow(iso: string): void;
  advanceDays(days: number): void;
  advanceHours(hours: number): void;
  close(): Promise<void>;
}

/** 2026-03-01T04:00:00Z is 12:00 on 2026-03-01 in Asia/Shanghai (the default test timezone). */
export const DEFAULT_START = '2026-03-01T04:00:00.000Z';

export async function makeHarness(startIso: string = DEFAULT_START): Promise<Harness> {
  const db = openDb(':memory:');
  applySchema(db);
  const clock = { current: new Date(startIso) };
  const app = await buildApp({ db, now: () => new Date(clock.current.getTime()) });
  const h: Harness = {
    db,
    app,
    get now() {
      return clock.current;
    },
    setNow(iso: string) {
      clock.current = new Date(iso);
    },
    advanceDays(days: number) {
      clock.current = new Date(clock.current.getTime() + days * 86_400_000);
    },
    advanceHours(hours: number) {
      clock.current = new Date(clock.current.getTime() + hours * 3_600_000);
    },
    async close() {
      await app.close();
      db.close();
    },
  };
  return h;
}

function cookieFrom(res: unknown): string {
  const r = res as { cookies?: Array<{ name: string; value: string }>; headers?: Record<string, unknown> };
  if (Array.isArray(r.cookies)) {
    const found = r.cookies.find((c) => c.name === 'ee_session');
    if (found) return String(found.value);
  }
  const raw = r.headers?.['set-cookie'];
  const text = Array.isArray(raw) ? raw.join('\n') : String(raw ?? '');
  const match = /ee_session=([^;\n]+)/.exec(text);
  return match ? match[1]! : '';
}

export interface CallOptions {
  cookie?: string;
  body?: unknown;
  csrf?: boolean;
  headers?: Record<string, string>;
}

export interface CallResult {
  res: Awaited<ReturnType<FastifyInstance['inject']>>;
  status: number;
  body: any;
  cookie: string;
}

export async function call(h: Harness, method: Method, url: string, opts: CallOptions = {}): Promise<CallResult> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.cookie) headers.cookie = `ee_session=${opts.cookie}`;
  if (method !== 'GET' && opts.csrf !== false) headers['x-requested-with'] = 'easily-english';
  const res = await h.app.inject({
    method,
    url,
    headers,
    ...(opts.body !== undefined ? { payload: opts.body as object } : {}),
  });
  let body: any = null;
  if (res.body) {
    try {
      body = JSON.parse(res.body);
    } catch {
      body = res.body;
    }
  }
  return { res, status: res.statusCode, body, cookie: cookieFrom(res) };
}

/** Shorthand for authenticated JSON calls. */
export function authed(h: Harness, cookie: string) {
  return {
    get: (url: string, opts: Omit<CallOptions, 'cookie'> = {}) => call(h, 'GET', url, { ...opts, cookie }),
    post: (url: string, body?: unknown, opts: Omit<CallOptions, 'cookie' | 'body'> = {}) =>
      call(h, 'POST', url, { ...opts, cookie, body: body ?? {} }),
    patch: (url: string, body?: unknown, opts: Omit<CallOptions, 'cookie' | 'body'> = {}) =>
      call(h, 'PATCH', url, { ...opts, cookie, body: body ?? {} }),
  };
}

export interface RegisterResult extends CallResult {
  userId: number;
}

export async function registerUser(h: Harness, username: string, password = 'secret1234'): Promise<RegisterResult> {
  const result = await call(h, 'POST', '/api/auth/register', { body: { username, password } });
  return { ...result, userId: result.body?.user?.id ?? 0 };
}

export interface SeedWord {
  headword: string;
  phoneticUs?: string | null;
  phoneticUk?: string | null;
  meaningZh?: string;
  pos?: string | null;
  rank?: number;
}

export interface SeedBankSpec {
  slug: string;
  title?: string;
  description?: string;
  sortOrder?: number;
  kind?: 'official' | 'custom';
  ownerUserId?: number | null;
  version?: string | null;
  words: SeedWord[];
}

export function seedBank(h: Harness, spec: SeedBankSpec): { bankId: number; wordIds: number[] } {
  const createdAt = '2026-01-01T00:00:00.000Z';
  const info = h.db.prepare(
    'INSERT INTO banks (slug, title, description, sort_order, kind, owner_user_id, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(spec.slug, spec.title ?? spec.slug, spec.description ?? '', spec.sortOrder ?? 0, spec.kind ?? 'official', spec.ownerUserId ?? null, spec.version ?? null, createdAt);
  const bankId = Number(info.lastInsertRowid);
  const insert = h.db.prepare(
    `INSERT INTO words (bank_id, rank, headword, normalized, phonetic_us, phonetic_uk, meaning_zh, pos, definitions_json, examples_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const wordIds: number[] = [];
  spec.words.forEach((word, index) => {
    const w = insert.run(
      bankId, word.rank ?? index + 1, word.headword, word.headword.trim().toLowerCase(),
      word.phoneticUs ?? null, word.phoneticUk ?? null, word.meaningZh ?? `${word.headword} 的中文释义`, word.pos ?? 'n.',
      JSON.stringify([{ pos: word.pos ?? 'n.', zh: word.meaningZh ?? `${word.headword} 的中文释义` }]), '[]', createdAt,
    );
    wordIds.push(Number(w.lastInsertRowid));
  });
  return { bankId, wordIds };
}

export function makeWords(count: number, prefix = 'w'): SeedWord[] {
  return Array.from({ length: count }, (_, index) => ({
    headword: `${prefix}${String(index + 1).padStart(3, '0')}`,
    meaningZh: `${prefix}${index + 1} 的释义`,
  }));
}

export interface SeedUserWord {
  userId: number;
  bankId: number;
  wordId: number;
  status: 'known' | 'to_learn' | 'learning' | 'learned';
  learnedOn?: string | null;
  firstHeardAt?: string | null;
  learnedAt?: string | null;
  firstQueuedAt?: string | null;
}

export function seedUserWord(h: Harness, args: SeedUserWord): void {
  const nowIso = h.now.toISOString();
  const firstHeardAt = args.firstHeardAt !== undefined ? args.firstHeardAt : (args.status === 'learning' || args.status === 'learned' ? nowIso : null);
  const learnedAt = args.learnedAt !== undefined ? args.learnedAt : (args.status === 'learned' ? nowIso : null);
  h.db.prepare(
    `INSERT INTO user_words (user_id, word_id, bank_id, status, first_queued_at, first_heard_at, learned_on, learned_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    args.userId, args.wordId, args.bankId, args.status, args.firstQueuedAt ?? null, firstHeardAt,
    args.learnedOn ?? null, learnedAt, nowIso, nowIso,
  );
}

export interface SeedCycle {
  userId: number;
  bankId: number;
  wordId: number;
  learnedOn: string;
}

/** Inserts an anti cycle and its six pending occurrences for an existing learned user_word. */
export function seedAntiCycle(h: Harness, cycle: SeedCycle): number {
  const nowIso = h.now.toISOString();
  const info = h.db.prepare(
    'INSERT INTO anti_cycles (user_id, bank_id, word_id, base_on, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(cycle.userId, cycle.bankId, cycle.wordId, cycle.learnedOn, nowIso);
  const cycleId = Number(info.lastInsertRowid);
  const insert = h.db.prepare(
    `INSERT INTO anti_occurrences (cycle_id, user_id, bank_id, word_id, day_index, due_on, status)
     VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
  );
  for (const plan of antiOccurrencePlan(cycle.learnedOn)) {
    insert.run(cycleId, cycle.userId, cycle.bankId, cycle.wordId, plan.dayIndex, plan.dueOn);
  }
  return cycleId;
}

/** Learned user_word + cycle + 6 pending occurrences in one call. */
export function seedLearnedWord(h: Harness, args: SeedCycle & { firstHeardAt?: string }): number {
  seedUserWord(h, {
    userId: args.userId, bankId: args.bankId, wordId: args.wordId, status: 'learned',
    learnedOn: args.learnedOn, firstHeardAt: args.firstHeardAt, learnedAt: h.now.toISOString(),
  });
  return seedAntiCycle(h, args);
}

export function newLearnedOn(today: string, daysAgo: number): string {
  // Kept local to tests to avoid coupling assertions to implementation details.
  const parts = today.split('-').map(Number);
  const d = new Date(Date.UTC(parts[0]!, parts[1]! - 1, parts[2]!));
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString().slice(0, 10);
}
