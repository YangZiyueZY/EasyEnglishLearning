import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';
const SCREEN_DIR = process.env.E2E_SCREEN_DIR || '/tmp/qa-e2e-screens';
fs.mkdirSync(SCREEN_DIR, { recursive: true });
const HEADERS = { 'X-Requested-With': 'easily-english' };
const NAV_LABELS = ['学习', '抗遗忘', '词库', 'AI 助学', '个人主页'];

const VIEWPORTS = [
  { name: '1440', width: 1440, height: 900 },
  { name: '1024', width: 1024, height: 768 },
  { name: '768', width: 768, height: 1024 },
  { name: '390', width: 390, height: 844 },
] as const;

const PALETTES = [
  { key: 'valley', signal: '#fff500' },
  { key: 'wuling', signal: '#14d0d0' },
  { key: 'ember', signal: '#ff3b2e' },
  { key: 'abyss', signal: '#7d6fff' },
  { key: 'foundation', signal: '#4b93ff' },
] as const;

async function learnWords(request: APIRequestContext, bankId: number, count: number): Promise<number[]> {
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
  expect((await request.post('/api/sessions/' + sessionId + '/start-test', { headers: HEADERS, data: {} })).ok()).toBeTruthy();
  for (const w of words) {
    expect((await request.post('/api/sessions/' + sessionId + '/answer', { headers: HEADERS, data: { wordId: w.id, result: 'known' } })).ok()).toBeTruthy();
  }
  expect((await request.post('/api/sessions/' + sessionId + '/complete', { headers: HEADERS, data: {} })).ok()).toBeTruthy();
  return words.map((w) => w.id);
}

function studyRawText(words: Array<{ headword: string }>): string {
  const passage = 'In this short passage we meet ' + words.map((w) => w.headword).join(', ') + ' and think about how each expression works in everyday English.';
  const questions = Array.from({ length: 5 }, (_, i) => ({
    question: 'Question ' + (i + 1) + ': What is the passage mainly about?',
    options: ['Daily words and expressions', 'A travel guide', 'A cooking recipe', 'A sports report'],
    answerIndex: i === 1 ? 1 : 0,
    explanation: '第 ' + (i + 1) + ' 题解析：短文围绕今日目标词展开。',
  }));
  return JSON.stringify({ passage, questions });
}

/** 检查页面没有横向溢出，且关键容器都落在视口宽度内。 */
async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => {
    const doc = document.documentElement;
    const selectors = [
      '.topbar', '.topbar__inner', '.page', '.session-page', '.page-heading', '.learn-hero',
      '.screen-list', '.action-bar', '.home-actionbar', '.mobile-tabs',
      '.settings-grid', '.print-controls', '.print-preview', '.print-sheet-frame',
      '.profile-grid', '.profile-stats', '.marked-panel', '.account-card',
      '.ai-study-layout', '.ai-study-topline', '.ai-study-passage', '.ai-study-quiz', '.ai-study-questions',
    ];
    const offenders: string[] = [];
    for (const selector of selectors) {
      for (const el of Array.from(document.querySelectorAll(selector))) {
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (rect.left < -1 || rect.right > window.innerWidth + 1) {
          offenders.push(selector + ' ' + Math.round(rect.left) + '..' + Math.round(rect.right));
        }
      }
    }
    return {
      innerWidth: window.innerWidth,
      docScrollWidth: doc.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      offenders,
      bodyBg: getComputedStyle(document.body).backgroundColor,
      theme: document.documentElement.dataset.theme,
      palette: document.documentElement.dataset.palette,
      signal: getComputedStyle(document.documentElement).getPropertyValue('--signal').trim(),
    };
  });
  expect(metrics.docScrollWidth, label + ' document scrollWidth').toBeLessThanOrEqual(metrics.innerWidth + 1);
  expect(metrics.bodyScrollWidth, label + ' body scrollWidth').toBeLessThanOrEqual(metrics.innerWidth + 1);
  expect(metrics.offenders, label + ' 关键容器越界').toEqual([]);
}

