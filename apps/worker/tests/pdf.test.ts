import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openPrimaryDb } from '../src/db.ts';
import { hashSessionToken } from '../src/auth/session.ts';
import { todayFor } from '../src/lib/time.ts';
import { asEnv, request, resetDatabase } from './helpers.ts';
import {
  GROUPS_PER_PAGE,
  GROUPS_PER_ROW,
  GROUP_ROWS_PER_PAGE,
  WORDS_PER_GROUP,
  WORDS_PER_PAGE,
  buildDailyPdfHtml,
  buildPdfCacheKey,
  buildPdfContentVersion,
  formatIpa,
  paginateWords,
  renderDailyPdf,
  type DailyPdfInput,
} from '../src/pdf/render.ts';

const env = asEnv();

const MIN_PDF = '%PDF-1.4\n% minimal fake pdf for tests\n%%EOF\n';
const MIN_PDF_BYTES = new TextEncoder().encode(MIN_PDF);

interface QuickActionCall {
  action: string;
  options: any;
}

interface FakeBrowser {
  calls: QuickActionCall[];
  quickAction: (action: string, options: any) => Promise<Response>;
}

function fakePdfResponse(): Response {
  return new Response(MIN_PDF_BYTES, { status: 200, headers: { 'content-type': 'application/pdf' } });
}

function makeFakeBrowser(responder?: (action: string, options: any) => Response | Promise<Response>): FakeBrowser {
  const calls: QuickActionCall[] = [];
  return {
    calls,
    quickAction: async (action, options) => {
      calls.push({ action, options });
      if (responder) return await responder(action, options);
      return fakePdfResponse();
    },
  };
}

function installBrowser(browser: FakeBrowser | undefined): void {
  (env as unknown as { BROWSER?: unknown }).BROWSER = browser;
}

async function readR2Bytes(key: string): Promise<Uint8Array | null> {
  const object = await env.STORAGE.get(key);
  if (!object) return null;
  return new Uint8Array(await object.arrayBuffer());
}

async function listR2Keys(prefix: string): Promise<string[]> {
  const listed = await env.STORAGE.list({ prefix });
  return listed.objects.map((object) => object.key).sort();
}

// ---------------------------------------------------------------------------
// HTML layout fixtures (mirrors apps/api/tests/data/pdf.test.ts)
// ---------------------------------------------------------------------------

const HEADWORDS = [
  'apple', 'abandon', 'although', 'breathe', 'candidate', 'delicious', 'effort',
  'framework', 'generation', 'harbour', 'identity', 'journey', 'kitchen', 'language',
  'mountain', 'neighbour', 'ordinary', 'pleasure', 'quality', 'reliable', 'strength',
  'treasure', 'umbrella', 'village', 'weather', 'zebra', 'zoo',
];

const MEANINGS = [
  '苹果；苹果树', '放任；狂热；遗弃；放弃', '尽管；虽然；但是；然而', '呼吸；吸入',
  '候选人；应试者', '美味的；可口的', '努力；成就', '框架；结构', '一代；产生',
  '海港；避难所', '身份；特征', '旅行；行程', '厨房', '语言', '山；山脉', '邻居',
  '普通的；平常的', '愉快；快乐', '质量；品质', '可靠的', '力量；力气', '财宝；珍宝',
  '雨伞', '村庄', '天气', '斑马', '动物园',
];

function makeWords(): DailyPdfInput['words'] {
  return HEADWORDS.map((headword, index) => {
    let phoneticUs: string | null = 'ˈwɜːd';
    let phoneticUk: string | null = null;
    if (index === 0) {
      phoneticUs = 'ˈæpl';
      phoneticUk = 'ˈæpl';
    } else if (index === 1) {
      phoneticUs = "ə'bændən";
      phoneticUk = "ə'bænd(ə)n";
    } else if (index === 3) {
      phoneticUk = 'briːð';
    }
    let pos: string | null = ['n', 'v', 'adj', 'adv', 'conj'][index % 5]!;
    if (index === 0) pos = 'n';
    if (index === 2) pos = 'conj';
    if (index === 6) pos = null;
    return { headword, phoneticUs, phoneticUk, meaningZh: MEANINGS[index]!, pos };
  });
}

