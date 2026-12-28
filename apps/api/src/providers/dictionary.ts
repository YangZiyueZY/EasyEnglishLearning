import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DB } from '../db/client.ts';
import { config, ensureDir } from '../config.ts';
import {
  fetchWithTimeout,
  readBodyBuffer,
  HttpBodyLimitError,
  MAX_AUDIO_BYTES,
  MAX_HTML_BYTES,
} from './http.ts';
import {
  buildBaiduAudioUrl,
  buildYoudaoAudioUrl,
  fetchBaiduEntry,
  fetchIcibaEntry,
  fetchYoudaoEntry,
  parseIcibaHtml,
  SOURCE_REFERERS,
} from './parsers.ts';
import type {
  Accent,
  AudioSource,
  AudioSourceChoice,
  DictionaryDefinition,
  DictionaryExample,
  DictionaryResult,
  OnlineSource,
  ParsedEntry,
  SourceChoice,
} from './types.ts';

export type {
  Accent,
  AudioSource,
  AudioSourceChoice,
  DictionaryDefinition,
  DictionaryExample,
  DictionaryResult,
  OnlineSource,
  ParsedEntry,
  SourceChoice,
} from './types.ts';

export interface AudioFetchResult {
  data: Buffer;
  contentType: string;
  source: AudioSource;
}

/** Canonical online order for dictionary explanations (auto starts with iciba). */
export const LOOKUP_ONLINE_ORDER: readonly OnlineSource[] = ['iciba', 'baidu', 'youdao'];
/** Canonical online order for pronunciation audio (auto starts with the lxznjy word audio). */
export const AUDIO_ONLINE_ORDER: readonly AudioSource[] = ['lxznjy', 'youdao', 'baidu', 'iciba'];

const LOOKUP_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const AUDIO_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_AUDIO_BYTES = 256;
const CACHE_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const AUDIO_DISK_SCAN_CAP = 500;
let lastCacheCleanupAt = 0;
let cacheCleanupScheduled = false;

/**
 * Opportunistic maintenance piggybacked on lookup calls, throttled to at most
 * once per 6 hours and run asynchronously after the current tick (never blocks
 * a lookup and never creates a standing timer). Best-effort and silent.
 */
function maybeScheduleExpiredCacheCleanup(db: DB): void {
  if (config.isTest || cacheCleanupScheduled) return;
  const now = Date.now();
  if (now - lastCacheCleanupAt < CACHE_CLEANUP_INTERVAL_MS) return;
  lastCacheCleanupAt = now;
  cacheCleanupScheduled = true;
  const run = () => {
    cacheCleanupScheduled = false;
    try {
      db.prepare(
        'DELETE FROM dictionary_cache WHERE rowid IN (SELECT rowid FROM dictionary_cache WHERE expires_at < ? LIMIT 500)',
      ).run(new Date().toISOString());
    } catch {
      /* table may be absent during init or DB closed */
    }
    try {
      const entries = fs.readdirSync(config.audioCacheDir).slice(0, AUDIO_DISK_SCAN_CAP);
      const cutoff = now - AUDIO_CACHE_TTL_MS;
      let removed = 0;
      for (const name of entries) {
        if (removed >= 100) break;
        if (!name.endsWith('.mp3') || name.includes('.tmp-')) continue;
        try {
          const file = path.join(config.audioCacheDir, name);
          const stat = fs.statSync(file);
          if (stat.isFile() && stat.mtimeMs < cutoff) {
            fs.unlinkSync(file);
            removed += 1;
          }
        } catch {
          /* race with another cleanup or read */
        }
      }
    } catch {
      /* cache dir may not exist */
    }
  };
  if (typeof setImmediate === 'function') {
    const handle = setImmediate(run);
    if (typeof handle.unref === 'function') handle.unref();
  } else {
    queueMicrotask(run);
  }
}

/** Thrown when no online source and no local word matched. Route maps code to 404. */
export class DictionaryLookupError extends Error {
  readonly code: 'WORD_NOT_FOUND' = 'WORD_NOT_FOUND';
  constructor(message = 'WORD_NOT_FOUND') {
    super(message);
    this.name = 'DictionaryLookupError';
  }
}

// In-flight singleflight maps scoped per DB handle (isolated across tests/DBs).
const lookupInflight = new WeakMap<DB, Map<string, Promise<DictionaryResult>>>();
const audioInflight = new WeakMap<DB, Map<string, Promise<AudioFetchResult | null>>>();

