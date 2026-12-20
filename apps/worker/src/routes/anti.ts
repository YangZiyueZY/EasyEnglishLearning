import { diffDays } from '@easily/shared';
import type { App } from '../hono.ts';
import { appError } from '../errors.ts';
import { isValidDateString } from '../lib/dates.ts';
import { parsePositiveInt } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import { todayFor } from '../lib/time.ts';
import { getAntiToday, getCalendar } from '../services/anti.ts';
import { getAccessibleBank } from '../services/bankAccess.ts';

const MAX_CALENDAR_DAYS = 62;

export function registerAntiRoutes(app: App): void {
  app.get('/api/anti/today', async (c) => {
    const user = await requireUser(c);
    const bankId = parsePositiveInt(c.req.query('bankId'), 'bankId');
    const ctx = c.get('ctx');
    // Lazy cleanup abandons yesterday's unfinished anti sessions: primary session.
    const db = ctx.writeDb();
    await getAccessibleBank(db, user.id, bankId);
    const now = ctx.now();
    const today = todayFor(user.timezone, now);
    c.header('Cache-Control', 'no-store');
    return c.json(await getAntiToday(db, user.id, bankId, today, now.toISOString()));
  });

  app.get('/api/anti/calendar', async (c) => {
    const user = await requireUser(c);
    const bankId = parsePositiveInt(c.req.query('bankId'), 'bankId');
    const from = c.req.query('from') ?? '';
    const to = c.req.query('to') ?? '';
    if (!isValidDateString(from) || !isValidDateString(to)) {
      throw appError(400, 'VALIDATION_ERROR', '日期格式应为 YYYY-MM-DD', { fields: ['from', 'to'] });
    }
    if (from > to) throw appError(400, 'VALIDATION_ERROR', '开始日期不能晚于结束日期', { fields: ['from', 'to'] });
    if (diffDays(to, from) + 1 > MAX_CALENDAR_DAYS) {
      throw appError(400, 'VALIDATION_ERROR', `日历范围最多 ${MAX_CALENDAR_DAYS} 天`, { fields: ['from', 'to'] });
    }
    const ctx = c.get('ctx');
    // Calendar is a pure historical read: the bookmark-anchored read session is enough.
    const db = ctx.readDb();
    await getAccessibleBank(db, user.id, bankId);
    const now = ctx.now();
    const today = todayFor(user.timezone, now);
    return c.json(await getCalendar(db, user.id, bankId, from, to, today));
  });
}
