import type { Context } from 'hono';
import type { App, AppEnv } from '../hono.ts';
import { appError } from '../errors.ts';
import { isValidDateString } from '../lib/dates.ts';
import { parsePositiveInt } from '../lib/validate.ts';
import { todayFor } from '../lib/time.ts';
import { requireUser } from '../auth/guard.ts';
import { bankWordCount, getAccessibleBank, mapBank } from '../services/bankAccess.ts';
import { getDailyWords } from '../services/print.ts';
import { buildPdfCacheKey, buildPdfContentVersion, looksLikePdf, renderDailyPdf } from '../pdf/render.ts';

interface PrintQuery {
  bankId: number;
  date: string;
  includeIpa: boolean;
}

function parsePrintQuery(c: Context<AppEnv>): PrintQuery {
  const query = new URL(c.req.url).searchParams;
  const bankValues = query.getAll('bankId');
  const bankRaw = bankValues.length === 1 ? bankValues[0] : bankValues.length > 1 ? bankValues : undefined;
  const bankId = parsePositiveInt(bankRaw, 'bankId');

  const dateValues = query.getAll('date');
  const date = dateValues.length === 1 ? dateValues[0]! : '';
  if (!isValidDateString(date)) {
    throw appError(400, 'VALIDATION_ERROR', 'date 格式应为 YYYY-MM-DD', { field: 'date' });
  }

  let includeIpa = false;
  const ipaValues = query.getAll('ipa');
  if (ipaValues.length > 1) {
    throw appError(400, 'VALIDATION_ERROR', 'ipa 参数应为 0 或 1', { field: 'ipa' });
  }
  const ipaRaw = ipaValues[0];
  if (ipaRaw !== undefined) {
    if (ipaRaw === '1') includeIpa = true;
    else if (ipaRaw === '0') includeIpa = false;
    else throw appError(400, 'VALIDATION_ERROR', 'ipa 参数应为 0 或 1', { field: 'ipa' });
  }
  return { bankId, date, includeIpa };
}

async function readCachedPdf(storage: R2Bucket, key: string): Promise<Uint8Array | null> {
  try {
    const object = await storage.get(key);
    if (!object) return null;
    if (object.size < 5) return null;
    const bytes = new Uint8Array(await object.arrayBuffer());
    return looksLikePdf(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

function pdfResponse(pdf: Uint8Array, date: string): Response {
  return new Response(pdf, {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="words-${date}.pdf"`,
      'Content-Length': String(pdf.length),
    },
  });
}

export function registerPrintRoutes(app: App): void {
  app.get('/api/print/daily', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const { bankId, date } = parsePrintQuery(c);
    // Today's words may have been heard/learned moments ago: use the primary write
    // session. Historical days are stable and may be served from the read replica.
    const isToday = date === todayFor(user.timezone || 'Asia/Shanghai', ctx.now());
    const db = isToday ? ctx.writeDb() : ctx.readDb();
    const bank = mapBank(await getAccessibleBank(db, user.id, bankId), await bankWordCount(db, bankId));
    const words = await getDailyWords(db, user.id, bankId, date);
    return c.json({ bank, date, count: words.length, words });
  });

  app.get('/api/print/pdf', async (c) => {
    const user = await requireUser(c);
    const ctx = c.get('ctx');
    const { bankId, date, includeIpa } = parsePrintQuery(c);
    const isToday = date === todayFor(user.timezone || 'Asia/Shanghai', ctx.now());
    const db = isToday ? ctx.writeDb() : ctx.readDb();
    const bank = mapBank(await getAccessibleBank(db, user.id, bankId), await bankWordCount(db, bankId));
    const words = await getDailyWords(db, user.id, bankId, date);
    if (words.length === 0) throw appError(409, 'NO_WORDS_TO_PRINT');

    const pdfWords = words.map((word) => ({
      headword: word.headword,
      phoneticUs: word.phoneticUs,
      phoneticUk: word.phoneticUk,
      meaningZh: word.meaningZh,
      pos: word.pos,
    }));

    // Historical PDFs are cached in R2 under user + date + bank + IPA + version
    // plus a content hash, so edits/updates cannot leave stale PDFs behind.
    // Today's PDF is never persisted so it cannot go stale while the user studies.
    let cacheKey: string | null = null;
    if (!isToday) {
      const contentVersion = await buildPdfContentVersion(bank.title, pdfWords);
      cacheKey = buildPdfCacheKey(ctx.env.PDF_CACHE_VERSION, user.id, date, bankId, includeIpa, contentVersion);
      const cached = await readCachedPdf(ctx.env.STORAGE, cacheKey);
      if (cached) return pdfResponse(cached, date);
    }

    let pdf: Uint8Array;
    try {
      const configuredFontBase = (ctx.env.PDF_FONT_BASE_URL ?? '').trim();
      const fontBaseUrl = configuredFontBase || new URL('/pdf-fonts', c.req.url).toString();
      pdf = await renderDailyPdf(
        {
          bankTitle: bank.title,
          date,
          includeIpa,
          fontBaseUrl,
          words: pdfWords,
        },
        ctx.env.BROWSER,
      );
    } catch (error) {
      console.error('[worker] PDF render failed', error);
      throw appError(503, 'PDF_UNAVAILABLE');
    }

    if (!isToday && cacheKey) {
      try {
        await ctx.env.STORAGE.put(cacheKey, pdf, { httpMetadata: { contentType: 'application/pdf' } });
      } catch (error) {
        console.warn('[worker] PDF cache write failed', error);
      }
    }
    return pdfResponse(pdf, date);
  });
}
