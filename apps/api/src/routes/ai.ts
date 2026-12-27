import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../lib/context.ts';
import { appError } from '../lib/errors.ts';
import { parseWith } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import { ensureSiteSettings } from '../services/site.ts';
import {
  getAiDefaultsForUser,
  resolveUsableAiSettings,
} from '../services/aiSettings.ts';
import { requestAiVision } from '../services/aiProxy.ts';

export const MAX_AI_IMAGE_BYTES = 1_250_000;
export const AI_EXTRACT_BODY_LIMIT = 2 * 1024 * 1024;

const base64ImageSchema = z.string().trim()
  .min(1, '图片数据不能为空')
  .regex(/^[A-Za-z0-9+/]+={0,2}$/, '图片数据不是有效的 Base64')
  .refine((value) => value.length % 4 === 0, '图片数据不是有效的 Base64');

const extractSchema = z.object({
  imageBase64: base64ImageSchema,
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
}).strict();

export function registerAiRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** Nonsecret availability metadata for the logged-in UI. Never returns the key or admin Base URL. */
  app.get('/api/ai/defaults', async (req) => {
    requireUser(req, ctx);
    const nowIso = ctx.now().toISOString();
    const site = ensureSiteSettings(ctx.db, nowIso);
    return { defaults: getAiDefaultsForUser(ctx.db, nowIso, site.aiImageEnabled) };
  });

  /** Fixed-purpose image-to-words proxy using only the admin-stored provider config. */
  app.post('/api/ai/extract', { bodyLimit: AI_EXTRACT_BODY_LIMIT }, async (req) => {
    requireUser(req, ctx);
    const nowIso = ctx.now().toISOString();
    const site = ensureSiteSettings(ctx.db, nowIso);
    if (!site.aiImageEnabled) throw appError(403, 'FEATURE_DISABLED');

    const body = parseWith(extractSchema, req.body);
    const settings = resolveUsableAiSettings(ctx.db, nowIso, true);
    if (!settings) throw appError(409, 'AI_DEFAULT_NOT_CONFIGURED');

    const decoded = Buffer.from(body.imageBase64, 'base64');
    if (decoded.length === 0) throw appError(400, 'VALIDATION_ERROR', '图片数据不能为空');
    if (decoded.length > MAX_AI_IMAGE_BYTES) throw appError(413, 'IMAGE_TOO_LARGE');

    return await requestAiVision({
      settings,
      imageBase64: body.imageBase64,
      mimeType: body.mimeType,
    });
  });
}
