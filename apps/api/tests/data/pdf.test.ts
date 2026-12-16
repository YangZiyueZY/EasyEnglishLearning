import { describe, expect, it } from 'vitest';
import * as cheerio from 'cheerio';
import {
  GROUPS_PER_PAGE,
  WORDS_PER_GROUP,
  WORDS_PER_PAGE,
  buildDailyPdfHtml,
  formatIpa,
  paginateWords,
  renderDailyPdf,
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

const SAMPLE_INPUT: DailyPdfInput = {
  bankTitle: '高考必备词汇（图片记忆）',
  date: '2026-12-16',
  includeIpa: true,
  words: makeWords(),
};

describe('PDF page grid helpers', () => {
  it('exposes the 5x5 A4 grid constants', () => {
    expect(WORDS_PER_GROUP).toBe(5);
    expect(GROUPS_PER_PAGE).toBe(5);
    expect(WORDS_PER_PAGE).toBe(25);
  });

  it('paginates words into pages of 5 groups x 5 words preserving input order', () => {
    expect(paginateWords([])).toEqual([[]]);
    const words25 = makeWords().slice(0, 25);
    const onePage = paginateWords(words25);
    expect(onePage).toHaveLength(1);
    expect(onePage[0]).toHaveLength(5);
    expect(onePage[0].map((g) => g.length)).toEqual([5, 5, 5, 5, 5]);
    expect(onePage[0][0].map((w) => w.headword)).toEqual(HEADWORDS.slice(0, 5));
    expect(onePage[0][4].map((w) => w.headword)).toEqual(HEADWORDS.slice(20, 25));

    const words26 = makeWords().slice(0, 26);
    const twoPages = paginateWords(words26);
    expect(twoPages).toHaveLength(2);
    expect(twoPages[0]).toHaveLength(5);
    expect(twoPages[1]).toHaveLength(1);
    expect(twoPages[1][0].map((w) => w.headword)).toEqual(['zebra']);

    const words27 = makeWords();
    const pages27 = paginateWords(words27);
    expect(pages27).toHaveLength(2);
    expect(pages27[1][0].map((w) => w.headword)).toEqual(['zebra', 'zoo']);
  });

  it('formats optional IPA lines', () => {
    expect(formatIpa('ˈæpl', 'ˈæpl', false)).toBe('');
    expect(formatIpa('ˈæpl', 'ˈæpl', true)).toBe('/ˈæpl/');
    expect(formatIpa("ə'bændən", "ə'bænd(ə)n", true)).toBe(
      "US /ə'bændən/ · UK /ə'bænd(ə)n/",
    );
    expect(formatIpa('ˈæpl', null, true)).toBe('US /ˈæpl/');
    expect(formatIpa(null, 'briːð', true)).toBe('UK /briːð/');
    expect(formatIpa(null, null, true)).toBe('');
    expect(formatIpa('/already/', null, true)).toBe('US /already/');
  });

  it('produces fixed 5-group pages with headers, footers and ordered rows in HTML', () => {
    const html = buildDailyPdfHtml(SAMPLE_INPUT);
    const $ = cheerio.load(html);
    const pages = $('.page').toArray();
    expect(pages).toHaveLength(2);

    expect($(pages[0]).find('.group')).toHaveLength(5);
    expect($(pages[0]).find('.row')).toHaveLength(25);
    expect($(pages[1]).find('.group')).toHaveLength(1);
    expect($(pages[1]).find('.row')).toHaveLength(2);

    const page1Headwords = $(pages[0])
      .find('.row .hw')
      .map((_i, el) => $(el).text())
      .get();
    expect(page1Headwords).toEqual(HEADWORDS.slice(0, 25));
    const page2Headwords = $(pages[1])
      .find('.row .hw')
      .map((_i, el) => $(el).text())
      .get();
    expect(page2Headwords).toEqual(['zebra', 'zoo']);

    const firstGroupHeadwords = $(pages[0])
      .find('.group')
      .first()
      .find('.row .hw')
      .map((_i, el) => $(el).text())
      .get();
    expect(firstGroupHeadwords).toEqual(HEADWORDS.slice(0, 5));

    expect($(pages[0]).find('.bank-title').text()).toBe('高考必备词汇（图片记忆）');
    expect($(pages[0]).find('.date').text()).toBe('2026-12-16');
    expect($(pages[0]).find('.page-label').text()).toBe('第 1 / 2 页');
    expect($(pages[0]).find('.footer-right').text()).toBe('1 / 2');
    expect($(pages[1]).find('.page-label').text()).toBe('第 2 / 2 页');
    expect($(pages[1]).find('.footer-right').text()).toBe('2 / 2');

    const firstRow = $(pages[0]).find('.row').first();
    expect(firstRow.find('.ipa').text()).toBe('/ˈæpl/');
    expect(firstRow.find('.pos').text()).toBe('n');
    expect(firstRow.find('.zh').text()).toBe('n 苹果；苹果树');
    const secondRow = $(pages[0]).find('.row').eq(1);
    expect(secondRow.find('.ipa').text()).toBe("US /ə'bændən/ · UK /ə'bænd(ə)n/");
    const seventhRow = $(pages[0]).find('.row').eq(6);
    expect(seventhRow.find('.pos')).toHaveLength(0);
    expect(seventhRow.find('.zh').text()).toBe('努力；成就');

    // two-line clamp + pure black/white thin line styling, no yellow
    expect(html).toContain('-webkit-line-clamp: 2');
    expect(html.toLowerCase()).not.toContain('yellow');
    const colors = new Set(
      (html.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).map((c) => c.toLowerCase()),
    );
    for (const color of colors) {
      expect(['#fff', '#ffffff', '#000', '#000000']).toContain(color);
    }
    expect(html).not.toContain('rgb(');
    expect(html).toContain('@page { size: A4 portrait; margin: 0; }');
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
});

describe('renderDailyPdf (Chromium)', () => {
  it(
    'renders an A4 portrait PDF with 5 groups on page 1, carries leftovers to page 2, and embeds text',
    async () => {
      const pdf = await renderDailyPdf(SAMPLE_INPUT);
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

      // page 1 contains exactly the first 25 words, page 2 the remaining 2
      for (const headword of HEADWORDS.slice(0, 25)) {
        expect(page1).toContain(headword);
      }
      expect(page1).not.toContain('zebra');
      expect(page1).not.toContain('zoo');
      expect(page2).toContain('zebra');
      expect(page2).toContain('zoo');
      expect(page2).not.toContain('apple');

      // Chinese meanings and IPA (small font) are embedded and readable
      expect(page1).toContain('苹果');
      expect(page1).toContain('苹果树');
      expect(page1).toContain('ˈæpl');
      expect(page2).toContain('斑马');
      expect(page2).toContain('动物园');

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
});
