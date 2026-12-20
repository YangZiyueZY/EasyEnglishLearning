import type { Db } from '../db.ts';
import { fetchWithTimeout } from './http.ts';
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
  DictionaryDefinition,
  DictionaryExample,
  DictionaryResult,
  OnlineSource,
  ParsedEntry,
  SourceChoice,
} from '../types.ts';

export type {
  Accent,
  AudioSource,
  DictionaryDefinition,
  DictionaryExample,
  DictionaryResult,
  OnlineSource,
  ParsedEntry,
  SourceChoice,
} from '../types.ts';

export interface AudioFetchResult {
  data: Uint8Array;
  contentType: string;
  source: AudioSource;
}

/** Canonical online order for dictionary explanations (auto starts with iciba). */
export const LOOKUP_ONLINE_ORDER: readonly OnlineSource[] = ['iciba', 'baidu', 'youdao'];
/** Canonical online order for pronunciation audio (auto starts with youdao). */
export const AUDIO_ONLINE_ORDER: readonly OnlineSource[] = ['youdao', 'baidu', 'iciba'];

const LOOKUP_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const AUDIO_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_AUDIO_BYTES = 256;

/** R2 key prefix for cached pronunciation clips. */
export const AUDIO_CACHE_PREFIX = 'audio';

/** Thrown when no online source and no local word matched. Route maps code to 404. */
export class DictionaryLookupError extends Error {
  readonly code: 'WORD_NOT_FOUND' = 'WORD_NOT_FOUND';
  constructor(message = 'WORD_NOT_FOUND') {
    super(message);
    this.name = 'DictionaryLookupError';
  }
}

export function normalizeSource(source: unknown): SourceChoice {
  return source === 'iciba' || source === 'baidu' || source === 'youdao' ? source : 'auto';
}

export function normalizeAccent(accent: unknown): Accent {
  return accent === 'uk' ? 'uk' : 'us';
}

