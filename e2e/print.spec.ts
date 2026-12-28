import { test, expect, type APIRequestContext } from '@playwright/test';
import fs from 'node:fs';
import { inspectPdf } from '../apps/api/tests/data/helpers/pdf-inspect';

const SCREEN_DIR = process.env.E2E_SCREEN_DIR || '/tmp/qa-e2e-screens';
const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';
fs.mkdirSync(SCREEN_DIR, { recursive: true });
const HEADERS = { 'X-Requested-With': 'easily-english' };

function uniqueUser(prefix: string): string {
  return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
}

async function register(request: APIRequestContext, prefix: string): Promise<{ username: string; bankId: number }> {
  const username = uniqueUser(prefix);
  const res = await request.post('/api/auth/register', { headers: HEADERS, data: { username, password: 'password123' } });
  expect(res.ok()).toBeTruthy();
  const boot = await res.json();
  return { username, bankId: boot.banks[0].id as number };
}

/** Learn `count` words through the real API (at most 45 unknown per session), all answered known. */
async function learnWords(request: APIRequestContext, bankId: number, count: number): Promise<void> {
  let remaining = count;
  while (remaining > 0) {
    const batch = Math.min(45, remaining);
    const create = await request.post('/api/sessions', { headers: HEADERS, data: { kind: 'learn', bankId } });
    expect(create.ok()).toBeTruthy();
    const sessionId = (await create.json()).sessionId as number;
    const snapshot = await (await request.get('/api/sessions/' + sessionId)).json();
    const words = snapshot.screening.items.slice(0, batch) as Array<{ id: number }>;
    expect(words.length).toBe(batch);
    for (const w of words) {
      const res = await request.post('/api/sessions/' + sessionId + '/screen', { headers: HEADERS, data: { wordId: w.id, decision: 'unknown' } });
      expect(res.ok()).toBeTruthy();
    }
    expect((await request.post('/api/sessions/' + sessionId + '/start-recognize', { headers: HEADERS, data: {} })).ok()).toBeTruthy();
    for (const w of words) {
      const res = await request.post('/api/sessions/' + sessionId + '/heard', { headers: HEADERS, data: { wordId: w.id } });
      expect(res.ok()).toBeTruthy();
    }
    expect((await request.post('/api/sessions/' + sessionId + '/start-test', { headers: HEADERS, data: {} })).ok()).toBeTruthy();
    for (const w of words) {
      const res = await request.post('/api/sessions/' + sessionId + '/answer', { headers: HEADERS, data: { wordId: w.id, result: 'known' } });
      expect(res.ok()).toBeTruthy();
    }
    const done = await request.post('/api/sessions/' + sessionId + '/complete', { headers: HEADERS, data: {} });
    expect(done.ok()).toBeTruthy();
    const body = await done.json();
    expect(body.report?.kind).toBe('learn_test');
    remaining -= batch;
  }
}

type DailyWord = { headword: string; meaningZh: string; phoneticUs: string | null; phoneticUk: string | null };

/** Mirror the backend/preview IPA text: selected accent only, fallback labelled. */
function expectedIpa(word: DailyWord, accent: 'uk' | 'us'): string {
  const clean = (v: string | null) => (v ?? '').replace(/\s+/g, ' ').trim();
  const wrap = (v: string) => (v.startsWith('/') && v.endsWith('/') && v.length > 1 ? v : '/' + v + '/');
  const us = clean(word.phoneticUs);
  const uk = clean(word.phoneticUk);
  if (accent === 'us') return us ? 'US ' + wrap(us) : uk ? 'UK ' + wrap(uk) : '';
  return uk ? 'UK ' + wrap(uk) : us ? 'US ' + wrap(us) : '';
}

async function expectTwoColumnGrid(page: import('@playwright/test').Page): Promise<void> {
  const cols = await page.locator('.print-groups').first().evaluate((el) => getComputedStyle(el).gridTemplateColumns);
  expect(cols.trim().split(/\s+/).length, '每行 2 组（grid-template-columns: ' + cols + '）').toBe(2);
  const rowCols = await page.locator('.print-row').first().evaluate((el) => getComputedStyle(el).gridTemplateColumns);
  expect(rowCols.trim().split(/\s+/).length, '组内每行 左英文/右中文 两列（' + rowCols + '）').toBe(2);
  const en = await page.locator('.print-row').first().locator('.print-row__en').boundingBox();
  const zh = await page.locator('.print-row').first().locator('.print-row__zh').boundingBox();
  expect(en && zh, '英中两列都存在').toBeTruthy();
  expect(zh!.x, '中文列在英文列右侧').toBeGreaterThan(en!.x + en!.width - 2);
}

