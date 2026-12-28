import { test, expect, type APIRequestContext } from '@playwright/test';

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';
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

async function markSession(request: APIRequestContext, bankId: number, count: number): Promise<{ sessionId: number; wordIds: number[] }> {
  const create = await request.post('/api/sessions', { headers: HEADERS, data: { kind: 'learn', bankId } });
  expect(create.ok()).toBeTruthy();
  const sessionId = (await create.json()).sessionId as number;
  const snapshot = await (await request.get('/api/sessions/' + sessionId)).json();
  const words = snapshot.screening.items.slice(0, count) as Array<{ id: number }>;
  for (const w of words) {
    expect((await request.post('/api/sessions/' + sessionId + '/screen', { headers: HEADERS, data: { wordId: w.id, decision: 'unknown' } })).ok()).toBeTruthy();
  }
  expect((await request.post('/api/sessions/' + sessionId + '/start-recognize', { headers: HEADERS, data: {} })).ok()).toBeTruthy();
  for (const w of words) {
    expect((await request.post('/api/sessions/' + sessionId + '/heard', { headers: HEADERS, data: { wordId: w.id } })).ok()).toBeTruthy();
  }
  return { sessionId, wordIds: words.map((w) => w.id) };
}

test('重点单词：星标乐观更新+toast → 个人主页重点单词面板 → 取消重点 → 词典按钮显示取消重点', async ({ request, browser }) => {
  const { bankId } = await register(request, 'e2e_marks');
  const { sessionId } = await markSession(request, bankId, 2);
  const state = await request.storageState();
  const context = await browser.newContext({ storageState: state, baseURL: BASE, viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  const page = await context.newPage();

  // 首次标记的 PUT 延迟 1.2s，用来验证星标先乐观变亮、服务端返回后再 toast。
  let markCalls = 0;
  await page.route('**/api/words/*/mark', async (route) => {
    if (route.request().method() === 'PUT') {
      markCalls += 1;
      if (markCalls === 1) await new Promise((resolve) => setTimeout(resolve, 1200));
    }
    await route.continue();
  });

  await page.goto('/learn/session/' + sessionId);
  await page.waitForSelector('.recognize-grid .word-card');
  const firstCard = page.locator('.recognize-grid .word-card').first();
  const headword = (await firstCard.locator('.word-card__word').innerText()).trim();
  const star = firstCard.locator('.word-card__mark');
  await expect(star).toBeVisible();
  await expect(star).toHaveAttribute('aria-pressed', 'false');

  const startedAt = Date.now();
  await star.click();
  await expect(star).toHaveAttribute('aria-pressed', 'true', { timeout: 700 });
  expect(Date.now() - startedAt, '星标应在服务端返回前乐观变亮').toBeLessThan(1100);
  await expect(star).toHaveAttribute('aria-label', '取消重点标记：' + headword);
  await expect(page.getByText('已标为重点')).toBeVisible({ timeout: 8000 });
  expect(markCalls).toBe(1);

  const marked1 = await (await request.get('/api/words/marked?bankId=' + bankId)).json();
  expect(marked1.count).toBe(1);
  expect(marked1.words[0].headword).toBe(headword);
  const wordId = marked1.words[0].id as number;

  // 个人主页「重点单词」面板列出并可取消。
  await page.goto('/profile');
  await page.waitForSelector('.profile-stats');
  await expect(page.locator('.marked-panel')).toBeVisible();
  await expect(page.locator('.marked-list__item')).toHaveCount(1);
  await expect(page.locator('.marked-list__headword')).toHaveText(headword);
  await expect(page.locator('.marked-panel__count')).toHaveAttribute('aria-label', '共 1 个重点单词');
  await page.getByRole('button', { name: '取消 ' + headword + ' 的重点' }).click();
  await expect(page.locator('.marked-list__item')).toHaveCount(0);
  await expect(page.locator('.marked-panel__empty')).toBeVisible();
  await expect(page.getByText('已取消重点')).toBeVisible();
  const marked2 = await (await request.get('/api/words/marked?bankId=' + bankId)).json();
  expect(marked2.count).toBe(0);

  // 再次标记后，词典弹窗按钮显示「取消重点」，点击后取消并回写。
  expect((await request.put('/api/words/' + wordId + '/mark', { headers: HEADERS, data: { marked: true } })).ok()).toBeTruthy();
  await page.route('**/api/dictionary/lookup**', async (route) => {
    const url = new URL(route.request().url());
    const word = url.searchParams.get('word') ?? '';
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        word, phonetic: 'test', phoneticUs: 'test', phoneticUk: 'test',
        definitions: [{ pos: 'n.', zh: '测试释义' }], examples: [],
        source: 'local', requestedSource: 'auto', fallback: false, fetchedAt: new Date().toISOString(),
      }),
    });
  });
  await page.goto('/learn/session/' + sessionId);
  await page.waitForSelector('.recognize-grid .word-card');
  const escaped = headword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const targetCard = page.locator('.recognize-grid .word-card').filter({ has: page.locator('.word-card__word', { hasText: new RegExp('^' + escaped + '$') }) });
  await expect(targetCard).toHaveCount(1);
  await expect(targetCard.locator('.word-card__mark')).toHaveAttribute('aria-pressed', 'true');
  await targetCard.locator('.word-card__dict').click();
  await expect(page.locator('.modal')).toBeVisible();
  const dictMark = page.locator('.dict__mark');
  await expect(dictMark).toBeVisible();
  await expect(dictMark).toContainText('取消重点');
  await expect(dictMark).toHaveAttribute('aria-pressed', 'true');
  await dictMark.click();
  await expect(dictMark).toContainText('标为重点');
  await expect(dictMark).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByText('已取消重点')).toBeVisible();
  await page.getByRole('button', { name: '知道了' }).click();
  await expect(page.locator('.modal')).toHaveCount(0);
  const marked3 = await (await request.get('/api/words/marked?bankId=' + bankId)).json();
  expect(marked3.count).toBe(0);

  await context.close();
});

