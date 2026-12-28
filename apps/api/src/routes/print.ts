import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../lib/context.ts';
import { appError } from '../lib/errors.ts';
import { isValidDateString } from '../lib/dates.ts';
import { parsePositiveInt } from '../lib/validate.ts';
import { requireUser } from '../auth/guard.ts';
import { bankWordCount, getAccessibleBank, mapBank } from '../services/bankAccess.ts';
import { getDailyWords } from '../services/print.ts';
import { renderDailyPdf, type IpaAccent } from '../pdf/render.ts';

function parsePrintQuery(req: { query?: unknown }): {
  bankId: number;
  date: string;
  includeIpa: boolean;
  accent: IpaAccent;
} {
  const query = (req.query ?? {}) as Record<string, unknown>;
  const bankId = parsePositiveInt(query.bankId, 'bankId');
  const date = typeof query.date === 'string' ? query.date : '';
  if (!isValidDateString(date)) {
    throw appError(400, 'VALIDATION_ERROR', 'date 格式应为 YYYY-MM-DD', { field: 'date' });
  }
  let includeIpa = false;
  if (query.ipa !== undefined) {
    if (query.ipa === '1') includeIpa = true;
    else if (query.ipa === '0') includeIpa = false;
    else throw appError(400, 'VALIDATION_ERROR', 'ipa 参数应为 0 或 1', { field: 'ipa' });
  }
  let accent: IpaAccent = 'uk';
  if (query.accent !== undefined) {
    if (query.accent === 'uk' || query.accent === 'us') accent = query.accent;
    else throw appError(400, 'VALIDATION_ERROR', 'accent 参数应为 uk 或 us', { field: 'accent' });
  }
  return { bankId, date, includeIpa, accent };
}

export function registerPrintRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/api/print/daily', async (req) => {
    const user = requireUser(req, ctx);
    const { bankId, date } = parsePrintQuery(req);
    const bank = mapBank(getAccessibleBank(ctx.db, user.id, bankId), bankWordCount(ctx.db, bankId));
    const words = getDailyWords(ctx.db, user.id, bankId, date);
    return { bank, date, count: words.length, words };
  });

  const sendPdf = async (req: FastifyRequest, reply: FastifyReply) => {
    const user = requireUser(req, ctx);
    const { bankId, date, includeIpa, accent } = parsePrintQuery(req);
    const bank = mapBank(getAccessibleBank(ctx.db, user.id, bankId), bankWordCount(ctx.db, bankId));
    const words = getDailyWords(ctx.db, user.id, bankId, date);
    if (words.length === 0) throw appError(409, 'NO_WORDS_TO_PRINT');
    let pdf: Buffer;
    try {
      const rendered = await renderDailyPdf({
        bankTitle: bank.title,
        date,
        includeIpa,
        accent,
        words: words.map((word) => ({
          headword: word.headword,
          phoneticUs: word.phoneticUs,
          phoneticUk: word.phoneticUk,
          meaningZh: word.meaningZh,
          pos: word.pos,
        })),
      });
      pdf = Buffer.isBuffer(rendered) ? rendered : Buffer.from(rendered);
    } catch (error) {
      req.log.error({ err: error }, 'PDF render failed');
      throw appError(503, 'PDF_UNAVAILABLE');
    }
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `attachment; filename="words-${date}.pdf"`)
      .header('Content-Length', String(pdf.length))
      .send(pdf);
  };
  app.get('/api/print/pdf', sendPdf);
  app.post('/api/print/pdf', sendPdf);
}