test('7 个已学词：两列预览、IPA 开关、音标口音（默认英音/可切美音）、真实 PDF 导出（A4 单页）', async ({ request, browser }) => {
  const { bankId } = await register(request, 'e2e_pdf7');
  const home = await (await request.get('/api/banks/' + bankId + '/home')).json();
  await learnWords(request, bankId, 7);
  const state = await request.storageState();
  const daily = await (await request.get('/api/print/daily?bankId=' + bankId + '&date=' + home.today)).json();
  expect(daily.count).toBe(7);
  const words = daily.words as DailyWord[];

  // 非法 accent 被 400 拒绝；合法 accent 在 daily 上被接受（输出不变）。
  const badAccent = await request.get('/api/print/pdf?bankId=' + bankId + '&date=' + home.today + '&ipa=1&accent=au');
  expect(badAccent.status()).toBe(400);
  expect((await badAccent.json()).error.code).toBe('VALIDATION_ERROR');
  const badDailyAccent = await request.get('/api/print/daily?bankId=' + bankId + '&date=' + home.today + '&accent=au');
  expect(badDailyAccent.status()).toBe(400);
  const usDaily = await request.get('/api/print/daily?bankId=' + bankId + '&date=' + home.today + '&accent=us');
  expect(usDaily.ok()).toBeTruthy();
  expect((await usDaily.json()).count).toBe(7);

  const context = await browser.newContext({ storageState: state, baseURL: BASE, acceptDownloads: true, viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  await page.goto('/profile');
  await page.waitForSelector('.profile-stats');
  await expect(page.locator('.profile-stat--main strong')).toHaveText('7');

  await page.goto('/print?date=' + encodeURIComponent(home.today) + '&ipa=1');
  await page.waitForSelector('.print-sheet');
  await expect(page.locator('.print-sheet')).toHaveCount(1);
  await expect(page.locator('.print-group')).toHaveCount(2);
  await expect(page.locator('.print-row:not(.print-row--blank)')).toHaveCount(7);
  await expect(page.locator('.print-ipa').first()).toBeVisible();
  await expect(page.getByText('1 页，共 7 个单词')).toBeVisible();
  await expect(page.locator('.print-controls__summary strong').nth(0)).toHaveText('7');
  await expect(page.locator('.print-controls__summary strong').nth(1)).toHaveText('1');
  await expectTwoColumnGrid(page);

  // 默认英音：URL 补写 accent=uk，预览只渲染 UK（缺失时回退并标注实际口音）。
  await expect(page).toHaveURL(/accent=uk/);
  await expect(page.locator('.print-accent input[value="uk"]')).toBeChecked();
  await expect(page.getByText('含音标 · 英音')).toBeVisible();
  const ukIpas = words.map((w) => expectedIpa(w, 'uk')).filter(Boolean);
  expect(ukIpas.length).toBeGreaterThan(0);
  await expect(page.locator('.print-ipa')).toHaveText(ukIpas);

  // 关掉 IPA：音标消失、口音选择禁用但不丢值；再打开恢复。
  const ipaCheckbox = page.locator('.print-controls input[type=checkbox]');
  await ipaCheckbox.uncheck();
  await expect(page.locator('.print-ipa')).toHaveCount(0);
  await expect(page).toHaveURL(/ipa=0/);
  await expect(page.locator('.print-accent input[value="uk"]')).toBeDisabled();
  await expect(page.locator('.print-accent input[value="us"]')).toBeDisabled();
  await expect(page.locator('.print-accent input[value="uk"]')).toBeChecked();
  await ipaCheckbox.check();
  await expect(page.locator('.print-ipa').first()).toBeVisible();
  await expect(page).toHaveURL(/ipa=1/);
  await expect(page.locator('.print-accent input[value="uk"]')).toBeChecked();

  // 切到美音：URL 记录 accent=us，预览与导出都只显示 US。
  await page.locator('.print-accent input[value="us"]').check();
  await expect(page).toHaveURL(/accent=us/);
  await expect(page.getByText('含音标 · 美音')).toBeVisible();
  const usIpas = words.map((w) => expectedIpa(w, 'us')).filter(Boolean);
  await expect(page.locator('.print-ipa')).toHaveText(usIpas);

  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 60000 }),
    page.getByRole('button', { name: /导出 PDF/ }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('words-' + home.today + '.pdf');
  const filePath = SCREEN_DIR + '/words-7-' + home.today + '.pdf';
  await download.saveAs(filePath);
  const buf = fs.readFileSync(filePath);
  expect(buf.length).toBeGreaterThan(5000);
  expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  const pdf = inspectPdf(buf);
  expect(pdf.pageCount, '7 词应为 1 页 A4').toBe(1);
  expect(pdf.pageSizes[0]!.width).toBeCloseTo(595.28, 0);
  expect(pdf.pageSizes[0]!.height).toBeCloseTo(841.89, 0);
  for (const w of words) expect(pdf.text).toContain(w.headword);
  expect(pdf.text).toContain(home.today);
  // 美音导出：PDF 只出现所选 US 音标（缺失时回退 UK），不再同时显示 US+UK。
  const pdfText = pdf.text.replace(/\s+/g, ' ');
  expect(pdfText).toContain('US /');
  for (const w of words) {
    const expected = expectedIpa(w, 'us');
    if (expected) expect(pdfText).toContain(expected);
  }
  const distinct = words.find((w) => w.phoneticUs && w.phoneticUk && w.phoneticUs.trim() !== w.phoneticUk.trim());
  if (distinct) {
    const usText = expectedIpa(distinct, 'us');
    const ukText = expectedIpa(distinct, 'uk');
    const fallbackUsesUk = words.some((w) => w !== distinct && expectedIpa(w, 'us') === ukText);
    if (!fallbackUsesUk) expect(pdfText).not.toContain(ukText);
  }
  await context.close();
});

test('81 个已学词：每页 16 组 / 80 词分两页，第二页 1 组 4 空行，真实 PDF 两页', async ({ request, browser }) => {
  test.setTimeout(240000);
  const { bankId } = await register(request, 'e2e_pdf81');
  const home = await (await request.get('/api/banks/' + bankId + '/home')).json();
  await learnWords(request, bankId, 81);
  const state = await request.storageState();
  const daily = await (await request.get('/api/print/daily?bankId=' + bankId + '&date=' + home.today)).json();
  expect(daily.count).toBe(81);
  const words = daily.words as Array<{ headword: string }>;

  const context = await browser.newContext({ storageState: state, baseURL: BASE, acceptDownloads: true, viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  await page.goto('/print?date=' + encodeURIComponent(home.today) + '&ipa=1');
  await page.waitForSelector('.print-sheet');
  await expect(page.locator('.print-sheet')).toHaveCount(2);
  await expect(page.locator('.print-sheet').nth(0).locator('.print-group')).toHaveCount(16);
  await expect(page.locator('.print-sheet').nth(1).locator('.print-group')).toHaveCount(1);
  await expect(page.locator('.print-sheet').nth(0).locator('.print-row:not(.print-row--blank)')).toHaveCount(80);
  await expect(page.locator('.print-sheet').nth(1).locator('.print-row:not(.print-row--blank)')).toHaveCount(1);
  await expect(page.locator('.print-sheet').nth(1).locator('.print-row')).toHaveCount(5);
  await expect(page.locator('.print-sheet').nth(1).locator('.print-row--blank')).toHaveCount(4);
  await expect(page.getByText('2 页，共 81 个单词')).toBeVisible();
  await expect(page.locator('.print-controls__summary strong').nth(0)).toHaveText('81');
  await expect(page.locator('.print-controls__summary strong').nth(1)).toHaveText('2');
  await expect(page.locator('.print-sheet').nth(1)).toHaveAttribute('aria-label', '打印预览：第 2 页');
  expect(await page.locator('.print-sheet').nth(0).locator('.print-group').first().getAttribute('aria-label')).toBe('第 1 组');
  expect(await page.locator('.print-sheet').nth(1).locator('.print-group').first().getAttribute('aria-label')).toBe('第 17 组');
  await expectTwoColumnGrid(page);
  await page.screenshot({ path: SCREEN_DIR + '/print-81words-1440.png', fullPage: true });

  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 90000 }),
    page.getByRole('button', { name: /导出 PDF/ }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('words-' + home.today + '.pdf');
  const filePath = SCREEN_DIR + '/words-81-' + home.today + '.pdf';
  await download.saveAs(filePath);
  const buf = fs.readFileSync(filePath);
  expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  expect(buf.length).toBeGreaterThan(20000);
  const pdf = inspectPdf(buf);
  expect(pdf.pageCount, '81 词应分 2 页 A4').toBe(2);
  expect(pdf.declaredPageCount ?? pdf.pageCount).toBe(2);
  for (const size of pdf.pageSizes) {
    expect(size.width).toBeCloseTo(595.28, 0);
    expect(size.height).toBeCloseTo(841.89, 0);
  }
  const firstPage = pdf.pages[0] ?? '';
  const secondPage = pdf.pages[1] ?? '';
  for (const w of words.slice(0, 80)) expect(firstPage, '第 1 页应包含 ' + w.headword).toContain(w.headword);
  expect(secondPage).toContain(words[80]!.headword);
  expect(firstPage).not.toContain(words[80]!.headword);
  await context.close();
});