function makeManyWords(count: number): DailyPdfInput['words'] {
  const base = makeWords();
  return Array.from({ length: count }, (_unused, index) => {
    const source = base[index % base.length]!;
    return index < base.length ? { ...source } : { ...source, headword: `${source.headword}-${index}` };
  });
}

const SAMPLE_INPUT: DailyPdfInput = {
  bankTitle: '高考必备词汇（图片记忆）',
  date: '2026-12-16',
  includeIpa: true,
  words: makeWords(),
};

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function htmlHeadwords(html: string): string[] {
  return Array.from(html.matchAll(/<div class="hw">([^<]*)<\/div>/g), (match) => match[1]!);
}

// ---------------------------------------------------------------------------
// D1 seeding helpers
// ---------------------------------------------------------------------------

interface SeedWord {
  headword: string;
  phoneticUs?: string | null;
  phoneticUk?: string | null;
  meaningZh?: string;
  pos?: string | null;
}

async function seedBank(
  slug: string,
  title: string,
  description: string,
  words: SeedWord[],
): Promise<{ bankId: number; wordIds: number[] }> {
  const now = new Date().toISOString();
  const info = await env.DB.prepare(
    "INSERT INTO banks (slug, title, description, sort_order, kind, created_at) VALUES (?, ?, ?, 1, 'official', ?)",
  ).bind(slug, title, description, now).run();
  const bankId = Number(info.meta.last_row_id);
  if (words.length === 0) return { bankId, wordIds: [] };
  const db = openPrimaryDb(env.DB);
  const results = await db.batch(words.map((word, index) => ({
    sql: `INSERT INTO words (
            bank_id, rank, headword, normalized, phonetic_us, phonetic_uk, meaning_zh, pos,
            definitions_json, examples_json, synonyms_json, phrases_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', '[]', '[]', ?)`,
    params: [
      bankId,
      index + 1,
      word.headword,
      word.headword.trim().toLowerCase(),
      word.phoneticUs ?? null,
      word.phoneticUk ?? null,
      word.meaningZh ?? `${word.headword} 的释义`,
      word.pos ?? 'n.',
      now,
    ],
  })));
  return { bankId, wordIds: results.map((result) => Number(result.meta.last_row_id)) };
}

async function seedUser(username = 'alice'): Promise<{ userId: number; cookie: string }> {
  const now = new Date().toISOString();
  const info = await env.DB.prepare(
    "INSERT INTO users (username, password_hash, timezone, role, created_at) VALUES (?, 'x', 'Asia/Shanghai', 'user', ?)",
  ).bind(username, now).run();
  const userId = Number(info.meta.last_row_id);
  const token = `tok-${username}-${Math.random().toString(36).slice(2)}`;
  await env.DB.prepare(
    'INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).bind(hashSessionToken(token), userId, now, new Date(Date.now() + 7 * 86_400_000).toISOString()).run();
  return { userId, cookie: `ee_session=${token}` };
}

async function seedUserWord(args: {
  userId: number;
  bankId: number;
  wordId: number;
  status: 'known' | 'to_learn' | 'learning' | 'learned';
  learnedOn?: string | null;
  firstHeardAt?: string | null;
  learnedAt?: string | null;
}): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO user_words (user_id, word_id, bank_id, status, first_heard_at, learned_on, learned_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    args.userId,
    args.wordId,
    args.bankId,
    args.status,
    args.firstHeardAt ?? null,
    args.learnedOn ?? null,
    args.learnedAt ?? null,
    now,
    now,
  ).run();
}

beforeEach(async () => {
  await resetDatabase();
  installBrowser(undefined);
});

afterEach(() => {
  installBrowser(undefined);
});

// ---------------------------------------------------------------------------
// HTML layout
// ---------------------------------------------------------------------------