async function actionBarBox(page: Page) {
  return page.locator('.action-bar').first().evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return {
      position: style.position, left: rect.left, right: rect.right, bottom: rect.bottom, top: rect.top,
      viewW: window.innerWidth, viewH: window.innerHeight,
    };
  });
}

/** 5 项主导航：宽屏用 topnav，≤900 用 5 列移动底栏且每项都在视口内。 */
async function expectFiveNavigation(page: Page, label: string): Promise<void> {
  if (await page.locator('.topnav').isVisible()) {
    await expect(page.locator('.topnav__item'), label + ' topnav 5 项').toHaveCount(5);
    await expect(page.locator('.topnav__zh')).toHaveText(NAV_LABELS);
    await expect(page.locator('.mobile-tabs')).toBeHidden();
  } else {
    await expect(page.locator('.mobile-tabs'), label + ' 移动底栏可见').toBeVisible();
    await expect(page.locator('.mobile-tabs__item'), label + ' 移动标签 5 项').toHaveCount(5);
    await expect(page.locator('.mobile-tabs__zh')).toHaveText(NAV_LABELS);
    const fit = await page.locator('.mobile-tabs__item').evaluateAll((items) => items.every((el) => {
      const r = el.getBoundingClientRect();
      return r.left >= -1 && r.right <= window.innerWidth + 1 && r.width > 20;
    }));
    expect(fit, label + ' 5 个移动标签均完整落在视口内').toBe(true);
  }
}

