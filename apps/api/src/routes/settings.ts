import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../lib/context.ts';
import { appError } from '../lib/errors.ts';
import { parseWith } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import { updateSettings } from '../services/users.ts';

const settingsPatchSchema = z.object({
  currentBankId: z.number().int().positive().nullable().optional(),
  audioSource: z.enum(['auto', 'iciba', 'baidu', 'youdao']).optional(),
  explainSource: z.enum(['auto', 'iciba', 'baidu', 'youdao']).optional(),
  accent: z.enum(['us', 'uk']).optional(),
  theme: z.enum(['light', 'dark']).optional(),
}).strict();

export function registerSettingsRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.patch('/api/settings', async (req) => {
    const user = requireUser(req, ctx);
    const patch = parseWith(settingsPatchSchema, req.body);
    if (patch.currentBankId !== undefined && patch.currentBankId !== null) {
      const bank = ctx.db.prepare('SELECT id FROM banks WHERE id = ?').get(patch.currentBankId) as { id: number } | undefined;
      if (!bank) throw appError(400, 'VALIDATION_ERROR', '词库不存在', { field: 'currentBankId' });
    }
    const nowIso = ctx.now().toISOString();
    const settings = updateSettings(ctx.db, user.id, patch, nowIso);
    return { settings };
  });
}
