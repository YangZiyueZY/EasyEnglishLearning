import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { App } from '../hono.ts';
import { appError, errorBody } from '../errors.ts';
import { parseWith } from '../lib/validate.ts';
import { requireAdmin, requireUser } from '../auth/guard.ts';
import {
  getAdminAiSettings,
  getAiDefaultsForUser,
  isAiProviderId,
  resolveUsableAiSettings,
  updateAiSettings,
  type AiProviderId,
} from '../services/aiSettings.ts';
import { requestAiVision, type FetchLike } from '../services/aiProxy.ts';

export const MAX_AI_IMAGE_BYTES = 1_250_000;
export const AI_EXTRACT_BODY_LIMIT = 2 * 1024 * 1024;

/** Same public messages as the Node API; kept here so the shared errors.ts needs no change. */
export const AI_DEFAULT_NOT_CONFIGURED_MESSAGE = '站点尚未配置可用的默认 AI 服务';
export const IMAGE_TOO_LARGE_MESSAGE = '图片过大，请压缩后重试';

const aiSettingsPatchSchema = z.object({
  enabled: z.boolean().optional(),
  // Do not use z.enum here: Zod includes the received value in enum issues, which could echo an arbitrary string.
  providerId: z.string().trim().min(1, '不支持的 AI 提供商').max(64, '不支持的 AI 提供商')
    .refine(isAiProviderId, { message: '不支持的 AI 提供商' })
    .transform((value) => value as AiProviderId)
    .optional(),
  baseUrl: z.union([z.string().trim().max(500, 'Base URL 最多 500 个字符'), z.null()]).optional(),
  model: z.string().trim().max(200, '模型名称最多 200 个字符').optional(),
  apiKey: z.string().trim().min(1, 'API Key 不能为空').max(512, 'API Key 最多 512 个字符').optional(),
  clearApiKey: z.boolean().optional(),
}).strict().refine((value) => !(value.apiKey !== undefined && value.clearApiKey !== undefined), {
  message: 'apiKey 与 clearApiKey 不能同时提交',
});

const base64ImageSchema = z.string().trim()
  .min(1, '图片数据不能为空')
  .regex(/^[A-Za-z0-9+/]+={0,2}$/, '图片数据不是有效的 Base64')
  .refine((value) => value.length % 4 === 0, '图片数据不是有效的 Base64');

const extractSchema = z.object({
  imageBase64: base64ImageSchema,
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
}).strict();

/** Mirrors Node's Buffer.from(base64, 'base64').length after the strict schema above. */
export function decodedBase64Length(value: string): number {
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}

const aiExtractBodyLimit = bodyLimit({
  maxSize: AI_EXTRACT_BODY_LIMIT,
  onError: (c) => c.json(errorBody('VALIDATION_ERROR', '请求体过大'), 413),
});

/**
 * Optional registration dependencies. app.ts should call registerAiRoutes(app);
 * tests may inject a fetch implementation / timeout without touching globals.
 */
export interface AiRouteContext {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export function registerAiRoutes(app: App, ctx: AiRouteContext = {}): void {
  /** Admin-only configuration. api_key is write-only and never part of a response. */
  app.get('/api/admin/ai-settings', async (c) => {
    await requireAdmin(c);
    const reqCtx = c.get('ctx');
    return c.json({ settings: await getAdminAiSettings(reqCtx.writeDb(), reqCtx.nowIso) });
  });

  app.patch('/api/admin/ai-settings', async (c) => {
    const admin = await requireAdmin(c);
    const body = parseWith(aiSettingsPatchSchema, await c.req.json());
    const reqCtx = c.get('ctx');
    const settings = await updateAiSettings(reqCtx.writeDb(), body, admin.id, reqCtx.nowIso);
    return c.json({ settings });
  });

  /** Nonsecret availability metadata for the logged-in UI. Never returns the key or admin Base URL. */
  app.get('/api/ai/defaults', async (c) => {
    await requireUser(c);
    const reqCtx = c.get('ctx');
    const nowIso = reqCtx.nowIso;
    const site = await reqCtx.siteSettings();
    const defaults = await getAiDefaultsForUser(reqCtx.writeDb(), nowIso, site.aiImageEnabled);
    return c.json({ defaults });
  });

  /** Fixed-purpose image-to-words proxy using only the admin-stored provider config. */
  app.post('/api/ai/extract', aiExtractBodyLimit, async (c) => {
    await requireUser(c);
    const reqCtx = c.get('ctx');
    const nowIso = reqCtx.nowIso;
    const site = await reqCtx.siteSettings();
    if (!site.aiImageEnabled) throw appError(403, 'FEATURE_DISABLED');

    const body = parseWith(extractSchema, await c.req.json());
    const settings = await resolveUsableAiSettings(reqCtx.writeDb(), nowIso, true);
    if (!settings) throw appError(409, 'AI_DEFAULT_NOT_CONFIGURED', AI_DEFAULT_NOT_CONFIGURED_MESSAGE);

    const decodedLength = decodedBase64Length(body.imageBase64);
    if (decodedLength === 0) throw appError(400, 'VALIDATION_ERROR', '图片数据不能为空');
    if (decodedLength > MAX_AI_IMAGE_BYTES) throw appError(413, 'IMAGE_TOO_LARGE', IMAGE_TOO_LARGE_MESSAGE);

    return c.json(await requestAiVision({
      settings,
      imageBase64: body.imageBase64,
      mimeType: body.mimeType,
    }, { fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs }));
  });
}