function singleflightByDb<T>(
  store: WeakMap<DB, Map<string, Promise<T>>>,
  db: DB,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  let map = store.get(db);
  if (!map) {
    map = new Map<string, Promise<T>>();
    store.set(db, map);
  }
  const existing = map.get(key);
  if (existing) return existing;
  const promise: Promise<T> = Promise.resolve()
    .then(fn)
    .finally(() => {
      if (map.get(key) === promise) map.delete(key);
    });
  map.set(key, promise);
  return promise;
}

export function normalizeSource(source: unknown): SourceChoice {
  return source === 'iciba' || source === 'baidu' || source === 'youdao' ? source : 'auto';
}

export function normalizeAudioSource(source: unknown): AudioSourceChoice {
  return source === 'iciba' || source === 'baidu' || source === 'youdao' || source === 'lxznjy'
    ? source
    : 'auto';
}

export function normalizeAccent(accent: unknown): Accent {
  return accent === 'uk' ? 'uk' : 'us';
}

function orderSources<T extends string>(source: string, canonical: readonly T[]): T[] {
  const list = canonical.slice();
  if (source !== 'auto' && (canonical as readonly string[]).includes(source)) {
    const chosen = source as T;
    return [chosen, ...list.filter((s) => s !== chosen)];
  }
  return list;
}

export function lookupOrder(source: SourceChoice): OnlineSource[] {
  return orderSources(source, LOOKUP_ONLINE_ORDER);
}

export function audioOrder(source: AudioSourceChoice): AudioSource[] {
  return orderSources(source, AUDIO_ONLINE_ORDER);
}

function lookupCacheKey(source: OnlineSource, accent: Accent, normalizedWord: string): string {
  return `v1:lookup:${source}:${accent}:${normalizedWord}`;
}

function requestCacheKey(requested: SourceChoice, accent: Accent, normalizedWord: string): string {
  return `v1:req:${requested}:${accent}:${normalizedWord}`;
}

interface CacheRow {
  payload_json: string;
  expires_at: string;
}

function readLookupCache(db: DB, key: string): DictionaryResult | null {
  try {
    const row = db
      .prepare('SELECT payload_json, expires_at FROM dictionary_cache WHERE cache_key = ?')
      .get(key) as CacheRow | undefined;
    if (!row) return null;
    const expiresAt = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      try {
        db.prepare('DELETE FROM dictionary_cache WHERE cache_key = ?').run(key);
      } catch {
        /* ignore */
      }
      return null;
    }
    const parsed: unknown = JSON.parse(row.payload_json);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const result = parsed as DictionaryResult;
    if (!Array.isArray(result.definitions) || result.definitions.length === 0) return null;
    return result;
  } catch {
    return null;
  }
}

function writeLookupCache(db: DB, key: string, result: DictionaryResult, accent: Accent): void {
  try {
    const fetchedMs = Date.parse(result.fetchedAt);
    const base = Number.isFinite(fetchedMs) ? fetchedMs : Date.now();
    const expiresAt = new Date(base + LOOKUP_CACHE_TTL_MS).toISOString();
    db.prepare(
      `INSERT INTO dictionary_cache (cache_key, word, source, accent, payload_json, fetched_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         word = excluded.word,
         source = excluded.source,
         accent = excluded.accent,
         payload_json = excluded.payload_json,
         fetched_at = excluded.fetched_at,
         expires_at = excluded.expires_at`,
    ).run(
      key,
      result.word.toLowerCase(),
      result.source,
      accent,
      JSON.stringify(result),
      result.fetchedAt,
      expiresAt,
    );
  } catch {
    /* cache is best-effort */
  }
}