describe('PDF page grid helpers', () => {
  it('exposes the 3-column x 8-row (24 groups / 120 words) A4 grid constants', () => {
    expect(WORDS_PER_GROUP).toBe(5);
    expect(GROUPS_PER_ROW).toBe(3);
    expect(GROUP_ROWS_PER_PAGE).toBe(8);
    expect(GROUPS_PER_PAGE).toBe(24);
    expect(WORDS_PER_PAGE).toBe(120);
  });

  it('paginates words into pages of up to 24 groups x 5 words preserving input order', () => {
    expect(paginateWords([])).toEqual([[]]);
    const words25 = makeWords().slice(0, 25);
    const onePage = paginateWords(words25);
    expect(onePage).toHaveLength(1);
    expect(onePage[0]).toHaveLength(5);
    expect(onePage[0]!.map((group) => group.length)).toEqual([5, 5, 5, 5, 5]);
    expect(onePage[0]![0]!.map((word) => word.headword)).toEqual(HEADWORDS.slice(0, 5));
    expect(onePage[0]![4]!.map((word) => word.headword)).toEqual(HEADWORDS.slice(20, 25));

    const pages27 = paginateWords(makeWords());
    expect(pages27).toHaveLength(1);
    expect(pages27[0]).toHaveLength(6);
    expect(pages27[0]![5]!.map((word) => word.headword)).toEqual(['zebra', 'zoo']);

    const words127 = makeManyWords(127);
    const pages127 = paginateWords(words127);
    expect(pages127).toHaveLength(2);
    expect(pages127[0]).toHaveLength(24);
    expect(pages127[0]![23]!.map((word) => word.headword)).toEqual(words127.slice(115, 120).map((word) => word.headword));
    expect(pages127[1]).toHaveLength(2);
    expect(pages127[1]![0]!.map((word) => word.headword)).toEqual(words127.slice(120, 125).map((word) => word.headword));
    expect(pages127[1]![1]!.map((word) => word.headword)).toEqual(words127.slice(125, 127).map((word) => word.headword));
  });

  it('formats optional IPA lines', () => {
    expect(formatIpa('ˈæpl', 'ˈæpl', false)).toBe('');
    expect(formatIpa('ˈæpl', 'ˈæpl', true)).toBe('/ˈæpl/');
    expect(formatIpa("ə'bændən", "ə'bænd(ə)n", true)).toBe("US /ə'bændən/ · UK /ə'bænd(ə)n/");
    expect(formatIpa('ˈæpl', null, true)).toBe('US /ˈæpl/');
    expect(formatIpa(null, 'briːð', true)).toBe('UK /briːð/');
    expect(formatIpa(null, null, true)).toBe('');
    expect(formatIpa('/already/', null, true)).toBe('US /already/');
  });
});

