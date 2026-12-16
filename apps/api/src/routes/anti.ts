import type { FastifyInstance } from 'fastify';
import { diffDays } from '@easily/shared';
import type { AppContext } from '../lib/context.ts';
import { appError } from '../lib/errors.ts';
import { isValidDateString } from '../lib/dates.ts';
import { parsePositiveInt } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import { todayFor } from '../lib/time.ts';
import { getCalendar, getAntiToday } from '../services/anti.ts';
import { getBank } from '../services/users.ts';

const MAX_CALENDAR_DAYS = 62;

export function registerAntiRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/anti/today', async (req) => {
    const user = requireUser(req, ctx);
    const query = (req.query ?? {}) as Record<string, unknown>;
    const bankId = parsePositiveInt(query.bankId, 'bankId');
    if (!getBank(ctx.db, bankId)) throw appError(404, 'NOT_FOUND', '词库不存在');
    const now = ctx.now();
    const today = todayFor(user.timezone, now);
    return getAntiToday(ctx.db, user.id, bankId, today, now.toISOString());
  });

  app.get('/api/anti/calendar', async (req) => {
    const user = requireUser(req, ctx);
    const query = (req.query ?? {}) as Record<string, unknown>;
    const bankId = parsePositiveInt(query.bankId, 'bankId');
    const from = typeof query.from === 'string' ? query.from : '';
    const to = typeof query.to === 'string' ? query.to : '';
    if (!isValidDateString(from) || !isValidDateString(to)) {
      throw appError(400, 'VALIDATION_ERROR', '日期格式应为 YYYY-MM-DD', { fields: ['from', 'to'] });
    }
    if (from > to) throw appError(400, 'VALIDATION_ERROR', '开始日期不能晚于结束日期', { fields: ['from', 'to'] });
    if (diffDays(to, from) + 1 > MAX_CALENDAR_DAYS) {
      throw appError(400, 'VALIDATION_ERROR', `日历范围最多 ${MAX_CALENDAR_DAYS} 天`, { fields: ['from', 'to'] });
    }
    if (!getBank(ctx.db, bankId)) throw appError(404, 'NOT_FOUND', '词库不存在');
    const now = ctx.now();
    const today = todayFor(user.timezone, now);
    return getCalendar(ctx.db, user.id, bankId, from, to, today);
  });
}
