import { describe, expect, it } from 'vitest';
import * as cheerio from 'cheerio';
import { chromium } from 'playwright-core';
import {
  GROUPS_PER_ROW,
  GROUPS_PER_PAGE,
  GROUP_ROWS_PER_PAGE,
  WORDS_PER_GROUP,
  WORDS_PER_PAGE,
  buildDailyPdfHtml,
  formatIpa,
  paginateWords,
  renderDailyPdf,
  resolveChromiumExecutable,
  type DailyPdfInput,
} from '../../src/pdf/render.ts';
import { inspectPdf, normalizePdfText } from './helpers/pdf-inspect.ts';

const HEADWORDS = [
  'apple',
  'abandon',
  'although',
  'breathe',
  'candidate',
  'delicious',
  'effort',
  'framework',
  'generation',
  'harbour',
  'identity',
  'journey',
  'kitchen',
  'language',
  'mountain',
  'neighbour',
  'ordinary',
  'pleasure',
  'quality',
  'reliable',
  'strength',
  'treasure',
  'umbrella',
  'village',
  'weather',
  'zebra',
  'zoo',
];

const MEANINGS = [
  '苹果；苹果树',
  '放任；狂热；遗弃；放弃',
  '尽管；虽然；但是；然而',
  '呼吸；吸入',
  '候选人；应试者',
  '美味的；可口的',
  '努力；成就',
  '框架；结构',
  '一代；产生',
  '海港；避难所',
  '身份；特征',
  '旅行；行程',
  '厨房',
  '语言',
  '山；山脉',
  '邻居',
  '普通的；平常的',
  '愉快；快乐',
  '质量；品质',
  '可靠的',
  '力量；力气',
  '财宝；珍宝',
  '雨伞',
  '村庄',
  '天气',
  '斑马',
  '动物园',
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
    let pos: string | null = ['n', 'v', 'adj', 'adv', 'conj'][index % 5];
    if (index === 0) pos = 'n';
    if (index === 2) pos = 'conj';
    if (index === 6) pos = null;
    return { headword, phoneticUs, phoneticUk, meaningZh: MEANINGS[index], pos };
  });
}

/** Generate a longer list with unique headwords for multi-page tests. */
function makeManyWords(count: number): DailyPdfInput['words'] {
  const base = makeWords();
  return Array.from({ length: count }, (_unused, index) => {
    const source = base[index % base.length]!;
    return index < base.length
      ? { ...source }
      : { ...source, headword: `${source.headword}-${index}` };
  });
}

const SAMPLE_INPUT: DailyPdfInput = {
  bankTitle: '高考必备词汇（图片记忆）',
  date: '2026-12-16',
  includeIpa: true,
  words: makeWords(),
};

