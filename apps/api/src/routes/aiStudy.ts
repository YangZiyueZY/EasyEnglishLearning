import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../lib/context.ts';
import { parsePositiveInt, parseWith } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import { AI_PROVIDER_IDS } from '../services/aiSettings.ts';
import {
  AI_STUDY_BODY_LIMIT,
  AI_STUDY_MODEL_MAX_CHARS,
  AI_STUDY_RAW_TEXT_MAX_CHARS,
  generateSiteAiStudy,
  getAiStudySnapshot,
  saveLocalAiStudy,
} from '../services/aiStudy.ts';

const AI_STUDY_GENERATE_BODY_LIMIT = 4 * 1024;

const saveAiStudySchema = z.object({
  bankId: z.number().int().positive(),
  rawText: z.string().min(1, 'rawText 不能为空').max(AI_STUDY_RAW_TEXT_MAX_CHARS, 'rawText 内容过长'),
  providerId: z.enum(AI_PROVIDER_IDS),
  model: z.string().max(AI_STUDY_MODEL_MAX_CHARS, `模型名称最多 ${AI_STUDY_MODEL_MAX_CHARS} 个字符`).optional(),
}).strict();

const generateAiStudySchema = z.object({
  bankId: z.number().int().positive(),
}).strict();

export function registerAiStudyRoutes(app: FastifyInstance, ctx: AppContext): void {
  /** Today's target words plus the saved study content (or null). */
  app.get('/api/ai-study', async (req, reply) => {
    const user = requireUser(req, ctx);
    const query = (req.query ?? {}) as Record<string, unknown>;
    const bankId = parsePositiveInt(query.bankId, 'bankId');
    reply.header('Cache-Control', 'no-store');
    return getAiStudySnapshot(ctx.db, user, bankId, ctx.now());
  });

  /** Save raw AI text produced by the user's local provider after parsing and validating it. */
  app.post('/api/ai-study', { bodyLimit: AI_STUDY_BODY_LIMIT }, async (req) => {
    const user = requireUser(req, ctx);
    const body = parseWith(saveAiStudySchema, req.body);
    return saveLocalAiStudy(ctx.db, user, body, ctx.now());
  });

  /** Generate with the admin site-default AI and save it (source = 'site'). */
  app.post('/api/ai-study/generate', { bodyLimit: AI_STUDY_GENERATE_BODY_LIMIT }, async (req) => {
    const user = requireUser(req, ctx);
    const body = parseWith(generateAiStudySchema, req.body);
    return await generateSiteAiStudy(ctx.db, user, body.bankId, ctx.now());
  });
}
