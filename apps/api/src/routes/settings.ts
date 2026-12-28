import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../lib/context.ts';
import { parseWith } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import { getAccessibleBank } from '../services/bankAccess.ts';
import { updateSettings } from '../services/users.ts';

const settingsPatchSchema = z.object({
  currentBankId: z.number().int().positive().nullable().optional(),
  audioSource: z.enum(['auto', 'iciba', 'baidu', 'youdao', 'lxznjy']).optional(),
  explainSource: z.enum(['auto', 'iciba', 'baidu', 'youdao']).optional(),
  accent: z.enum(['us', 'uk']).optional(),
  theme: z.enum(['light', 'dark']).optional(),
  wordFontScale: z.enum(['standard', 'large', 'xlarge', 'xxlarge']).optional(),
  accentPalette: z.enum(['valley', 'wuling', 'ember', 'abyss', 'foundation']).optional(),
  motionLevel: z.enum(['off', 'soft', 'standard', 'lively']).optional(),
  contourEnabled: z.boolean().optional(),
}).strict();

export function registerSettingsRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.patch('/api/settings', async (req) => {
    const user = requireUser(req, ctx);
    const patch = parseWith(settingsPatchSchema, req.body);
    if (patch.currentBankId !== undefined && patch.currentBankId !== null) {
      // Only banks accessible to this user may be selected (404 BANK_NOT_FOUND otherwise).
      getAccessibleBank(ctx.db, user.id, patch.currentBankId);
    }
    const nowIso = ctx.now().toISOString();
    const settings = updateSettings(ctx.db, user.id, patch, nowIso);
    return { settings };
  });
}
