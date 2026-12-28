import { test, expect } from '@playwright/test';

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';

function jsonResponse(body: unknown) {
  return { status: 200, contentType: 'application/json', body: JSON.stringify(body) };
}

const EXAMPLE_EN = 'She looked at the deliberate choice for a moment.';

test('例句点词：可点击词、速查浮层、原形回退、详细释义切换与返回（mock 词典接口）', async ({ request, browser }) => {
  const username = 'e2e_lookup_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const headers = { 'X-Requested-With': 'easily-english' };
  const reg = await request.post('/api/auth/register', { headers, data: { username, password: 'password123' } });
  expect(reg.ok()).toBeTruthy();
  const boot = await reg.json();
  const bankId = boot.banks[0].id;
  const create = await request.post('/api/sessions', { headers, data: { kind: 'learn', bankId } });
  expect(create.ok()).toBeTruthy();
  const sessionId = (await create.json()).sessionId as number;
  const state = await request.storageState();

  const context = await browser.newContext({ storageState: state, baseURL: BASE, viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  const page = await context.newPage();

  const lookupCalls: string[] = [];
  const quickCalls: string[] = [];
  const markPuts: Array<{ wordId: string; marked: boolean }> = [];
  // 速查浮层的「取消重点」按钮：走真实按钮逻辑，但把标记写请求拦截为固定返回。
  await page.route('**/api/words/*/mark', async (route) => {
    const req = route.request();
    if (req.method() !== 'PUT') { await route.continue(); return; }
    const wordId = new URL(req.url()).pathname.match(/\/api\/words\/(\d+)\/mark$/)?.[1] ?? '0';
    const body = req.postDataJSON() as { marked: boolean };
    markPuts.push({ wordId, marked: body.marked });
    await route.fulfill(jsonResponse({ wordId: Number(wordId), marked: body.marked }));
  });
  await page.route('**/api/dictionary/lookup**', async (route) => {
    const url = new URL(route.request().url());
    const word = url.searchParams.get('word') ?? '';
    lookupCalls.push(word);
    await route.fulfill(jsonResponse({
      word, phonetic: 'wɜːd', phoneticUs: 'wɜːd', phoneticUk: 'wɜːd',
      definitions: [{ pos: 'n.', zh: '测试词义 ' + word }, { pos: 'v.', zh: '测试动词义' }],
      examples: [
        { en: EXAMPLE_EN, zh: '她打量了那个慎重的选择一会儿。' },
        { en: 'The committee made a careful decision.', zh: '委员会做出了谨慎的决定。' },
      ],
      source: 'local', requestedSource: 'auto', fallback: false, fetchedAt: '2026-12-28T00:00:00.000Z',
    }));
  });
  await page.route('**/api/dictionary/quick**', async (route) => {
    const url = new URL(route.request().url());
    const word = url.searchParams.get('word') ?? '';
    quickCalls.push(word);
    const lower = word.toLowerCase();
    const lemmaFallback = lower === 'looked';
    const matchedWord = lemmaFallback ? 'look' : lower;
    const zh = lemmaFallback ? '看；看起来（原形 look）' : lower === 'deliberate' ? '慎重的；故意的' : '通用释义 ' + lower;
    await route.fulfill(jsonResponse({
      queriedWord: word, matchedWord, lemmaFallback,
      // deliberate 已在学习流程中并标为重点：速查按钮应显示「取消重点」。
      mark: lower === 'deliberate' ? { wordId: 4242, bankId: 1, marked: true } : null,
      word: matchedWord, phonetic: 'lʊk', phoneticUs: 'lʊk', phoneticUk: 'lʊk',
      definitions: [{ pos: 'v.', zh }],
      examples: [],
      source: 'local', requestedSource: 'auto', fallback: false, fetchedAt: '2026-12-28T00:00:00.000Z',
    }));
  });

  await page.goto('/learn/session/' + sessionId);
  await page.waitForSelector('.screen-list .word-card');
  const headword = (await page.locator('.screen-list .word-card .word-card__word').first().innerText()).trim();
  await page.locator('.screen-list .word-card .word-card__dict').first().click();

  // 主词详细释义弹窗；lookup 请求带当前词。
  await expect(page.locator('.modal__title')).toHaveText(headword);
  await expect(page.locator('.modal__head .eyebrow')).toHaveText('// DICTIONARY · 详细解释');
  await expect.poll(() => lookupCalls.length).toBeGreaterThan(0);
  expect(lookupCalls[0]).toBe(headword);

  // 例句里的每个英文词都是可点击按钮。
  const examples = page.locator('.dict__examples');
  await expect(examples).toBeVisible();
  const exampleWords = examples.locator('.example-word');
  await expect(exampleWords.first()).toBeVisible();
  expect(await exampleWords.count()).toBeGreaterThanOrEqual(10);
  expect(await exampleWords.first().evaluate((el) => el.tagName)).toBe('BUTTON');
  await expect(examples.locator('.example-word[data-lookup-word="looked"]')).toHaveCount(1);
  await expect(examples.locator('.example-word[data-lookup-word="deliberate"]')).toHaveCount(1);
  await expect(examples).toContainText(EXAMPLE_EN);

  // 点 looked：速查浮层（原形回退 + 音标旁发音按钮），只发 quick 请求。
  const quick = page.locator('.lookup-quick');
  const lookedBtn = examples.locator('.example-word[data-lookup-word="looked"]');
  const deliberateBtn = examples.locator('.example-word[data-lookup-word="deliberate"]');
  await lookedBtn.click();
  await expect(quick).toBeVisible();
  await expect(quick).toHaveAttribute('role', 'dialog');
  await expect(quick).toHaveAttribute('aria-label', 'looked 速查');
  await expect(quick.locator('.lookup-quick__word')).toHaveText('looked');
  await expect(quick.locator('.lookup-quick__lemma')).toHaveText('按原形 look 查询');
  await expect(quick.locator('.lookup-quick__def')).toContainText('看；看起来（原形 look）');
  await expect(quick.locator('.lookup-quick__phonetic').first()).toContainText('美');
  await expect(quick.locator('.lookup-quick__phonetic')).toHaveCount(2);
  await expect(quick.locator('.lookup-quick__phonetic .word-audio-btn').first()).toBeVisible();
  await expect.poll(() => quickCalls).toContain('looked');
  await expect(lookedBtn).toHaveAttribute('aria-expanded', 'true');

  // 原地改点 deliberate：浮层更新，不叠加第二个。
  await deliberateBtn.click();
  await expect(quick.locator('.lookup-quick__word')).toHaveText('deliberate');
  await expect(quick.locator('.lookup-quick__lemma')).toHaveCount(0);
  await expect(quick.locator('.lookup-quick__def')).toContainText('慎重的；故意的');
  await expect.poll(() => quickCalls).toContain('deliberate');
  await expect(page.locator('.lookup-quick')).toHaveCount(1);
  await expect(deliberateBtn).toHaveAttribute('aria-expanded', 'true');
  await expect(lookedBtn).toHaveAttribute('aria-expanded', 'false');

  // 速查浮层的重点按钮：已标记时显示「取消重点」，点击后变为「标为重点」并 toast。
  const quickMark = quick.locator('.lookup-quick__mark');
  await expect(quickMark).toBeVisible();
  await expect(quickMark).toContainText('取消重点');
  await expect(quickMark).toHaveAttribute('aria-pressed', 'true');
  await quickMark.click();
  await expect(quickMark).toContainText('标为重点');
  await expect(quickMark).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByText('已取消重点')).toBeVisible();
  expect(markPuts).toEqual([{ wordId: '4242', marked: false }]);

  // Esc 只关闭速查浮层，词典弹窗仍在。
  await page.keyboard.press('Escape');
  await expect(quick).toHaveCount(0);
  await expect(page.locator('.modal')).toBeVisible();

  // 详细释义：切入例句词词条，再返回原词。
  await deliberateBtn.click();
  await expect(page.locator('.lookup-quick__word')).toHaveText('deliberate');
  await page.getByRole('button', { name: /详细释义/ }).click();
  await expect(page.locator('.lookup-quick')).toHaveCount(0);
  await expect(page.locator('.modal__title')).toHaveText('deliberate');
  await expect(page.locator('.modal__head .eyebrow')).toHaveText('// DICTIONARY · 例句查词');
  await expect(page.locator('.dict__back')).toBeVisible();
  await expect(page.locator('.dict__back')).toContainText('返回原词');
  await expect(page.locator('.dict__defs')).toContainText('慎重的；故意的');
  await expect(page.locator('.dict__mark')).toContainText('标为重点');

  await page.locator('.dict__back').click();
  await expect(page.locator('.modal__title')).toHaveText(headword);
  await expect(page.locator('.modal__head .eyebrow')).toHaveText('// DICTIONARY · 详细解释');
  await expect(page.locator('.dict__back')).toHaveCount(0);
  await expect(page.locator('.dict__examples .example-word[data-lookup-word="deliberate"]')).toBeVisible();

  await context.close();
});