test('响应式与视觉：1440/1024/768/390 六页面无横向溢出、5 导航、操作条、暗色与五套配色截图', async ({ request, browser }) => {
  test.setTimeout(480000);
  const username = 'e2e_visual_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const reg = await request.post('/api/auth/register', { headers: HEADERS, data: { username, password: 'password123' } });
  expect(reg.ok()).toBeTruthy();
  const boot = await reg.json();
  const bankId = boot.banks[0].id as number;
  const home = await (await request.get('/api/banks/' + bankId + '/home')).json();
  // 4 个今日已学词（供打印预览、个人主页统计与 AI 助学今日词）。
  const learnedIds = await learnWords(request, bankId, 4);

  // 再开一轮筛词会话留在页面上截图：2 个不认识 + 3 个认识，同时补充 AI 助学今日词。
  const create = await request.post('/api/sessions', { headers: HEADERS, data: { kind: 'learn', bankId } });
  expect(create.ok()).toBeTruthy();
  const sessionId = (await create.json()).sessionId as number;
  const snapshot = await (await request.get('/api/sessions/' + sessionId)).json();
  const items = snapshot.screening.items.slice(0, 5) as Array<{ id: number }>;
  const decisions: Array<'known' | 'unknown'> = ['known', 'unknown', 'known', 'unknown', 'known'];
  for (let i = 0; i < items.length; i++) {
    const res = await request.post('/api/sessions/' + sessionId + '/screen', { headers: HEADERS, data: { wordId: items[i]!.id, decision: decisions[i] } });
    expect(res.ok()).toBeTruthy();
  }
  // 重点单词：标记 2 个已学词，供个人主页重点单词面板截图。
  for (const id of learnedIds.slice(0, 2)) {
    expect((await request.put('/api/words/' + id + '/mark', { headers: HEADERS, data: { marked: true } })).ok()).toBeTruthy();
  }
  // AI 助学：覆盖今日全部 6 个不认识词（4 已学 + 2 本轮筛词），按账号+日期保存。
  const study = await (await request.get('/api/ai-study?bankId=' + bankId)).json();
  expect(study.words.length).toBe(6);
  const studyWords = study.words as Array<{ id: number; headword: string }>;
  const saveStudy = await request.post('/api/ai-study', {
    headers: HEADERS,
    data: { bankId, rawText: studyRawText(studyWords), providerId: 'openai', model: 'gpt-4o-mini' },
  });
  expect(saveStudy.ok()).toBeTruthy();

  const state = await request.storageState();
  const context = await browser.newContext({ storageState: state, baseURL: BASE, viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const page = await context.newPage();

  // ---- 1) 浅色：四个视口 × 六个页面 ----
  for (const vp of VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height });

    // 学习首页
    await page.goto('/learn');
    await page.waitForSelector('.learn-hero');
    await page.waitForSelector('.home-actionbar');
    await expectNoHorizontalOverflow(page, 'learn ' + vp.name);
    await expectFiveNavigation(page, 'learn ' + vp.name);
    if (vp.width <= 900) {
      const homeBar = await page.locator('.home-actionbar').evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { position: getComputedStyle(el).position, bottom: r.bottom, left: r.left, right: r.right, viewH: window.innerHeight, viewW: window.innerWidth };
      });
      expect(homeBar.position, '首页操作条在窄屏固定').toBe('fixed');
      expect(homeBar.bottom).toBeLessThanOrEqual(homeBar.viewH + 1);
      expect(homeBar.left).toBeGreaterThanOrEqual(-1);
      expect(homeBar.right).toBeLessThanOrEqual(homeBar.viewW + 1);
    }
    await page.screenshot({ path: SCREEN_DIR + '/visual-learn-' + vp.name + '.png', fullPage: true });

    // 筛词会话页
    await page.goto('/learn/session/' + sessionId);
    await page.waitForSelector('.screen-list .word-card');
    await expectNoHorizontalOverflow(page, 'session ' + vp.name);
    // 会话页是独立全屏布局（无主导航/移动底栏），不套用 5 导航检查。
    await expect(page.locator('.topnav, .mobile-tabs')).toHaveCount(0);
    if (vp.width <= 900) {
      const bar = await actionBarBox(page);
      expect(bar.position, '会话操作条在窄屏固定').toBe('fixed');
      expect(bar.bottom).toBeLessThanOrEqual(bar.viewH + 1);
      expect(bar.left).toBeGreaterThanOrEqual(-1);
      expect(bar.right).toBeLessThanOrEqual(bar.viewW + 1);
    } else {
      const bar = await actionBarBox(page);
      expect(bar.position, '会话操作条在桌面吸底').toBe('sticky');
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(150);
      const scrolled = await actionBarBox(page);
      expect(scrolled.bottom, '滚到底后操作条在视口内').toBeLessThanOrEqual(scrolled.viewH + 1);
      expect(scrolled.right).toBeLessThanOrEqual(scrolled.viewW + 1);
      await page.evaluate(() => window.scrollTo(0, 0));
    }
    await page.screenshot({ path: SCREEN_DIR + '/visual-session-' + vp.name + '.png', fullPage: true });

    // 个人主页（重点单词面板 + 退出登录）
    await page.goto('/profile');
    await page.waitForSelector('.profile-stats');
    await page.waitForSelector('.marked-panel');
    await expect(page.locator('.marked-list__item')).toHaveCount(2);
    await expect(page.locator('.marked-panel__count')).toContainText('2 个');
    await expect(page.locator('.account-card__logout')).toBeVisible();
    await expectNoHorizontalOverflow(page, 'profile ' + vp.name);
    await expectFiveNavigation(page, 'profile ' + vp.name);
    await page.screenshot({ path: SCREEN_DIR + '/visual-profile-' + vp.name + '.png', fullPage: true });

    // AI 助学（红标短文 + 5 道选择题）
    await page.goto('/ai-study');
    await page.waitForSelector('.ai-study-passage');
    await expect(page.locator('.ai-study-word')).toHaveCount(6);
    await expect(page.locator('.ai-study-q')).toHaveCount(5);
    const marks = (await page.locator('.ai-study-passage__text .ai-study-mark').allInnerTexts()).map((t) => t.toLowerCase());
    expect(marks.length, '红标数量不少于今日词数').toBeGreaterThanOrEqual(6);
    for (const word of studyWords) expect(marks, '目标词红标：' + word.headword).toContain(word.headword.toLowerCase());
    await expect(page.locator('.ai-study-passage')).toContainText('本地 AI · 浏览器直连');
    await expectNoHorizontalOverflow(page, 'ai-study ' + vp.name);
    await expectFiveNavigation(page, 'ai-study ' + vp.name);
    await page.screenshot({ path: SCREEN_DIR + '/visual-ai-study-' + vp.name + '.png', fullPage: true });

    // 设置页
    await page.goto('/settings');
    await page.waitForSelector('.settings-grid');
    await expectNoHorizontalOverflow(page, 'settings ' + vp.name);
    await expectFiveNavigation(page, 'settings ' + vp.name);
    await page.screenshot({ path: SCREEN_DIR + '/visual-settings-' + vp.name + '.png', fullPage: true });

    // 打印预览页（4 个今日词，两列 16 组/页版式）
    await page.goto('/print?date=' + encodeURIComponent(home.today) + '&ipa=1');
    await page.waitForSelector('.print-sheet');
    await expectNoHorizontalOverflow(page, 'print ' + vp.name);
    const cols = await page.locator('.print-groups').first().evaluate((el) => getComputedStyle(el).gridTemplateColumns);
    expect(cols.trim().split(/\s+/).length, 'print ' + vp.name + ' 两列').toBe(2);
    await page.screenshot({ path: SCREEN_DIR + '/visual-print-' + vp.name + '.png', fullPage: true });
  }

  // ---- 2) 暗色 + 五套配色：首页实拍（1440），核对属性与强调色 ----
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const palette of PALETTES) {
    const patch = await request.patch('/api/settings', { headers: HEADERS, data: { theme: 'dark', accentPalette: palette.key } });
    expect(patch.ok()).toBeTruthy();
    await page.goto('/learn');
    await page.waitForSelector('.learn-hero');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('html')).toHaveAttribute('data-palette', palette.key);
    const css = await page.evaluate(() => ({
      signal: getComputedStyle(document.documentElement).getPropertyValue('--signal').trim(),
      bodyBg: getComputedStyle(document.body).backgroundColor,
    }));
    expect(css.signal).toBe(palette.signal);
    expect(css.bodyBg).toBe('rgb(16, 17, 16)');
    await expectNoHorizontalOverflow(page, 'learn dark ' + palette.key + ' 1440');
    await page.waitForTimeout(350);
    await page.screenshot({ path: SCREEN_DIR + '/visual-learn-dark-' + palette.key + '-1440.png', fullPage: true });
  }
  // 暗色 + 配色下的会话页、个人主页、AI 助学与窄屏首页
  await request.patch('/api/settings', { headers: HEADERS, data: { theme: 'dark', accentPalette: 'wuling' } });
  await page.goto('/learn/session/' + sessionId);
  await page.waitForSelector('.screen-list .word-card');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('html')).toHaveAttribute('data-palette', 'wuling');
  await expectNoHorizontalOverflow(page, 'session dark wuling 1440');
  await page.waitForTimeout(350);
  await page.screenshot({ path: SCREEN_DIR + '/visual-session-dark-wuling-1440.png', fullPage: true });

  await page.goto('/profile');
  await page.waitForSelector('.marked-panel');
  await expectNoHorizontalOverflow(page, 'profile dark wuling 1440');
  await page.waitForTimeout(350);
  await page.screenshot({ path: SCREEN_DIR + '/visual-profile-dark-wuling-1440.png', fullPage: true });

  await page.goto('/ai-study');
  await page.waitForSelector('.ai-study-passage');
  await expectNoHorizontalOverflow(page, 'ai-study dark wuling 1440');
  await page.waitForTimeout(350);
  await page.screenshot({ path: SCREEN_DIR + '/visual-ai-study-dark-wuling-1440.png', fullPage: true });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/learn');
  await page.waitForSelector('.home-actionbar');
  await expectNoHorizontalOverflow(page, 'learn dark wuling 390');
  await page.waitForTimeout(350);
  await page.screenshot({ path: SCREEN_DIR + '/visual-learn-dark-wuling-390.png', fullPage: true });

  // 还原浅色 + 默认配色，避免后续人工预览停留在暗色。
  await request.patch('/api/settings', { headers: HEADERS, data: { theme: 'light', accentPalette: 'valley' } });
  await context.close();
});
