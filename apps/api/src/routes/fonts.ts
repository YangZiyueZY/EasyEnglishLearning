import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../lib/context.ts';
import { appError } from '../lib/errors.ts';
import { parseWith } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import {
  FONT_UPLOAD_BODY_LIMIT,
  deleteUserFont,
  getUserFontFile,
  saveUserFont,
} from '../services/fonts.ts';
import { getSettings } from '../services/users.ts';

const fontUploadSchema = z.object({
  fileName: z.string().min(1).max(255),
  dataBase64: z.string().min(1),
}).strict();

/**
 * Per-account custom word font endpoints. The font file itself is stored under
 * config.fontsDir (data/fonts) so it is shared across devices and persisted by
 * the Docker data volume.
 */
export function registerFontRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.put('/api/settings/font', { bodyLimit: FONT_UPLOAD_BODY_LIMIT }, async (req) => {
    const user = requireUser(req, ctx);
    const body = parseWith(fontUploadSchema, req.body);
    const nowIso = ctx.now().toISOString();
    saveUserFont(ctx.db, user.id, body.fileName, body.dataBase64, nowIso);
    return { settings: getSettings(ctx.db, user.id, nowIso) };
  });

  app.get('/api/settings/font/file', async (req, reply) => {
    const user = requireUser(req, ctx);
    const font = getUserFontFile(ctx.db, user.id);
    let data: Buffer;
    try {
      data = fs.readFileSync(font.filePath);
    } catch {
      throw appError(404, 'FONT_NOT_FOUND', '未找到自定义字体文件');
    }
    return reply
      .header('Content-Type', font.contentType)
      .header('Cache-Control', 'private, max-age=0, must-revalidate')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Length', String(data.length))
      .send(data);
  });

  app.delete('/api/settings/font', async (req) => {
    const user = requireUser(req, ctx);
    const nowIso = ctx.now().toISOString();
    deleteUserFont(ctx.db, user.id);
    return { settings: getSettings(ctx.db, user.id, nowIso) };
  });
}