function orderSources<T extends OnlineSource>(source: SourceChoice, canonical: readonly T[]): T[] {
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

export function audioOrder(source: SourceChoice): OnlineSource[] {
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

async function readLookupCache(db: Db, key: string): Promise<DictionaryResult | null> {
  try {
    const row = await db.first<CacheRow>(
      'SELECT payload_json, expires_at FROM dictionary_cache WHERE cache_key = ?',
      [key],
    );
    if (!row) return null;
    const expiresAt = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      try {
        await db.run('DELETE FROM dictionary_cache WHERE cache_key = ?', [key]);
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

async function writeLookupCache(db: Db, key: string, result: DictionaryResult, accent: Accent): Promise<void> {
  try {
    const fetchedMs = Date.parse(result.fetchedAt);
    const base = Number.isFinite(fetchedMs) ? fetchedMs : Date.now();
    const expiresAt = new Date(base + LOOKUP_CACHE_TTL_MS).toISOString();
    await db.run(
      `INSERT INTO dictionary_cache (cache_key, word, source, accent, payload_json, fetched_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         word = excluded.word,
         source = excluded.source,
         accent = excluded.accent,
         payload_json = excluded.payload_json,
         fetched_at = excluded.fetched_at,
         expires_at = excluded.expires_at`,
      [
        key,
        result.word.toLowerCase(),
        result.source,
        accent,
        JSON.stringify(result),
        result.fetchedAt,
        expiresAt,
      ],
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

async function lookupLocalWord(
  db: Db,
  normalized: string,
  requestedSource: SourceChoice,
  accent: Accent,
  fetchedAt: string,
): Promise<DictionaryResult | null> {
  let row: LocalWordRow | null;
  try {
    row = await db.first<LocalWordRow>(
      `SELECT headword, phonetic_us, phonetic_uk, meaning_zh, pos, definitions_json, examples_json
       FROM words WHERE normalized = ? ORDER BY id ASC LIMIT 1`,
      [normalized],
    );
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
 *
 * In the Worker the caller passes a primary-anchored Db session: cache hits
 * may delete expired rows, so this path is a write flow rather than a pure
 * read replica lookup.
 */
export async function lookupDictionary(
  db: Db,
  word: string,
  source: SourceChoice,
  accent: Accent,
): Promise<DictionaryResult> {
  const raw = typeof word === 'string' ? word.trim() : '';
  const requestedSource = normalizeSource(source);
  const normAccent = normalizeAccent(accent);
  if (!raw) throw new DictionaryLookupError('WORD_NOT_FOUND: empty word');
  const normalized = raw.toLowerCase();

  const order = lookupOrder(requestedSource);
  const preferred = order[0]!;

  // Cache the resolved answer for this exact request (source choice + accent)
  // so repeated auto lookups do not re-hit a failing primary source.
  const reqKey = requestCacheKey(requestedSource, normAccent, normalized);
  const cachedRequest = await readLookupCache(db, reqKey);
  if (cachedRequest && cachedRequest.source !== 'local' && cachedRequest.definitions.length > 0) {
    return cachedRequest;
  }

  for (const src of order) {
    const cacheKey = lookupCacheKey(src, normAccent, normalized);
    const cached = await readLookupCache(db, cacheKey);
    if (cached && cached.source === src && cached.definitions.length > 0) {
      const resolved: DictionaryResult = {
        ...cached,
        requestedSource,
        fallback: src !== preferred,
      };
      await writeLookupCache(db, reqKey, resolved, normAccent);
      return resolved;
    }
    try {
      const entry = await fetchOnlineEntry(src, raw);
      if (!entry || !Array.isArray(entry.definitions) || entry.definitions.length === 0) continue;
      const fetchedAt = new Date().toISOString();
      const canonical = buildOnlineResult(entry, raw, src, src, src, normAccent, fetchedAt);
      if (canonical.definitions.length === 0) continue;
      await writeLookupCache(db, cacheKey, canonical, normAccent);
      const resolved: DictionaryResult = {
        ...canonical,
        requestedSource,
        fallback: src !== preferred,
      };
      await writeLookupCache(db, reqKey, resolved, normAccent);
      return resolved;
    } catch {
      /* network error / timeout: fall through to the next source */
    }
  }

  const local = await lookupLocalWord(db, normalized, requestedSource, normAccent, new Date().toISOString());
  if (local) return local;

  throw new DictionaryLookupError(`WORD_NOT_FOUND: ${raw}`);
}

// ---------------------------------------------------------------------------
// Audio
// ---------------------------------------------------------------------------

/**
 * Deterministic R2 key for a source/accent/word audio clip:
 * audio/<source>/<accent>/<encoded normalized>.mp3
 */
export function audioCacheKey(source: AudioSource, accent: Accent, word: string): string {
  const normalized = word.trim().toLowerCase();
  return `${AUDIO_CACHE_PREFIX}/${source}/${accent}/${encodeURIComponent(normalized)}.mp3`;
}

async function readAudioCache(
  storage: R2Bucket,
  source: AudioSource,
  accent: Accent,
  normalized: string,
): Promise<Uint8Array | null> {
  try {
    const key = audioCacheKey(source, accent, normalized);
    const object = await storage.get(key);
    if (!object) return null;
    if (object.size < MIN_AUDIO_BYTES) return null;
    if (Date.now() - object.uploaded.getTime() > AUDIO_CACHE_TTL_MS) return null;
    const data = new Uint8Array(await object.arrayBuffer());
    if (data.length < MIN_AUDIO_BYTES) return null;
    return data;
  } catch {
    return null;
  }
}

async function writeAudioCache(
  storage: R2Bucket,
  source: AudioSource,
  accent: Accent,
  normalized: string,
  data: Uint8Array,
  contentType: string,
): Promise<void> {
  try {
    await storage.put(audioCacheKey(source, accent, normalized), data, {
      httpMetadata: { contentType: contentType || 'audio/mpeg' },
    });
  } catch {
    /* R2 cache is best-effort */
  }
}

async function lookupLocalAudioParam(db: Db, normalized: string, accent: Accent): Promise<string | null> {
  try {
    const column = accent === 'uk' ? 'audio_uk_param' : 'audio_us_param';
    const row = await db.first<{ param: string | null }>(
      `SELECT ${column} AS param FROM words
       WHERE normalized = ? AND ${column} IS NOT NULL AND ${column} <> ''
       ORDER BY id ASC LIMIT 1`,
      [normalized],
    );
    return row && isNonEmptyString(row.param) ? row.param : null;
  } catch {
    return null;
  }
}

export function looksLikeAudio(data: Uint8Array): boolean {
  if (data.length < MIN_AUDIO_BYTES) return false;
  const head = String.fromCharCode(data[0]!, data[1]!, data[2]!, data[3]!);
  if (head.startsWith('ID3')) return true;
  if (data[0] === 0xff && (data[1]! & 0xe0) === 0xe0) return true;
  return head.startsWith('RIFF') || head.startsWith('OggS') || head.startsWith('fLaC');
}

async function downloadAudio(
  url: string,
  referer: string,
): Promise<{ data: Uint8Array; contentType: string } | null> {
  const res = await fetchWithTimeout(url, {
    headers: {
      Referer: referer,
      Accept: 'audio/mpeg,audio/*;q=0.9,*/*;q=0.5',
    },
  });
  if (!res.ok) return null;
  const contentTypeRaw = (res.headers.get('content-type') ?? '').toLowerCase();
  if (
    contentTypeRaw.includes('text/html') ||
    contentTypeRaw.includes('application/json') ||
    contentTypeRaw.includes('text/plain')
  ) {
    return null;
  }
  const data = new Uint8Array(await res.arrayBuffer());
  if (!looksLikeAudio(data)) return null;
  const mime = contentTypeRaw.split(';')[0]!.trim();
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
): Promise<{ data: Uint8Array; contentType: string } | null> {
  const res = await fetchWithTimeout(`https://www.iciba.com/word?w=${encodeURIComponent(word)}`, {
    headers: {
      Referer: SOURCE_REFERERS.iciba,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });
  if (!res.ok) return null;
  const entry = parseIcibaHtml(await res.text(), word);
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

/**
 * Fetch pronunciation audio bytes. Order: requested source first
 * (auto: youdao -> baidu -> iciba), then other online sources. Results are
 * cached in R2 under audio/<source>/<accent>/<encoded normalized>.mp3.
 * Audio files larger than MIN_AUDIO_BYTES and with a recognisable audio header
 * are required before anything is cached. Returns null when every source fails.
 */
export async function fetchAudio(
  db: Db,
  storage: R2Bucket,
  word: string,
  source: SourceChoice,
  accent: Accent,
): Promise<AudioFetchResult | null> {
  const raw = typeof word === 'string' ? word.trim() : '';
  if (!raw) return null;
  const normalized = raw.toLowerCase();
  const requestedSource = normalizeSource(source);
  const normAccent = normalizeAccent(accent);
  const order = audioOrder(requestedSource);

  for (const src of order) {
    try {
      const cached = await readAudioCache(storage, src, normAccent, normalized);
      if (cached) {
        return { data: cached, contentType: 'audio/mpeg', source: src };
      }
      let fetched: { data: Uint8Array; contentType: string } | null = null;
      if (src === 'youdao') {
        const param = (await lookupLocalAudioParam(db, normalized, normAccent)) ?? raw;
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
        await writeAudioCache(storage, src, normAccent, normalized, fetched.data, fetched.contentType);
        return { data: fetched.data, contentType: fetched.contentType, source: src };
      }
    } catch {
      /* network error / timeout: fall through to the next source */
    }
  }
  return null;
}
