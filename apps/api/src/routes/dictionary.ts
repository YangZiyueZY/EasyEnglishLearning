import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../lib/context.ts';
import { appError } from '../lib/errors.ts';
import { requireUser } from '../auth/guard.ts';
import { ensureSettings } from '../services/users.ts';
import { lookupWord, quickLookup } from '../services/dictionary.ts';
import { fetchAudio, type Accent, type AudioSourceChoice, type SourceChoice } from '../providers/dictionary.ts';

const lookupSourceSchema = z.enum(['auto', 'iciba', 'baidu', 'youdao']);
const audioSourceSchema = z.enum(['auto', 'iciba', 'baidu', 'youdao', 'lxznjy']);
const accentSchema = z.enum(['us', 'uk']);

interface DictionaryQuery<S extends string> {
  word: string;
  source: S;
  accent: Accent;
}

function parseDictionaryQuery<S extends string>(
  req: FastifyRequest,
  defaults: { source: S; accent: Accent },
  sourceSchema: z.ZodType<S>,
): DictionaryQuery<S> {
  const query = (req.query ?? {}) as Record<string, unknown>;
  const wordRaw = query.word;
  if (typeof wordRaw !== 'string' || wordRaw.trim() === '') {
    throw appError(400, 'VALIDATION_ERROR', '缺少 word 参数', { field: 'word' });
  }
  const word = wordRaw.trim();
  if (word.length > 128) throw appError(400, 'VALIDATION_ERROR', 'word 参数过长', { field: 'word' });
  let source: S = defaults.source;
  if (query.source !== undefined && query.source !== '') {
    const parsed = sourceSchema.safeParse(query.source);
    if (!parsed.success) throw appError(400, 'VALIDATION_ERROR', 'source 参数不合法', { field: 'source' });
    source = parsed.data;
  }
  let accent: Accent = defaults.accent;
  if (query.accent !== undefined && query.accent !== '') {
    const parsed = accentSchema.safeParse(query.accent);
    if (!parsed.success) throw appError(400, 'VALIDATION_ERROR', 'accent 参数不合法', { field: 'accent' });
    accent = parsed.data;
  }
  return { word, source, accent };
}

export function registerDictionaryRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/dictionary/lookup', async (req) => {
    const user = requireUser(req, ctx);
    const nowIso = ctx.now().toISOString();
    const settings = ensureSettings(ctx.db, user.id, nowIso);
    const { word, source, accent } = parseDictionaryQuery<SourceChoice>(
      req,
      { source: settings.explain_source, accent: settings.accent },
      lookupSourceSchema,
    );
    return lookupWord(ctx.db, word, source, accent, nowIso);
  });

  // Example-sentence quick lookup: exact match, conservative lemma fallback, and mark metadata.
  app.get('/api/dictionary/quick', async (req) => {
    const user = requireUser(req, ctx);
    const nowIso = ctx.now().toISOString();
    const settings = ensureSettings(ctx.db, user.id, nowIso);
    const { word, source, accent } = parseDictionaryQuery<SourceChoice>(
      req,
      { source: settings.explain_source, accent: settings.accent },
      lookupSourceSchema,
    );
    return quickLookup(ctx.db, user.id, word, source, accent, settings.current_bank_id, nowIso);
  });

  app.get('/api/dictionary/audio', async (req, reply) => {
    const user = requireUser(req, ctx);
    const settings = ensureSettings(ctx.db, user.id, ctx.now().toISOString());
    const { word, source, accent } = parseDictionaryQuery<AudioSourceChoice>(
      req,
      { source: settings.audio_source, accent: settings.accent },
      audioSourceSchema,
    );
    let audio: Awaited<ReturnType<typeof fetchAudio>> = null;
    try {
      audio = await fetchAudio(ctx.db, word, source, accent);
    } catch (error) {
      req.log.warn({ err: error }, 'dictionary audio fetch failed');
      audio = null;
    }
    if (!audio) throw appError(404, 'AUDIO_UNAVAILABLE');
    const data = Buffer.isBuffer(audio.data) ? audio.data : Buffer.from(audio.data);
    return reply
      .header('Content-Type', audio.contentType || 'audio/mpeg')
      .header('Cache-Control', 'private, max-age=3600')
      .header('Content-Length', String(data.length))
      .send(data);
  });
}
