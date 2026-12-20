import type { Context } from 'hono';
import { z } from 'zod';
import type { App, AppEnv } from '../hono.ts';
import { requireUser } from '../auth/guard.ts';
import { appError } from '../errors.ts';
import { ensureSettings } from '../services/users.ts';
import { lookupWord } from '../services/dictionary.ts';
import { fetchAudio, normalizeAccent, normalizeSource } from '../providers/dictionary.ts';
import type { Accent, SourceChoice } from '../types.ts';

const sourceSchema = z.enum(['auto', 'iciba', 'baidu', 'youdao']);
const accentSchema = z.enum(['us', 'uk']);

const AUDIO_CACHE_CONTROL = 'private, max-age=3600';
const AUDIO_EDGE_CACHE_PATH = '/__ee_cache/audio/';

interface DictionaryQuery {
  word: string;
  source: SourceChoice;
  accent: Accent;
}

function parseDictionaryQuery(c: Context<AppEnv>, defaults: { source: SourceChoice; accent: Accent }): DictionaryQuery {
  const query = new URL(c.req.url).searchParams;
  const wordValues = query.getAll('word');
  const wordRaw = wordValues.length === 1 ? wordValues[0] : undefined;
  if (typeof wordRaw !== 'string' || wordRaw.trim() === '') {
    throw appError(400, 'VALIDATION_ERROR', '缺少 word 参数', { field: 'word' });
  }
  const word = wordRaw.trim();
  if (word.length > 128) throw appError(400, 'VALIDATION_ERROR', 'word 参数过长', { field: 'word' });

  let source: SourceChoice = defaults.source;
  const sourceValues = query.getAll('source');
  if (sourceValues.length > 1) throw appError(400, 'VALIDATION_ERROR', 'source 参数不合法', { field: 'source' });
  const sourceRaw = sourceValues[0];
  if (sourceRaw !== undefined && sourceRaw !== '') {
    const parsed = sourceSchema.safeParse(sourceRaw);
    if (!parsed.success) throw appError(400, 'VALIDATION_ERROR', 'source 参数不合法', { field: 'source' });
    source = parsed.data;
  }

  let accent: Accent = defaults.accent;
  const accentValues = query.getAll('accent');
  if (accentValues.length > 1) throw appError(400, 'VALIDATION_ERROR', 'accent 参数不合法', { field: 'accent' });
  const accentRaw = accentValues[0];
  if (accentRaw !== undefined && accentRaw !== '') {
    const parsed = accentSchema.safeParse(accentRaw);
    if (!parsed.success) throw appError(400, 'VALIDATION_ERROR', 'accent 参数不合法', { field: 'accent' });
    accent = parsed.data;
  }
  return { word, source, accent };
}

// ---------------------------------------------------------------------------
// Audio edge cache (Cache API) and HTTP Range handling
// ---------------------------------------------------------------------------

function defaultEdgeCache(): Cache | null {
  try {
    if (typeof caches === 'undefined') return null;
    return caches.default ?? null;
  } catch {
    return null;
  }
}

function audioEdgeCacheKey(c: Context<AppEnv>, source: SourceChoice, accent: Accent, normalized: string): string {
  const url = new URL(c.req.url);
  url.pathname = `${AUDIO_EDGE_CACHE_PATH}${source}/${accent}/${encodeURIComponent(normalized)}`;
  url.search = '';
  return url.toString();
}

async function readCachedAudio(cache: Cache | null, key: string): Promise<{ data: Uint8Array; contentType: string } | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(new Request(key));
    if (!hit || !hit.ok) return null;
    const data = new Uint8Array(await hit.arrayBuffer());
    if (data.length === 0) return null;
    return { data, contentType: hit.headers.get('content-type') ?? 'audio/mpeg' };
  } catch {
    return null;
  }
}

async function writeCachedAudio(cache: Cache | null, key: string, data: Uint8Array, contentType: string): Promise<void> {
  if (!cache) return;
  try {
    // Cache API only stores full audios; Range requests are served by slicing.
    const copy = new Uint8Array(data);
    await cache.put(
      new Request(key),
      new Response(copy, {
        status: 200,
        headers: {
          'Content-Type': contentType || 'audio/mpeg',
          'Cache-Control': 'public, max-age=3600',
        },
      }),
    );
  } catch {
    /* Cache API is optional; R2 remains the durable cache */
  }
}

