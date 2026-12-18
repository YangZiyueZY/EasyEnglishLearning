import { test, expect } from '@playwright/test';

function uniqueUser(prefix: string): string {
  return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

test('注册 → 筛词 → 识词 → 学习测试报告 → 开始复习报告', async ({ page }) => {
  const username = uniqueUser('e2e_learn');
  await page.goto('/login');
  await page.getByRole('tab', { name: /注册/ }).click();
  await page.locator('input[autocomplete="username"]').fill(username);
  const passwords = page.locator('input[autocomplete="new-password"]');
  await passwords.nth(0).fill('password123');
  await passwords.nth(1).fill('password123');
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/learn$/);

  await page.waitForSelector('.home-actionbar');
  await page.locator('.home-actionbar__actions .btn--primary').click();
  await expect(page).toHaveURL(/\/learn\/session\//);
  await page.waitForSelector('.screen-list .word-card');

  // 单词卡片点击循环：播放读音 → 显示中文 → 隐藏中文 → 再次播放读音。
  const cycleCard = page.locator('.screen-list .word-card').first();
  const cycleBtn = cycleCard.locator('.word-card__word-btn');
  await expect(cycleCard).toHaveAttribute('data-cycle-phase', 'audio');
  await cycleBtn.click();
  await expect(cycleCard).toHaveAttribute('data-cycle-phase', 'show', { timeout: 20000 });
  await expect(cycleCard).not.toHaveClass(/is-revealed/);
  await cycleBtn.click();
  await expect(cycleCard).toHaveAttribute('data-cycle-phase', 'hide');
  await expect(cycleCard).toHaveClass(/is-revealed/);
  await expect(cycleCard.locator('.word-card__body')).toBeVisible();
  await cycleBtn.click();
  await expect(cycleCard).toHaveAttribute('data-cycle-phase', 'audio');
  await expect(cycleCard).not.toHaveClass(/is-revealed/);
  await expect(cycleCard.locator('.word-card__body')).toHaveCount(0);
  await cycleBtn.click();
  await expect(cycleCard).toHaveAttribute('data-cycle-phase', 'show', { timeout: 20000 });
  await expect(cycleCard).not.toHaveClass(/is-revealed/);

  for (let n = 1; n <= 5; n++) {
    const card = page.locator('.screen-list .word-card:not(.is-known):not(.is-forgot)').first();
    await card.locator('.answer-btn--no').click();
    await expect(page.locator('.action-bar .stats-inline__item').nth(2)).toContainText(String(n) + '/45');
  }
  await page.getByRole('button', { name: /开始识词/ }).click();
  await expect(page.locator('.recognize-grid .word-card')).toHaveCount(5);

  for (let i = 0; i < 5; i++) {
    const card = page.locator('.recognize-grid .word-card').nth(i);
    await card.locator('.word-card__word-btn').click();
    await expect(card.locator('.word-card__heard')).toBeVisible({ timeout: 20000 });
  }
  await page.getByRole('button', { name: /开始测试/ }).click();
  await expect(page.locator('.answer-grid .word-card')).toHaveCount(5);

  for (let i = 0; i < 5; i++) {
    const card = page.locator('.answer-grid .word-card').nth(i);
    const btn = i < 4 ? card.locator('.answer-btn--yes') : card.locator('.answer-btn--no');
    await btn.click();
    await expect(btn).toHaveClass(/is-on/);
  }
  await page.getByRole('button', { name: /完成测试/ }).click();
  await expect(page.locator('.report__title')).toHaveText('学习测试报告');
  await expect(page.locator('.report')).toContainText('忘记');
  await page.getByRole('button', { name: /确定，返回学习首页/ }).click();
  await expect(page).toHaveURL(/\/learn$/);

  await page.waitForSelector('.home-actionbar');
  await page.getByRole('button', { name: /开始复习/ }).click();
  await expect(page).toHaveURL(/\/review\/session\//);
  await expect(page.locator('.answer-grid .word-card')).toHaveCount(5);
  for (let i = 0; i < 5; i++) {
    const card = page.locator('.answer-grid .word-card').nth(i);
    const btn = i < 4 ? card.locator('.answer-btn--yes') : card.locator('.answer-btn--no');
    await btn.click();
    await expect(btn).toHaveClass(/is-on/);
  }
  await page.getByRole('button', { name: /完成复习/ }).click();
  await expect(page.locator('.report__title')).toHaveText('复习报告');
  await expect(page.locator('.report')).toContainText('不安排重学或重测');
});