describe('PDF page grid helpers', () => {
  it('exposes the 2-column x 8-row (16 groups / 80 words) A4 grid constants', () => {
    expect(WORDS_PER_GROUP).toBe(5);
    expect(GROUPS_PER_ROW).toBe(2);
    expect(GROUP_ROWS_PER_PAGE).toBe(8);
    expect(GROUPS_PER_PAGE).toBe(16);
    expect(WORDS_PER_PAGE).toBe(80);
  });

  it('paginates words into pages of up to 16 groups x 5 words preserving input order', () => {
    expect(paginateWords([])).toEqual([[]]);
    const words25 = makeWords().slice(0, 25);
    const onePage = paginateWords(words25);
    expect(onePage).toHaveLength(1);
    expect(onePage[0]).toHaveLength(5);
    expect(onePage[0].map((g) => g.length)).toEqual([5, 5, 5, 5, 5]);
    expect(onePage[0][0].map((w) => w.headword)).toEqual(HEADWORDS.slice(0, 5));
    expect(onePage[0][4].map((w) => w.headword)).toEqual(HEADWORDS.slice(20, 25));

    const words27 = makeWords();
    const pages27 = paginateWords(words27);
    expect(pages27).toHaveLength(1);
    expect(pages27[0]).toHaveLength(6);
    expect(pages27[0][5]!.map((w) => w.headword)).toEqual(['zebra', 'zoo']);

    const words127 = makeManyWords(127);
    const pages127 = paginateWords(words127);
    expect(pages127).toHaveLength(2);
    expect(pages127[0]).toHaveLength(16);
    expect(pages127[0][15]!.map((w) => w.headword)).toEqual(
      words127.slice(75, 80).map((w) => w.headword),
    );
    // 127 - 80 = 47 words on page 2 -> 9 full groups + one group with 2 words.
    expect(pages127[1]).toHaveLength(10);
    expect(pages127[1][0]!.map((w) => w.headword)).toEqual(
      words127.slice(80, 85).map((w) => w.headword),
    );
    expect(pages127[1][9]!.map((w) => w.headword)).toEqual(
      words127.slice(125, 127).map((w) => w.headword),
    );
  });

  it('formats a single IPA line for the chosen accent (UK by default)', () => {
    expect(formatIpa('ˈæpl', 'ˈæpl', false)).toBe('');
    expect(formatIpa('ˈæpl', 'ˈæpl', true)).toBe('UK /ˈæpl/');
    expect(formatIpa('ˈæpl', 'ˈæpl', true, 'us')).toBe('US /ˈæpl/');
    expect(formatIpa("ə'bændən", "ə'bænd(ə)n", true)).toBe("UK /ə'bænd(ə)n/");
    expect(formatIpa("ə'bændən", "ə'bænd(ə)n", true, 'uk')).toBe("UK /ə'bænd(ə)n/");
    expect(formatIpa("ə'bændən", "ə'bænd(ə)n", true, 'us')).toBe("US /ə'bændən/");
    // The chosen accent is missing -> fall back to the other one and label it.
    expect(formatIpa('ˈæpl', null, true)).toBe('US /ˈæpl/');
    expect(formatIpa('ˈæpl', null, true, 'uk')).toBe('US /ˈæpl/');
    expect(formatIpa(null, 'briːð', true)).toBe('UK /briːð/');
    expect(formatIpa(null, 'briːð', true, 'us')).toBe('UK /briːð/');
    expect(formatIpa(null, null, true)).toBe('');
    expect(formatIpa(null, null, true, 'us')).toBe('');
    expect(formatIpa('/already/', null, true, 'us')).toBe('US /already/');
    expect(formatIpa('  /spaced/  ', null, true, 'us')).toBe('US /spaced/');
  });

  it('produces 2-column group tables with fixed 5 rows, enlarged type, headers, footers and ordered rows in HTML', () => {
    const html = buildDailyPdfHtml(SAMPLE_INPUT);
    const $ = cheerio.load(html);
    const pages = $('.page').toArray();
    expect(pages).toHaveLength(1);

    expect($(pages[0]).find('.group')).toHaveLength(6);
    expect($(pages[0]).find('.row')).toHaveLength(30);
    expect($(pages[0]).find('.row:not(.row--blank)')).toHaveLength(27);
    expect($(pages[0]).find('.row--blank')).toHaveLength(3);
    expect($(pages[0]).find('.group-no')).toHaveLength(0);

    const allHeadwords = $(pages[0])
      .find('.row:not(.row--blank) .hw')
      .map((_i, el) => $(el).text())
      .get();
    expect(allHeadwords).toEqual(HEADWORDS);

    const firstGroupHeadwords = $(pages[0])
      .find('.group')
      .first()
      .find('.row .hw')
      .map((_i, el) => $(el).text())
      .get();
    expect(firstGroupHeadwords).toEqual(HEADWORDS.slice(0, 5));

    expect($(pages[0]).find('.bank-title').text()).toBe('高考必备词汇（图片记忆）');
    expect($(pages[0]).find('.date').text()).toBe('2026-12-16');
    expect($(pages[0]).find('.page-label').text()).toBe('第 1 / 1 页');
    expect($(pages[0]).find('.footer-right').text()).toBe('1 / 1');

    const firstRow = $(pages[0]).find('.row').first();
    expect(firstRow.find('.ipa').text()).toBe('UK /ˈæpl/');
    expect(firstRow.find('.pos').text()).toBe('n');
    expect(firstRow.find('.zh').text()).toBe('n 苹果；苹果树');
    const secondRow = $(pages[0]).find('.row').eq(1);
    expect(secondRow.find('.ipa').text()).toBe("UK /ə'bænd(ə)n/");
    const thirdRow = $(pages[0]).find('.row').eq(2);
    expect(thirdRow.find('.ipa').text()).toBe('US /ˈwɜːd/');
    // Default UK output never prints both accents side by side.
    expect(html).not.toContain("· UK");
    expect(html).not.toContain("US /ə'bændən/");
    const seventhRow = $(pages[0]).find('.row').eq(6);
    expect(seventhRow.find('.pos')).toHaveLength(0);
    expect(seventhRow.find('.zh').text()).toBe('努力；成就');

    // grid CSS + two-line clamp + pure black/white thin line styling, no yellow
    expect(html).toContain('grid-template-columns: repeat(2, minmax(0, 1fr))');
    expect(html).not.toContain('repeat(3, minmax(0, 1fr))');
    expect(html).toContain('grid-auto-rows: 31.9mm');
    // wider cards carry larger English / IPA / pos / Chinese type than the 3-column layout
    expect(html).toContain('font-size: 9.5pt');
    expect(html).toContain('font-size: 6.3pt');
    expect(html).toContain('font-size: 7.8pt');
    expect(html).toContain('font-size: 7pt');
    expect(html).toContain('-webkit-line-clamp: 2');
    expect(html.toLowerCase()).not.toContain('yellow');
    const colors = new Set(
      (html.match(/#[0-9a-fA-F]{3,8}/g) ?? []).map((c) => c.toLowerCase()),
    );
    for (const color of colors) {
      expect(['#fff', '#ffffff', '#000', '#000000']).toContain(color);
    }
    expect(html).not.toContain('rgb(');
    expect(html).toContain('@page { size: A4 portrait; margin: 0; }');
  });

  it('prints only the selected accent and labels the fallback accent', () => {
    const usHtml = buildDailyPdfHtml({ ...SAMPLE_INPUT, accent: 'us' });
    const us$ = cheerio.load(usHtml);
    const usIpas = us$('.row:not(.row--blank) .ipa')
      .map((_i, el) => us$(el).text())
      .get();
    expect(usIpas).toHaveLength(HEADWORDS.length);
    expect(usIpas.slice(0, 4)).toEqual([
      'US /ˈæpl/',
      "US /ə'bændən/",
      'US /ˈwɜːd/',
      'US /ˈwɜːd/',
    ]);
    expect(usIpas.slice(4).every((text) => text === 'US /ˈwɜːd/')).toBe(true);
    expect(usIpas.every((text) => !text.includes('·'))).toBe(true);
    expect(usHtml).not.toContain("UK /ə'bænd(ə)n/");

    const ukHtml = buildDailyPdfHtml({ ...SAMPLE_INPUT, accent: 'uk' });
    const uk$ = cheerio.load(ukHtml);
    const ukIpas = uk$('.row:not(.row--blank) .ipa')
      .map((_i, el) => uk$(el).text())
      .get();
    expect(ukIpas.slice(0, 4)).toEqual([
      'UK /ˈæpl/',
      "UK /ə'bænd(ə)n/",
      'US /ˈwɜːd/',
      'UK /briːð/',
    ]);
    // Word index 2 has no UK pronunciation: the US fallback is labelled US.
    expect(ukIpas).toHaveLength(HEADWORDS.length);
    expect(ukIpas.every((text) => !text.includes('·'))).toBe(true);
    expect(ukHtml).not.toContain("US /ə'bændən/");
    expect(ukHtml).not.toContain("UK /ˈwɜːd/");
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
    const $ = cheerio.load(html);
    expect($('.ipa')).toHaveLength(0);
    expect($('.bank-title').text()).toBe('<b>Bank</b>');
    expect($('.hw').text()).toBe('a<b>&"c"');
    expect($('.meaning').text()).toBe('<script>alert(1)</script>');
  });

  it('fits a full 80-word page with long headwords and two-line entries without clipping or overflow', async () => {
    const executablePath = resolveChromiumExecutable();
    expect(executablePath).toBeTruthy();
    const longWords: DailyPdfInput['words'] = [
      {
        headword: 'straightforward',
        phoneticUs: ",stret'fɔrwɚd",
        phoneticUk: "streɪt'fɔːwəd",
        meaningZh: '简单的；坦率的；明确的；径直的；直截了当地；坦率地',
        pos: 'adj/adv',
      },
      {
        headword: 'internationalization',
        phoneticUs: 'ˌɪntəˌnæʃnəlaɪˈzeɪʃn',
        phoneticUk: 'ˌɪntəˌnæʃnəlaɪˈzeɪʃn',
        meaningZh: '国际化',
        pos: 'n',
      },
      {
        headword: 'electroencephalogram',
        phoneticUs: 'ɪˌlektroʊɪnˈsefələɡræm',
        phoneticUk: 'ɪˌlektrəʊɪnˈsefələɡræm',
        meaningZh: '脑电图；脑动电流图',
        pos: 'n',
      },
    ];
    const words: DailyPdfInput['words'] = Array.from({ length: WORDS_PER_PAGE }, (_unused, index) => {
      if (index < longWords.length) return longWords[index]!;
      const base = SAMPLE_INPUT.words[index % 27]!;
      return { ...base, headword: index < 27 ? base.headword : `${base.headword}-${index}` };
    });
    const html = buildDailyPdfHtml({ ...SAMPLE_INPUT, words });
    const browser = await chromium.launch({ executablePath: executablePath!, headless: true, args: ['--no-sandbox', '--disable-gpu'] });
    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'load' });
      await page.evaluate(() => document.fonts.ready.then(() => true));
      const metrics = await page.evaluate(`(() => {
        const qa = (selector) => Array.from(document.querySelectorAll(selector));
        return {
          pages: qa('.page').map((el) => ({ overflow: el.scrollHeight > el.clientHeight + 1, h: el.clientHeight })),
          groups: qa('.groups').map((el) => el.scrollHeight > el.clientHeight + 1),
          rows: qa('.row:not(.row--blank)').map((el) => el.scrollHeight > el.clientHeight + 1),
          hwClipped: qa('.hw').filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent),
          enClipped: qa('.en').filter((el) => el.scrollHeight > el.clientHeight + 1).length
        };
      })()`) as {
        pages: Array<{ overflow: boolean; h: number }>;
        groups: boolean[];
        rows: boolean[];
        hwClipped: string[];
        enClipped: number;
      };
      expect(metrics.pages).toHaveLength(1);
      expect(metrics.pages[0]!.overflow).toBe(false);
      expect(metrics.groups).toEqual([false]);
      expect(metrics.rows.every((overflow) => !overflow)).toBe(true);
      expect(metrics.hwClipped).toEqual([]);
      expect(metrics.enClipped).toBe(0);
      const text = await page.evaluate(() => document.body.textContent ?? '');
      for (const word of longWords) expect(text).toContain(word.headword);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

describe('renderDailyPdf (Chromium)', () => {
  it(
    'renders an A4 portrait PDF with 2-column group tables, carries 80 words per page to page 2, and embeds text',
    async () => {
      const input = { ...SAMPLE_INPUT, words: makeManyWords(127) };
      const pdf = await renderDailyPdf(input);
      expect(Buffer.isBuffer(pdf)).toBe(true);
      expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(pdf.length).toBeGreaterThan(10_000);

      const info = inspectPdf(pdf);
      expect(info.header.startsWith('%PDF-')).toBe(true);
      expect(info.pageCount).toBe(2);
      expect(info.declaredPageCount).toBe(2);
      for (const size of info.pageSizes) {
        // A4 portrait: 210mm x 297mm -> ~595pt x ~842pt
        expect(size.width).toBeGreaterThan(590);
        expect(size.width).toBeLessThan(600);
        expect(size.height).toBeGreaterThan(835);
        expect(size.height).toBeLessThan(850);
        expect(size.height).toBeGreaterThan(size.width);
      }

      const page1 = normalizePdfText(info.pages[0]);
      const page2 = normalizePdfText(info.pages[1]);

      // header: bank title, date, page label; footer page number
      expect(page1).toContain('高考必备词汇');
      expect(page1).toContain('图片记忆');
      expect(page1).toContain('2026-12-16');
      expect(page1.replace(/\s+/g, '')).toContain('第1/2页');
      expect(page2.replace(/\s+/g, '')).toContain('第2/2页');
      expect(page1).toContain('1 / 2');
      expect(page2).toContain('2 / 2');

      // page 1 contains the first 80 words; page 2 carries the remaining 47
      for (const headword of input.words.slice(0, 27)) {
        expect(page1).toContain(headword.headword);
      }
      // index 79 (last word on page 1) -> base word 79 % 27 = 25 (zebra); index 80 -> 26 (zoo).
      expect(page1).toContain('zebra-79');
      expect(page1).not.toContain('zoo-80');
      const page2Headwords = input.words.slice(80).map((word) => word.headword);
      expect(page2Headwords.slice(0, 5)).toEqual(['zoo-80', 'apple-81', 'abandon-82', 'although-83', 'breathe-84']);
      expect(page2Headwords).toHaveLength(47);
      for (const headword of page2Headwords) {
        expect(page2).toContain(headword);
        expect(page1).not.toContain(headword);
      }
      expect(page2).toContain('quality-126');

      // Chinese meanings and IPA (small font) are embedded and readable
      expect(page1).toContain('苹果');
      expect(page1).toContain('苹果树');
      expect(page1).toContain('ˈæpl');
      expect(page2).toContain('质量');

      // Saira + Noto CJK SC + DejaVu Sans are embedded as subset fonts
      const raw = pdf.toString('latin1');
      expect(raw).toContain('Saira');
      expect(raw).toContain('Noto Sans CJK SC');
      expect(raw).toContain('DejaVuSans');
    },
    180_000,
  );

  it(
    'renders a single page for 25 words and omits IPA when includeIpa is false',
    async () => {
      const input: DailyPdfInput = {
        ...SAMPLE_INPUT,
        includeIpa: false,
        words: makeWords().slice(0, 25),
      };
      const pdf = await renderDailyPdf(input);
      expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      const info = inspectPdf(pdf);
      expect(info.pageCount).toBe(1);
      expect(info.declaredPageCount).toBe(1);
      const text = normalizePdfText(info.pages[0]);
      expect(text).toContain('apple');
      expect(text).toContain('weather');
      expect(text).toContain('苹果');
      expect(text).not.toContain('ˈæpl');
      expect(text).not.toContain('US /');
      expect(text.replace(/\s+/g, '')).toContain('第1/1页');
      expect(text).toContain('1 / 1');
      expect(text).not.toContain('zebra');
    },
    180_000,
  );

  it(
    'renders only the selected accent (default UK; US on request) into PDF text',
    async () => {
      const words = makeWords().slice(0, 4);
      const ukPdf = await renderDailyPdf({ ...SAMPLE_INPUT, words });
      const ukText = normalizePdfText(inspectPdf(ukPdf).pages[0]).replace(/\s+/g, ' ');
      expect(ukText).toContain("UK /ə'bænd(ə)n/");
      expect(ukText).not.toContain("US /ə'bændən/");
      expect(ukText).toContain('UK /ˈæpl/');
      // Word index 2 has no UK pronunciation: the fallback is labelled US.
      expect(ukText).toContain('US /ˈwɜːd/');

      const usPdf = await renderDailyPdf({ ...SAMPLE_INPUT, accent: 'us', words });
      const usText = normalizePdfText(inspectPdf(usPdf).pages[0]).replace(/\s+/g, ' ');
      expect(usText).toContain("US /ə'bændən/");
      expect(usText).not.toContain("UK /ə'bænd(ə)n/");
      expect(usText).toContain('US /ˈæpl/');
    },
    180_000,
  );
});
