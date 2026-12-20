import { describe, expect, it } from 'vitest';
import { buildDailyPdfHtml, buildExternalFontFaces } from '../src/pdf/render.ts';

describe('PDF public fonts', () => {
  it('injects versioned Noto SC and DejaVu font faces when a base URL is provided', () => {
    const html = buildDailyPdfHtml({
      bankTitle: '测试词库',
      date: '2026-12-19',
      includeIpa: true,
      fontBaseUrl: 'https://easy-english.example.workers.dev/pdf-fonts',
      words: [{ headword: 'apple', phoneticUs: 'ˈæpl', phoneticUk: 'ˈæpl', meaningZh: '苹果', pos: 'n' }],
    });
    expect(html).toContain("@font-face { font-family: 'PDF Noto Sans SC'; src: url('https://easy-english.example.workers.dev/pdf-fonts/noto-sans-sc-sc-400-v1.woff2') format('woff2'); font-weight: 400;");
    expect(html).toContain("@font-face { font-family: 'PDF Noto Sans SC'; src: url('https://easy-english.example.workers.dev/pdf-fonts/noto-sans-sc-sc-700-v1.woff2') format('woff2'); font-weight: 700;");
    expect(html).toContain("@font-face { font-family: 'PDF DejaVu Sans'; src: url('https://easy-english.example.workers.dev/pdf-fonts/DejaVuSans-v1.ttf') format('truetype');");
    expect(html).toContain("'PDF Noto Sans SC', 'Noto Sans CJK SC', 'Noto Sans'");
    expect(html).toContain("'PDF DejaVu Sans', 'DejaVu Sans'");
    expect(html).toContain('src: url(data:font/ttf;base64,');
  });

  it('omits external font faces without a public base URL and rejects unsafe schemes', () => {
    const noBase = buildDailyPdfHtml({
      bankTitle: 'T', date: '2026-12-19', includeIpa: false,
      words: [{ headword: 'apple', phoneticUs: null, phoneticUk: null, meaningZh: '苹果', pos: null }],
    });
    expect(noBase).not.toContain("'PDF Noto Sans SC'");
    expect(buildExternalFontFaces('data:text/plain;base64,SGk=')).toBe('');
    expect(buildExternalFontFaces('javascript:alert(1)')).toBe('');
  });
});