describe('A4 daily sheet HTML layout', () => {
  it('renders 3-column group tables with fixed 5 rows, headers, footers and ordered rows', () => {
    const html = buildDailyPdfHtml(SAMPLE_INPUT);
    expect(countOccurrences(html, '<section class="page">')).toBe(1);
    expect(countOccurrences(html, 'class="group"')).toBe(6);
    expect(countOccurrences(html, 'class="row"')).toBe(27);
    expect(countOccurrences(html, 'class="row row--blank"')).toBe(3);
    expect(countOccurrences(html, 'class="group-no"')).toBe(0);

    expect(htmlHeadwords(html)).toEqual(HEADWORDS);
    const firstGroup = html.split('class="group"')[1] ?? '';
    expect(htmlHeadwords(firstGroup)).toEqual(HEADWORDS.slice(0, 5));

    expect(html).toContain('<div class="bank-title">高考必备词汇（图片记忆）</div>');
    expect(html).toContain('<div class="date">2026-12-16</div>');
    expect(html).toContain('<div class="page-label">第 1 / 1 页</div>');
    expect(html).toContain('<div class="footer-right">1 / 1</div>');
    expect(html).toContain('EASILY ENGLISH · 每日单词');

    // first row IPA/pos/meaning, second row US+UK IPA, seventh row without pos
    expect(html).toContain('<div class="ipa">/ˈæpl/</div>');
    const decoded = html.replace(/&#39;/g, "'");
    expect(decoded).toContain("US /ə'bændən/ · UK /ə'bænd(ə)n/");
    expect(html).toContain('<span class="pos">n</span> <span class="meaning">苹果；苹果树</span>');
    expect(countOccurrences(html, '<span class="pos">')).toBe(26);

    // grid CSS + two-line clamp + pure black/white thin line styling, no yellow
    expect(html).toContain('grid-template-columns: repeat(3, minmax(0, 1fr))');
    expect(html).toContain('-webkit-line-clamp: 2');
    expect(html.toLowerCase()).not.toContain('yellow');
    const colors = new Set((html.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).map((color) => color.toLowerCase()));
    for (const color of colors) expect(['#fff', '#ffffff', '#000', '#000000']).toContain(color);
    expect(html).not.toContain('rgb(');
    expect(html).toContain('@page { size: A4 portrait; margin: 0; }');

    // Saira is embedded as a base64 module constant; CJK/IPA fallback families stay in CSS
    const fontMatch = /@font-face \{ font-family: 'Saira'; src: url\(data:font\/ttf;base64,([A-Za-z0-9+/=]+)\) format\('truetype'\)/.exec(html);
    expect(fontMatch).not.toBeNull();
    expect(fontMatch![1]!.startsWith('AAEAAAA')).toBe(true);
    expect(fontMatch![1]!.length).toBeGreaterThan(100_000);
    expect(html).toContain("'Noto Sans CJK SC'");
    expect(html).toContain("'DejaVu Sans'");
  });

  it('omits IPA markup and escapes untrusted text when includeIpa is false', () => {
    const html = buildDailyPdfHtml({
      ...SAMPLE_INPUT,
      includeIpa: false,
      bankTitle: '<b>Bank</b>',
      words: [
        {
          headword: 'a<b>&"c"',
          phoneticUs: 'ˈæpl',
          phoneticUk: 'ˈæpl',
          meaningZh: '<script>alert(1)</script>',
          pos: 'n',
        },
      ],
    });
    expect(html).not.toContain('ˈæpl');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<b>Bank</b>');
    expect(html).toContain('&lt;b&gt;Bank&lt;/b&gt;');
    expect(html).toContain('class="hw">a&lt;b&gt;&amp;&quot;c&quot;</div>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(countOccurrences(html, 'class="ipa"')).toBe(0);
  });

  it('carries words to page 2 with page labels/footers and 120 words per page', () => {
    const input = { ...SAMPLE_INPUT, words: makeManyWords(127) };
    const html = buildDailyPdfHtml(input);
    const pages = html.split('<section class="page">').slice(1);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toContain('<div class="page-label">第 1 / 2 页</div>');
    expect(pages[1]).toContain('<div class="page-label">第 2 / 2 页</div>');
    expect(pages[0]).toContain('<div class="footer-right">1 / 2</div>');
    expect(pages[1]).toContain('<div class="footer-right">2 / 2</div>');
    const page1 = htmlHeadwords(pages[0]!);
    const page2 = htmlHeadwords(pages[1]!);
    expect(page1).toHaveLength(120);
    expect(page1).toEqual(input.words.slice(0, 120).map((word) => word.headword));
    expect(page2).toEqual(['kitchen-120', 'language-121', 'mountain-122', 'neighbour-123', 'ordinary-124', 'pleasure-125', 'quality-126']);
    expect(pages[0]).not.toContain('kitchen-120');
    expect(pages[1]).toContain('质量');
    expect(pages[1]).toContain('ˈwɜːd');
  });
});

// ---------------------------------------------------------------------------
// renderDailyPdf (Browser Run)
// ---------------------------------------------------------------------------

describe('renderDailyPdf (Browser Run Quick Action)', () => {
  it('calls quickAction("pdf", ...) with the A4 HTML and pdfOptions and returns the PDF bytes', async () => {
    const input: DailyPdfInput = {
      bankTitle: '高考必备词汇（图片记忆）',
      date: '2026-12-16',
      includeIpa: true,
      words: makeWords().slice(0, 3),
    };
    const fake = makeFakeBrowser();
    const pdf = await renderDailyPdf(input, fake as unknown as BrowserRun);
    expect(Array.from(pdf)).toEqual(Array.from(MIN_PDF_BYTES));
    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0]!;
    expect(call.action).toBe('pdf');
    expect(call.options.html).toContain('<!DOCTYPE html>');
    expect(call.options.html).toContain('高考必备词汇（图片记忆）');
    expect(call.options.html).toContain('apple');
    expect(call.options.html).toContain('class="ipa"');
    expect(call.options.pdfOptions).toMatchObject({
      format: 'a4',
      preferCSSPageSize: true,
      printBackground: true,
    });
    expect(call.options.pdfOptions.margin).toEqual({ top: '0mm', right: '0mm', bottom: '0mm', left: '0mm' });
    expect(call.options.cacheTTL).toBe(0);
  });

  it('omits IPA in the HTML passed to Browser Run when includeIpa is false', async () => {
    const fake = makeFakeBrowser();
    await renderDailyPdf({ ...SAMPLE_INPUT, includeIpa: false }, fake as unknown as BrowserRun);
    const html = fake.calls[0]!.options.html as string;
    expect(html).not.toContain('class="ipa"');
    expect(html).not.toContain('ˈæpl');
  });

  it('throws PDF_UNAVAILABLE when the binding is missing, errors, or returns non-PDF bytes', async () => {
    const input = SAMPLE_INPUT;
    await expect(renderDailyPdf(input, undefined)).rejects.toThrow(/PDF_UNAVAILABLE/);

    const errorResponse = makeFakeBrowser(() => new Response(JSON.stringify({ error: 'quota' }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    }));
    await expect(renderDailyPdf(input, errorResponse as unknown as BrowserRun)).rejects.toThrow(/PDF_UNAVAILABLE/);

    const throwing = makeFakeBrowser(() => {
      throw new Error('browser exploded');
    });
    await expect(renderDailyPdf(input, throwing as unknown as BrowserRun)).rejects.toThrow(/PDF_UNAVAILABLE/);

    const badBody = makeFakeBrowser(() => new Response('not a pdf', { status: 200 }));
    await expect(renderDailyPdf(input, badBody as unknown as BrowserRun)).rejects.toThrow(/PDF_UNAVAILABLE/);

    const tooShort = makeFakeBrowser(() => new Response('%PDF', { status: 200 }));
    await expect(renderDailyPdf(input, tooShort as unknown as BrowserRun)).rejects.toThrow(/PDF_UNAVAILABLE/);
  });

  it('builds historical cache keys from user + date + bank + IPA + version', () => {
    expect(buildPdfCacheKey('v1', 7, '2026-03-01', 3, true)).toBe('pdf/v1/7/2026-03-01/3/ipa.pdf');
    expect(buildPdfCacheKey(undefined, 7, '2026-03-01', 3, false)).toBe('pdf/v1/7/2026-03-01/3/noipa.pdf');
    expect(buildPdfCacheKey('v2 beta!', 7, '2026-03-01', 3, true)).toBe('pdf/v2_beta_/7/2026-03-01/3/ipa.pdf');
    expect(buildPdfCacheKey('v1', 7, '2026-03-01', 3, true, 'AbCd1234ef567890')).toBe('pdf/v1/7/2026-03-01/3/ipa-abcd1234ef567890.pdf');
  });

  it('includes the day content in the historical cache version', async () => {
    const words = [{ headword: 'apple', phoneticUs: 'ˈæpl', phoneticUk: 'ˈæpl', meaningZh: '苹果', pos: 'n' }];
    const first = await buildPdfContentVersion('词库', words);
    expect(first).toMatch(/^[a-f0-9]{16}$/);
    const edited = await buildPdfContentVersion('词库', [{ ...words[0]!, meaningZh: '苹果；苹果树' }]);
    expect(edited).not.toBe(first);
    expect(buildPdfCacheKey('v1', 7, '2026-03-01', 3, true, first)).toBe(`pdf/v1/7/2026-03-01/3/ipa-${first}.pdf`);
  });
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

describe('print routes', () => {
  const SAMPLE_WORDS: SeedWord[] = [
    { headword: 'alpha', phoneticUs: 'ˈælfə', phoneticUk: 'ˈælfə', meaningZh: '阿尔法', pos: 'n.' },
    { headword: 'bravo', phoneticUs: 'ˈbrɑːvoʊ', phoneticUk: 'ˈbrɑːvəʊ', meaningZh: '好极了', pos: 'adj.' },
    { headword: 'charlie', phoneticUs: 'ˈtʃɑːrli', phoneticUk: 'ˈtʃɑːli', meaningZh: '查理', pos: 'n.' },
    { headword: 'delta', phoneticUs: 'ˈdeltə', phoneticUk: 'ˈdeltə', meaningZh: '三角洲', pos: 'n.' },
    { headword: 'echo', phoneticUs: 'ˈekoʊ', phoneticUk: 'ˈekəʊ', meaningZh: '回声', pos: 'n.' },
    { headword: 'foxtrot', phoneticUs: 'ˈfɑːkstrɑːt', phoneticUk: 'ˈfɒkstrɒt', meaningZh: '狐步舞', pos: 'n.' },
  ];

  it('lists the day words in first_heard_at/id order, scopes to the user, and uses the primary session today', async () => {
    const today = todayFor('Asia/Shanghai', new Date());
    const bank = await seedBank('core', '核心词库', 'desc', SAMPLE_WORDS);
    const alice = await seedUser('alice');
    const bob = await seedUser('bob');
    const ids = bank.wordIds;
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[0]!, status: 'learning', learnedOn: today, firstHeardAt: '2026-03-01T05:00:00.000Z' });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[1]!, status: 'learned', learnedOn: today, firstHeardAt: '2026-03-01T03:00:00.000Z', learnedAt: '2026-03-01T06:00:00.000Z' });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[2]!, status: 'learned', learnedOn: '2020-01-01', firstHeardAt: '2020-01-01T04:00:00.000Z', learnedAt: '2020-01-01T04:10:00.000Z' });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[3]!, status: 'known' });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[4]!, status: 'learning', learnedOn: today, firstHeardAt: '2026-03-01T03:00:00.000Z' });
    await seedUserWord({ userId: alice.userId, bankId: bank.bankId, wordId: ids[5]!, status: 'learned', learnedOn: '2020-01-02', firstHeardAt: '2020-01-02T04:00:00.000Z', learnedAt: '2020-01-02T04:10:00.000Z' });
    await seedUserWord({ userId: bob.userId, bankId: bank.bankId, wordId: ids[2]!, status: 'learned', learnedOn: today, firstHeardAt: '2026-03-01T04:00:00.000Z', learnedAt: '2026-03-01T05:00:00.000Z' });

    const todayRes = await request(`/api/print/daily?bankId=${bank.bankId}&date=${today}`, { cookie: alice.cookie });
    expect(todayRes.status).toBe(200);
    const todayBody = await todayRes.json() as any;
    expect(todayBody.bank).toEqual({
      id: bank.bankId, slug: 'core', title: '核心词库', description: 'desc', wordCount: 6,
      kind: 'official', ownerUserId: null, version: null,
    });
    expect(todayBody.date).toBe(today);
    expect(todayBody.count).toBe(3);
    expect(todayBody.words.map((word: { id: number }) => word.id)).toEqual([ids[1], ids[4], ids[0]]);
    expect(todayBody.words[0]).toEqual({
      id: ids[1], headword: 'bravo', phoneticUs: 'ˈbrɑːvoʊ', phoneticUk: 'ˈbrɑːvəʊ', meaningZh: '好极了', pos: 'adj.',
    });
    // today reads use writeDb()/primary: the response carries the D1 bookmark header
    expect(todayRes.headers.get('x-ee-d1-bookmark')).toBeTruthy();

    // historical dates use the read session and do not emit a write bookmark
    const otherDay = await request(`/api/print/daily?bankId=${bank.bankId}&date=2020-01-01`, { cookie: alice.cookie });
    expect(otherDay.status).toBe(200);
    const otherBody = await otherDay.json() as any;
    expect(otherBody.count).toBe(1);
    expect(otherBody.words.map((word: { id: number }) => word.id)).toEqual([ids[2]]);
    expect(otherDay.headers.get('x-ee-d1-bookmark')).toBeNull();

    const bobRes = await request(`/api/print/daily?bankId=${bank.bankId}&date=${today}`, { cookie: bob.cookie });
    const bobBody = await bobRes.json() as any;
    expect(bobBody.count).toBe(1);
    expect(bobBody.words.map((word: { id: number }) => word.id)).toEqual([ids[2]]);

    const anon = await request(`/api/print/daily?bankId=${bank.bankId}&date=${today}`);
    expect(anon.status).toBe(401);
    expect((await anon.json() as any).error.code).toBe('UNAUTHENTICATED');
  });

  it('validates date/bank/ipa parameters on daily and pdf routes', async () => {
    const bank = await seedBank('core', '核心词库', 'desc', SAMPLE_WORDS.slice(0, 3));
    const user = await seedUser('alice');
    for (const query of [
      `bankId=${bank.bankId}&date=2026-3-1`,
      `bankId=${bank.bankId}&date=2026-02-30`,
      `bankId=${bank.bankId}`,
      'date=2026-03-01',
      'bankId=abc&date=2026-03-01',
      `bankId=${bank.bankId}&date=2026-03-01&ipa=2`,
    ]) {
      const daily = await request(`/api/print/daily?${query}`, { cookie: user.cookie });
      expect(daily.status).toBe(400);
      expect((await daily.json() as any).error.code).toBe('VALIDATION_ERROR');
    }
    const pdfInvalid = await request(`/api/print/pdf?bankId=${bank.bankId}&date=2026-3-1`, { cookie: user.cookie });
    expect(pdfInvalid.status).toBe(400);
    expect((await pdfInvalid.json() as any).error.code).toBe('VALIDATION_ERROR');

    const missingBank = await request('/api/print/daily?bankId=99999&date=2026-03-01', { cookie: user.cookie });
    expect(missingBank.status).toBe(404);
    expect((await missingBank.json() as any).error.code).toBe('BANK_NOT_FOUND');

    const anonPdf = await request(`/api/print/pdf?bankId=${bank.bankId}&date=2026-03-01`);
    expect(anonPdf.status).toBe(401);
  });

  it('caches historical PDFs in R2 by user+date+bank+IPA+version and reuses them without Browser Run', async () => {
    const user = await seedUser('alice');
    const bank = await seedBank('core', '核心词库', 'desc', [
      { headword: 'apple', phoneticUs: 'ˈæpl', phoneticUk: 'ˈæpl', meaningZh: '苹果', pos: 'n' },
      { headword: 'bravo', phoneticUs: 'ˈbrɑːvoʊ', phoneticUk: 'ˈbrɑːvəʊ', meaningZh: '好极了', pos: 'adj.' },
    ]);
    await seedUserWord({ userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, status: 'learned', learnedOn: '2020-01-01', firstHeardAt: '2020-01-01T04:00:00.000Z' });
    await seedUserWord({ userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[1]!, status: 'learning', learnedOn: '2020-01-01', firstHeardAt: '2020-01-01T03:00:00.000Z' });
    const fake = makeFakeBrowser();
    installBrowser(fake);

    const first = await request(`/api/print/pdf?bankId=${bank.bankId}&date=2020-01-01&ipa=1`, { cookie: user.cookie });
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('application/pdf');
    expect(first.headers.get('content-disposition')).toBe('attachment; filename="words-2020-01-01.pdf"');
    expect(first.headers.get('content-length')).toBe(String(MIN_PDF_BYTES.length));
    expect(Array.from(new Uint8Array(await first.arrayBuffer()))).toEqual(Array.from(MIN_PDF_BYTES));
    expect(fake.calls).toHaveLength(1);
    const html = fake.calls[0]!.options.html as string;
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('核心词库');
    expect(html).toContain('apple');
    expect(html).toContain('苹果');
    expect(html).toContain('class="ipa"');

    const listed = await env.STORAGE.list({ prefix: `pdf/v1/${user.userId}/2020-01-01/${bank.bankId}/ipa-` });
    expect(listed.objects).toHaveLength(1);
    const cacheKey = listed.objects[0]!.key;
    expect(cacheKey).toMatch(new RegExp(`^pdf/v1/${user.userId}/2020-01-01/${bank.bankId}/ipa-[a-f0-9]{16}\\.pdf$`));
    const cached = await readR2Bytes(cacheKey);
    expect(cached).not.toBeNull();
    expect(Array.from(cached!)).toEqual(Array.from(MIN_PDF_BYTES));

    // second identical request hits R2 and does not call Browser Run
    const second = await request(`/api/print/pdf?bankId=${bank.bankId}&date=2020-01-01&ipa=1`, { cookie: user.cookie });
    expect(second.status).toBe(200);
    expect(Array.from(new Uint8Array(await second.arrayBuffer()))).toEqual(Array.from(MIN_PDF_BYTES));
    expect(fake.calls).toHaveLength(1);

    // IPA flag is part of the cache key: ipa=0 renders separately and omits IPA
    const noIpa = await request(`/api/print/pdf?bankId=${bank.bankId}&date=2020-01-01`, { cookie: user.cookie });
    expect(noIpa.status).toBe(200);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]!.options.html).not.toContain('class="ipa"');
    const noIpaListed = await env.STORAGE.list({ prefix: `pdf/v1/${user.userId}/2020-01-01/${bank.bankId}/noipa-` });
    expect(noIpaListed.objects).toHaveLength(1);
    expect(await readR2Bytes(noIpaListed.objects[0]!.key)).not.toBeNull();
  });

  it('does not persist today\'s PDF and re-renders it on every request', async () => {
    const today = todayFor('Asia/Shanghai', new Date());
    const user = await seedUser('alice');
    const bank = await seedBank('core', '核心词库', 'desc', [
      { headword: 'apple', phoneticUs: 'ˈæpl', phoneticUk: 'ˈæpl', meaningZh: '苹果', pos: 'n' },
    ]);
    await seedUserWord({ userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, status: 'learned', learnedOn: today, firstHeardAt: `${today}T04:00:00.000Z` });
    const fake = makeFakeBrowser();
    installBrowser(fake);

    const first = await request(`/api/print/pdf?bankId=${bank.bankId}&date=${today}&ipa=1`, { cookie: user.cookie });
    expect(first.status).toBe(200);
    expect(Array.from(new Uint8Array(await first.arrayBuffer()))).toEqual(Array.from(MIN_PDF_BYTES));
    expect(fake.calls).toHaveLength(1);
    expect(await listR2Keys('pdf/')).toEqual([]);

    const second = await request(`/api/print/pdf?bankId=${bank.bankId}&date=${today}&ipa=1`, { cookie: user.cookie });
    expect(second.status).toBe(200);
    expect(fake.calls).toHaveLength(2);
    expect(await listR2Keys('pdf/')).toEqual([]);
  });

  it('returns 409 NO_WORDS_TO_PRINT before calling Browser Run', async () => {
    const user = await seedUser('alice');
    const bank = await seedBank('core', '核心词库', 'desc', SAMPLE_WORDS.slice(0, 3));
    const fake = makeFakeBrowser(() => { throw new Error('Browser must not be called when there are no words'); });
    installBrowser(fake);

    const res = await request(`/api/print/pdf?bankId=${bank.bankId}&date=2020-01-01&ipa=1`, { cookie: user.cookie });
    expect(res.status).toBe(409);
    expect((await res.json() as any).error.code).toBe('NO_WORDS_TO_PRINT');
    expect(fake.calls).toHaveLength(0);
  });

  it('returns 503 PDF_UNAVAILABLE when Browser Run is missing or fails, without writing cache', async () => {
    const user = await seedUser('alice');
    const bank = await seedBank('core', '核心词库', 'desc', [
      { headword: 'apple', phoneticUs: 'ˈæpl', phoneticUk: 'ˈæpl', meaningZh: '苹果', pos: 'n' },
    ]);
    await seedUserWord({ userId: user.userId, bankId: bank.bankId, wordId: bank.wordIds[0]!, status: 'learned', learnedOn: '2020-01-01', firstHeardAt: '2020-01-01T04:00:00.000Z' });
    const url = `/api/print/pdf?bankId=${bank.bankId}&date=2020-01-01&ipa=1`;

    // missing BROWSER binding
    installBrowser(undefined);
    const missing = await request(url, { cookie: user.cookie });
    expect(missing.status).toBe(503);
    expect((await missing.json() as any).error.code).toBe('PDF_UNAVAILABLE');
    expect(await listR2Keys('pdf/')).toEqual([]);

    // Browser Run error response
    installBrowser(makeFakeBrowser(() => new Response(JSON.stringify({ error: 'quota' }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    })));
    const errored = await request(url, { cookie: user.cookie });
    expect(errored.status).toBe(503);
    expect((await errored.json() as any).error.code).toBe('PDF_UNAVAILABLE');
    expect(await listR2Keys('pdf/')).toEqual([]);

    // Browser Run throws
    installBrowser(makeFakeBrowser(() => { throw new Error('browser exploded'); }));
    const thrown = await request(url, { cookie: user.cookie });
    expect(thrown.status).toBe(503);
    expect((await thrown.json() as any).error.code).toBe('PDF_UNAVAILABLE');
    expect(await listR2Keys('pdf/')).toEqual([]);

    // 200 body that is not a PDF
    installBrowser(makeFakeBrowser(() => new Response('not a pdf', { status: 200 })));
    const bad = await request(url, { cookie: user.cookie });
    expect(bad.status).toBe(503);
    expect((await bad.json() as any).error.code).toBe('PDF_UNAVAILABLE');
    expect(await listR2Keys('pdf/')).toEqual([]);
  });
});