test('退出登录：个人主页按钮、设置页保留、宽屏顶栏图标；窄屏隐藏顶栏图标且保留 5 个移动标签', async ({ request, browser }) => {
  const { username } = await register(request, 'e2e_logout');
  const state = await request.storageState();
  const context = await browser.newContext({ storageState: state, baseURL: BASE, viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  const page = await context.newPage();

  await page.goto('/profile');
  await page.waitForSelector('.profile-stats');
  const topLogout = page.locator('.topbar__logout');
  await expect(topLogout).toBeVisible();
  await expect(topLogout).toHaveAttribute('aria-label', '退出登录');
  await expect(page.locator('.account-card__logout')).toBeVisible();
  await expect(page.locator('.account-card__logout')).toContainText('退出登录');
  await expect(page.locator('.topnav__zh')).toHaveText(['学习', '抗遗忘', '词库', 'AI 助学', '个人主页']);

  // 1024 / 390：顶栏退出图标隐藏，个人主页退出按钮仍在；移动底栏 5 项。
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(topLogout).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(topLogout).toBeHidden();
  await expect(page.locator('.account-card__logout')).toBeVisible();
  await expect(page.locator('.mobile-tabs')).toBeVisible();
  await expect(page.locator('.mobile-tabs__item')).toHaveCount(5);
  await expect(page.locator('.mobile-tabs__zh')).toHaveText(['学习', '抗遗忘', '词库', 'AI 助学', '个人主页']);
  const tabsFit = await page.locator('.mobile-tabs__item').evaluateAll((items) => items.every((el) => {
    const r = el.getBoundingClientRect();
    return r.left >= -1 && r.right <= window.innerWidth + 1 && r.width > 20;
  }));
  expect(tabsFit, '5 个移动标签均在视口内').toBe(true);

  // 设置页仍保留退出登录按钮。
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/settings');
  await page.waitForSelector('.settings-grid');
  await expect(page.locator('main').getByRole('button', { name: /退出登录/ })).toBeVisible();
  await expect(page.locator('.topbar__logout')).toBeVisible();

  // 宽屏顶栏退出图标 → /login，会话失效。
  await page.locator('.topbar__logout').click();
  await expect(page).toHaveURL(/\/login$/);
  expect(await page.evaluate(async () => (await fetch('/api/auth/me')).status)).toBe(401);

  // 重新登录后，用个人主页的「退出登录」按钮退出。
  await page.locator('input[autocomplete="username"]').fill(username);
  await page.locator('input[autocomplete="current-password"]').fill('password123');
  await page.getByRole('button', { name: /进入学习/ }).click();
  await expect(page).toHaveURL(/\/learn$/);
  await page.goto('/profile');
  await page.waitForSelector('.profile-stats');
  await page.locator('.account-card__logout').click();
  await expect(page).toHaveURL(/\/login$/);
  expect(await page.evaluate(async () => (await fetch('/api/auth/me')).status)).toBe(401);

  await context.close();
});