function safeParseArray<T>(value: string | null | undefined): T[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function pickPhonetic(
  phoneticUs: string | null,
  phoneticUk: string | null,
  accent: Accent,
): string | null {
  return accent === 'uk' ? phoneticUk ?? phoneticUs : phoneticUs ?? phoneticUk;
}

function buildOnlineResult(
  entry: ParsedEntry,
  rawWord: string,
  source: OnlineSource,
  requestedSource: SourceChoice,
  preferredSource: OnlineSource,
  accent: Accent,
  fetchedAt: string,
): DictionaryResult {
  const phoneticUs = entry.phoneticUs ?? null;
  const phoneticUk = entry.phoneticUk ?? null;
  const definitions = (entry.definitions ?? []).filter(
    (d): d is DictionaryDefinition => !!d && isNonEmptyString(d.zh),
  );
  const examples = (entry.examples ?? []).filter(
    (e): e is DictionaryExample => !!e && isNonEmptyString(e.en),
  );
  return {
    word: isNonEmptyString(entry.word) ? entry.word.trim() : rawWord,
    phonetic: pickPhonetic(phoneticUs, phoneticUk, accent),
    phoneticUs,
    phoneticUk,
    definitions: definitions.slice(0, 12),
    examples: examples.slice(0, 8),
    source,
    requestedSource,
    fallback: source !== preferredSource,
    fetchedAt,
  };
}

interface LocalWordRow {
  headword: string;
  phonetic_us: string | null;
  phonetic_uk: string | null;
  meaning_zh: string;
  pos: string | null;
  definitions_json: string;
  examples_json: string;
}

function lookupLocalWord(
  db: DB,
  normalized: string,
  requestedSource: SourceChoice,
  accent: Accent,
  fetchedAt: string,
): DictionaryResult | null {
  let row: LocalWordRow | undefined;
  try {
    row = db
      .prepare(
        `SELECT headword, phonetic_us, phonetic_uk, meaning_zh, pos, definitions_json, examples_json
         FROM words WHERE normalized = ? ORDER BY id ASC LIMIT 1`,
      )
      .get(normalized) as LocalWordRow | undefined;
  } catch {
    return null;
  }
  if (!row) return null;

  let definitions: DictionaryDefinition[] = safeParseArray<DictionaryDefinition>(row.definitions_json)
    .filter((d) => d && isNonEmptyString(d.zh))
    .map((d) => {
      const def: DictionaryDefinition = { zh: d.zh };
      if (isNonEmptyString(d.pos)) def.pos = d.pos;
      if (isNonEmptyString(d.en)) def.en = d.en;
      return def;
    });
  if (definitions.length === 0 && isNonEmptyString(row.meaning_zh)) {
    const def: DictionaryDefinition = { zh: row.meaning_zh };
    if (isNonEmptyString(row.pos)) def.pos = row.pos;
    definitions = [def];
  }
  if (definitions.length === 0) return null;

  const examples: DictionaryExample[] = safeParseArray<DictionaryExample>(row.examples_json)
    .filter((e) => e && isNonEmptyString(e.en))
    .slice(0, 8)
    .map((e) => (isNonEmptyString(e.zh) ? { en: e.en, zh: e.zh } : { en: e.en }));

  const phoneticUs = isNonEmptyString(row.phonetic_us) ? row.phonetic_us : null;
  const phoneticUk = isNonEmptyString(row.phonetic_uk) ? row.phonetic_uk : null;
  return {
    word: row.headword,
    phonetic: pickPhonetic(phoneticUs, phoneticUk, accent),
    phoneticUs,
    phoneticUk,
    definitions,
    examples,
    source: 'local',
    requestedSource,
    fallback: true,
    fetchedAt,
  };
}

async function fetchOnlineEntry(source: OnlineSource, word: string): Promise<ParsedEntry | null> {
  if (source === 'iciba') return fetchIcibaEntry(word);
  if (source === 'baidu') return fetchBaiduEntry(word);
  return fetchYoudaoEntry(word);
}

/**
 * Look up a word definition.
 *
 * Order: requested source first (auto: iciba -> baidu -> youdao), then the
 * remaining online sources, then the local words table. Only successful
 * online results are cached (24h). Network failures never throw; if nothing
 * is found anywhere a DictionaryLookupError (code WORD_NOT_FOUND) is thrown.
 */
export async function lookupDictionary(
  db: DB,
  word: string,
  source: SourceChoice,
  accent: Accent,
): Promise<DictionaryResult> {
  const requestedSource = normalizeSource(source);
  const normAccent = normalizeAccent(accent);
  const raw = typeof word === 'string' ? word.trim() : '';
  if (!raw) throw new DictionaryLookupError('WORD_NOT_FOUND: empty word');
  const key = `lookup:${requestedSource}|${normAccent}|${raw.toLowerCase()}`;
  return singleflightByDb(lookupInflight, db, key, () =>
    lookupDictionaryInner(db, raw, requestedSource, normAccent));
}

async function lookupDictionaryInner(
  db: DB,
  raw: string,
  requestedSource: SourceChoice,
  normAccent: Accent,
): Promise<DictionaryResult> {
  if (!raw) throw new DictionaryLookupError('WORD_NOT_FOUND: empty word');
  const normalized = raw.toLowerCase();

  maybeScheduleExpiredCacheCleanup(db);

  const order = lookupOrder(requestedSource);
  const preferred = order[0];

  // Cache the resolved answer for this exact request (source choice + accent)
  // so repeated auto lookups do not re-hit a failing primary source.
  const reqKey = requestCacheKey(requestedSource, normAccent, normalized);
  const cachedRequest = readLookupCache(db, reqKey);
  if (cachedRequest && cachedRequest.source !== 'local' && cachedRequest.definitions.length > 0) {
    return cachedRequest;
  }

  for (const src of order) {
    const cacheKey = lookupCacheKey(src, normAccent, normalized);
    const cached = readLookupCache(db, cacheKey);
    if (cached && cached.source === src && cached.definitions.length > 0) {
      const resolved: DictionaryResult = {
        ...cached,
        requestedSource,
        fallback: src !== preferred,
      };
      writeLookupCache(db, reqKey, resolved, normAccent);
      return resolved;
    }
    try {
      const entry = await fetchOnlineEntry(src, raw);
      if (!entry || !Array.isArray(entry.definitions) || entry.definitions.length === 0) continue;
      const fetchedAt = new Date().toISOString();
      const canonical = buildOnlineResult(entry, raw, src, src, src, normAccent, fetchedAt);
      if (canonical.definitions.length === 0) continue;
      writeLookupCache(db, cacheKey, canonical, normAccent);
      const resolved: DictionaryResult = {
        ...canonical,
        requestedSource,
        fallback: src !== preferred,
      };
      writeLookupCache(db, reqKey, resolved, normAccent);
      return resolved;
    } catch {
      /* network error / timeout: fall through to the next source */
    }
  }

  const local = lookupLocalWord(db, normalized, requestedSource, normAccent, new Date().toISOString());
  if (local) return local;

  throw new DictionaryLookupError(`WORD_NOT_FOUND: ${raw}`);
}

// ---------------------------------------------------------------------------
// Audio
// ---------------------------------------------------------------------------

/** Deterministic on-disk cache path for a source/accent/word audio clip. */
export function audioCachePath(source: AudioSource, accent: Accent, word: string): string {
  const normalized = word.trim().toLowerCase();
  const safe = normalized.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  const hash = crypto
    .createHash('sha1')
    .update(`${source}|${accent}|${normalized}`)
    .digest('hex')
    .slice(0, 12);
  return path.join(config.audioCacheDir, `${source}-${accent}-${safe || 'word'}-${hash}.mp3`);
}

function readAudioCache(source: AudioSource, accent: Accent, normalized: string): Buffer | null {
  try {
    const file = audioCachePath(source, accent, normalized);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < MIN_AUDIO_BYTES) return null;
    if (Date.now() - stat.mtimeMs > AUDIO_CACHE_TTL_MS) return null;
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

function writeAudioCache(source: AudioSource, accent: Accent, normalized: string, data: Buffer): void {
  const target = audioCachePath(source, accent, normalized);
  const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    ensureDir(config.audioCacheDir);
    fs.writeFileSync(tmp, data, { flag: 'wx' });
    fs.renameSync(tmp, target);
  } catch {
    /* disk cache is best-effort */
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
}

function lookupLocalAudioParam(db: DB, normalized: string, accent: Accent): string | null {
  try {
    const column = accent === 'uk' ? 'audio_uk_param' : 'audio_us_param';
    const row = db
      .prepare(
        `SELECT ${column} AS param FROM words
         WHERE normalized = ? AND ${column} IS NOT NULL AND ${column} <> ''
         ORDER BY id ASC LIMIT 1`,
      )
      .get(normalized) as { param: string } | undefined;
    return row && isNonEmptyString(row.param) ? row.param : null;
  } catch {
    return null;
  }
}

function looksLikeAudio(data: Buffer): boolean {
  if (data.length < MIN_AUDIO_BYTES) return false;
  const head = data.subarray(0, 4).toString('latin1');
  if (head.startsWith('ID3')) return true;
  if (data[0] === 0xff && (data[1] & 0xe0) === 0xe0) return true;
  return head.startsWith('RIFF') || head.startsWith('OggS') || head.startsWith('fLaC');
}

async function downloadAudio(
  url: string,
  referer?: string,
): Promise<{ data: Buffer; contentType: string } | null> {
  const headers: Record<string, string> = {
    Accept: 'audio/mpeg,audio/*;q=0.9,*/*;q=0.5',
  };
  if (referer) headers.Referer = referer;
  const res = await fetchWithTimeout(url, {
    headers,
  });
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* already cancelled */ }
    return null;
  }
  const contentTypeRaw = (res.headers.get('content-type') ?? '').toLowerCase();
  if (
    contentTypeRaw.includes('text/html') ||
    contentTypeRaw.includes('application/json') ||
    contentTypeRaw.includes('text/plain')
  ) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    return null;
  }
  let data: Buffer;
  try {
    data = await readBodyBuffer(res, MAX_AUDIO_BYTES);
  } catch (error) {
    if (error instanceof HttpBodyLimitError) return null;
    throw error;
  }
  if (!looksLikeAudio(data)) return null;
  const mime = contentTypeRaw.split(';')[0].trim();
  return { data, contentType: mime.startsWith('audio/') ? mime : 'audio/mpeg' };
}

