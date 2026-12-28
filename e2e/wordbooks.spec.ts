import { test, expect } from '@playwright/test';
import fs from 'node:fs';

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';

test('词库中心 → 新建自建词库 → 文本加词 → 导出 JSON', async ({ request, browser }) => {
  const username = 'e2e_wordbooks_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const headers = { 'X-Requested-With': 'easily-english' };
  const reg = await request.post('/api/auth/register', { headers, data: { username, password: 'password123' } });
  expect(reg.ok()).toBeTruthy();
  const state = await request.storageState();
  const context = await browser.newContext({
    storageState: state,
    baseURL: BASE,
    viewport: { width: 1440, height: 1000 },
    acceptDownloads: true,
    locale: 'zh-CN',
  });
  const page = await context.newPage();

  await page.goto(BASE + '/wordbooks');
  await expect(page.getByRole('heading', { name: '词库中心' })).toBeVisible();
  await expect(page.locator('.topnav__zh')).toHaveText(['学习', '抗遗忘', '词库', 'AI 助学', '个人主页']);
  await expect(page.locator('.mobile-tabs__zh')).toHaveText(['学习', '抗遗忘', '词库', 'AI 助学', '个人主页']);
  await expect(page.locator('.wb-books .wb-book').first()).toBeVisible();

  await page.getByRole('button', { name: /新建词库/ }).first().click();
  await page.getByPlaceholder('例如：我的高频词').fill('E2E 自建词库');
  await page.getByRole('button', { name: /创建并管理/ }).click();
  await expect(page).toHaveURL(/\/wordbooks\/\d+$/);
  await expect(page.locator('.page-heading__title')).toHaveText('E2E 自建词库');

  const textarea = page.locator('textarea[aria-label="要添加的单词"]');
  await textarea.fill('zebra\napple\nzebra');
  await expect(page.getByText(/有效 2/)).toBeVisible();
  await page.getByRole('button', { name: /确认添加 2 词/ }).click();
  await expect(page.locator('.wb-word__hw')).toHaveText(['zebra', 'apple']);
  await expect(page.locator('.wb-word__hw')).toHaveCount(2);

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: '导出 JSON' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.json$/);
  const filePath = await download.path();
  const exported = JSON.parse(fs.readFileSync(filePath as string, 'utf8'));
  expect(exported.words.map((w: { headword: string }) => w.headword).sort()).toEqual(['apple', 'zebra']);
  expect(exported.title).toBe('E2E 自建词库');

  await context.close();
});
