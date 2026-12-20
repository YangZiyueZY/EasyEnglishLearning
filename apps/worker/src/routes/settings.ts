import { z } from 'zod';
import type { App } from '../hono.ts';
import { parseWith } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import { getAccessibleBank } from '../services/bankAccess.ts';
import { updateSettings } from '../services/users.ts';

const settingsPatchSchema = z.object({
  currentBankId: z.number().int().positive().nullable().optional(),
  audioSource: z.enum(['auto', 'iciba', 'baidu', 'youdao']).optional(),
  explainSource: z.enum(['auto', 'iciba', 'baidu', 'youdao']).optional(),
  accent: z.enum(['us', 'uk']).optional(),
  theme: z.enum(['light', 'dark']).optional(),
}).strict();

export function registerSettingsRoutes(app: App): void {
  app.patch('/api/settings', async (c) => {
    const user = await requireUser(c);
    const patch = parseWith(settingsPatchSchema, await c.req.json());
    const ctx = c.get('ctx');
    const db = ctx.writeDb();
    if (patch.currentBankId !== undefined && patch.currentBankId !== null) {
      // Only banks accessible to this user may be selected (404 BANK_NOT_FOUND otherwise).
      await getAccessibleBank(db, user.id, patch.currentBankId);
    }
    const settings = await updateSettings(db, user.id, patch, ctx.nowIso);
    return c.json({ settings });
  });
}