/** Only follow http(s) audio URLs hosted on iciba.com extracted from the page. */
function isAllowedIcibaAudioUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return url.hostname === 'iciba.com' || url.hostname.endsWith('.iciba.com');
  } catch {
    return false;
  }
}

async function fetchIcibaAudio(
  word: string,
  accent: Accent,
): Promise<{ data: Buffer; contentType: string } | null> {
  const res = await fetchWithTimeout(`https://www.iciba.com/word?w=${encodeURIComponent(word)}`, {
    headers: {
      Referer: SOURCE_REFERERS.iciba,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });
  if (!res.ok) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    return null;
  }
  let html: string;
  try {
    html = (await readBodyBuffer(res, MAX_HTML_BYTES)).toString('utf8');
  } catch (error) {
    if (error instanceof HttpBodyLimitError) return null;
    throw error;
  }
  const entry = parseIcibaHtml(html, word);
  if (!entry) return null;
  const preferred = accent === 'uk' ? entry.audioUk ?? entry.audioTts : entry.audioUs ?? entry.audioTts;
  const candidates: string[] = [];
  for (const candidate of [preferred, entry.audioTts]) {
    if (
      isNonEmptyString(candidate) &&
      isAllowedIcibaAudioUrl(candidate) &&
      !candidates.includes(candidate)
    ) {
      candidates.push(candidate);
    }
  }
  for (const url of candidates) {
    try {
      const audio = await downloadAudio(url, SOURCE_REFERERS.iciba);
      if (audio) return audio;
    } catch {
      /* try the next candidate URL */
    }
  }
  return null;
}