type ByteRange = { start: number; end: number } | 'unsatisfiable' | null;

/** Parse a single `bytes=` Range header. Multi-range/malformed headers fall back to a full response. */
export function parseRangeHeader(header: string | null | undefined, size: number): ByteRange {
  if (!header) return null;
  const trimmed = header.trim();
  if (!/^bytes=/i.test(trimmed)) return null;
  const spec = trimmed.slice(6).trim();
  if (spec === '' || spec.includes(',')) return null;
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return null;
  const startRaw = match[1] ?? '';
  const endRaw = match[2] ?? '';
  if (startRaw === '' && endRaw === '') return null;
  if (size <= 0) return 'unsatisfiable';
  if (startRaw === '') {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable';
    const start = Math.max(0, size - suffix);
    return { start, end: size - 1 };
  }
  const start = Number(startRaw);
  if (!Number.isSafeInteger(start)) return 'unsatisfiable';
  if (start >= size) return 'unsatisfiable';
  let end = endRaw === '' ? size - 1 : Number(endRaw);
  if (!Number.isSafeInteger(end)) return 'unsatisfiable';
  if (end < start) return 'unsatisfiable';
  if (end >= size) end = size - 1;
  return { start, end };
}

function audioResponse(data: Uint8Array, contentType: string, rangeHeader: string | null | undefined): Response {
  const headers = new Headers();
  headers.set('Content-Type', contentType || 'audio/mpeg');
  headers.set('Cache-Control', AUDIO_CACHE_CONTROL);
  headers.set('Accept-Ranges', 'bytes');
  const range = parseRangeHeader(rangeHeader, data.length);
  if (range === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${data.length}`);
    headers.set('Content-Length', '0');
    return new Response(null, { status: 416, headers });
  }
  if (range) {
    const slice = data.subarray(range.start, range.end + 1);
    headers.set('Content-Range', `bytes ${range.start}-${range.end}/${data.length}`);
    headers.set('Content-Length', String(slice.length));
    return new Response(slice, { status: 206, headers });
  }
  headers.set('Content-Length', String(data.length));
  return new Response(data, { status: 200, headers });
}

export function registerDictionaryRoutes(app: App): void {
  app.get('/api/dictionary/lookup', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const nowIso = ctx.nowIso;
    // Lookup may insert or delete dictionary_cache rows: use the primary/write session.
    const db = ctx.writeDb();
    const settings = await ensureSettings(db, user.id, nowIso);
    const { word, source, accent } = parseDictionaryQuery(c, {
      source: settings.explain_source,
      accent: settings.accent,
    });
    const result = await lookupWord(db, word, source, accent, nowIso);
    return c.json(result);
  });

  app.get('/api/dictionary/audio', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const db = ctx.writeDb();
    const settings = await ensureSettings(db, user.id, ctx.nowIso);
    const { word, source, accent } = parseDictionaryQuery(c, {
      source: settings.audio_source,
      accent: settings.accent,
    });
    const normalized = word.trim().toLowerCase();
    const cache = defaultEdgeCache();
    const cacheKey = audioEdgeCacheKey(c, normalizeSource(source), normalizeAccent(accent), normalized);
    let audio = await readCachedAudio(cache, cacheKey);
    if (!audio) {
      let fetched: Awaited<ReturnType<typeof fetchAudio>> = null;
      try {
        fetched = await fetchAudio(db, ctx.env.STORAGE, word, source, accent);
      } catch (error) {
        console.warn('[worker] dictionary audio fetch failed', error);
        fetched = null;
      }
      if (!fetched) throw appError(404, 'AUDIO_UNAVAILABLE');
      audio = { data: fetched.data, contentType: fetched.contentType };
      await writeCachedAudio(cache, cacheKey, audio.data, audio.contentType);
    }
    return audioResponse(audio.data, audio.contentType, c.req.header('range'));
  });
}