export function buildLxznjyAudioUrl(word: string): string {
  const cleaned = word.replace(/\?/g, '');
  return `https://assets-lingxue-words.oss-cn-hangzhou.aliyuncs.com/voices/words/us/${encodeURIComponent(cleaned)}@1x.mp3`;
}

/**
 * Fetch pronunciation audio bytes. Order: requested source first
 * (auto: lxznjy -> youdao -> baidu -> iciba), then other online sources. Results are
 * cached under data/cache/audio. Returns null when every source fails.
 */
export async function fetchAudio(
  db: DB,
  word: string,
  source: AudioSourceChoice,
  accent: Accent,
): Promise<AudioFetchResult | null> {
  const raw = typeof word === 'string' ? word.trim() : '';
  if (!raw) return null;
  const requestedSource = normalizeAudioSource(source);
  const normAccent = normalizeAccent(accent);
  const key = `audio:${requestedSource}|${normAccent}|${raw.toLowerCase()}`;
  return singleflightByDb(audioInflight, db, key, () =>
    fetchAudioInner(db, raw, requestedSource, normAccent));
}

async function fetchAudioInner(
  db: DB,
  raw: string,
  requestedSource: AudioSourceChoice,
  normAccent: Accent,
): Promise<AudioFetchResult | null> {
  const normalized = raw.toLowerCase();
  const order = audioOrder(requestedSource);

  for (const src of order) {
    try {
      const cached = readAudioCache(src, normAccent, normalized);
      if (cached) {
        return { data: cached, contentType: 'audio/mpeg', source: src };
      }
      let fetched: { data: Buffer; contentType: string } | null = null;
      if (src === 'lxznjy') {
        fetched = await downloadAudio(buildLxznjyAudioUrl(raw));
      } else if (src === 'youdao') {
        const param = lookupLocalAudioParam(db, normalized, normAccent) ?? raw;
        fetched = await downloadAudio(
          buildYoudaoAudioUrl(param, normAccent),
          SOURCE_REFERERS.youdao,
        );
      } else if (src === 'baidu') {
        fetched = await downloadAudio(buildBaiduAudioUrl(raw), SOURCE_REFERERS.baidu);
      } else {
        fetched = await fetchIcibaAudio(raw, normAccent);
      }
      if (fetched) {
        writeAudioCache(src, normAccent, normalized, fetched.data);
        return { data: fetched.data, contentType: fetched.contentType, source: src };
      }
    } catch {
      /* network error / timeout: fall through to the next source */
    }
  }
  return null;
}
