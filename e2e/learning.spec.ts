import { test, expect, type Page } from '@playwright/test';

function uniqueUser(prefix: string): string {
  return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

async function registerThroughUi(page: Page, username: string): Promise<void> {
  await page.goto('/login');
  await page.getByRole('tab', { name: /注册/ }).click();
  await page.locator('input[autocomplete="username"]').fill(username);
  const passwords = page.locator('input[autocomplete="new-password"]');
  await passwords.nth(0).fill('password123');
  await passwords.nth(1).fill('password123');
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(/\/learn$/);
}

async function chooseOption(page: Page, trigger: string, optionName: RegExp | string): Promise<void> {
  await page.locator(trigger).click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.getByRole('option', { name: optionName }).click();
  await expect(page.getByRole('listbox')).toHaveCount(0);
}

test('注册 → 筛词保留与改选 → 识词星标/音标发音 → 首测改选 → 最后复习循环 → 报告 → 复习报告', async ({ page }) => {
  const username = uniqueUser('e2e_learn');
  await registerThroughUi(page, username);

  await page.waitForSelector('.home-actionbar');
  await page.locator('.home-actionbar__actions .btn--primary').click();
  await expect(page).toHaveURL(/\/learn\/session\//);
  await page.waitForSelector('.screen-list .word-card');

  const cards = page.locator('.screen-list .word-card');
  const totalCards = await cards.count();
  expect(totalCards).toBeGreaterThan(5);
  const firstCard = cards.first();
  const firstHeadword = (await firstCard.locator('.word-card__word').innerText()).trim();
  const statsKnown = page.locator('.action-bar .stats-inline__item').nth(1);
  const statsUnknown = page.locator('.action-bar .stats-inline__item').nth(2);

  // ---- 卡片点击循环：播放读音 → 显示中文 → 隐藏中文 → 再次播放读音 ----
  const cycleBtn = firstCard.locator('.word-card__word-btn');
  await expect(firstCard).toHaveAttribute('data-cycle-phase', 'audio');
  await cycleBtn.click();
  await expect(firstCard).toHaveAttribute('data-cycle-phase', 'show', { timeout: 20000 });
  await expect(firstCard).not.toHaveClass(/is-revealed/);
  await cycleBtn.click();
  await expect(firstCard).toHaveAttribute('data-cycle-phase', 'hide');
  await expect(firstCard).toHaveClass(/is-revealed/);
  const body = firstCard.locator('.word-card__body');
  await expect(body).toBeVisible();
  // 音标旁的发音按钮：只播音，不推进卡片循环。
  const ipaAudio = firstCard.locator('.word-card__ipa-audio');
  await expect(ipaAudio).toBeVisible();
  await expect(ipaAudio).toHaveAttribute('aria-label', new RegExp('^播放 ' + firstHeadword + ' 的(美|英)音$'));
  await ipaAudio.click();
  await expect(firstCard).toHaveAttribute('data-cycle-phase', 'hide');
  await expect(body).toBeVisible();
  await cycleBtn.click();
  await expect(firstCard).toHaveAttribute('data-cycle-phase', 'audio');
  await expect(firstCard).not.toHaveClass(/is-revealed/);
  await expect(firstCard.locator('.word-card__body')).toHaveCount(0);
  await cycleBtn.click();
  await expect(firstCard).toHaveAttribute('data-cycle-phase', 'show', { timeout: 20000 });
  await expect(firstCard).not.toHaveClass(/is-revealed/);

  // ---- 筛词：卡片保留在列表，可改选，可撤销恢复改选前状态 ----
  await firstCard.locator('.answer-btn--yes').click();
  await expect(firstCard.locator('.answer-btn--yes')).toHaveClass(/is-on/);
  await expect(firstCard).toHaveClass(/is-known/);
  await expect(cards).toHaveCount(totalCards);
  await expect(statsKnown).toContainText('1');
  await expect(statsUnknown).toContainText('0/45');

  await firstCard.locator('.answer-btn--no').click();
  await expect(firstCard.locator('.answer-btn--no')).toHaveClass(/is-on/);
  await expect(firstCard.locator('.answer-btn--yes')).not.toHaveClass(/is-on/);
  await expect(firstCard).toHaveClass(/is-forgot/);
  await expect(cards).toHaveCount(totalCards);
  await expect(statsKnown).toContainText('0');
  await expect(statsUnknown).toContainText('1/45');

  // 撤销改选：回到改选前的「认识」。
  await page.getByRole('button', { name: /撤销上一步/ }).click();
  await expect(firstCard.locator('.answer-btn--yes')).toHaveClass(/is-on/);
  await expect(firstCard.locator('.answer-btn--no')).not.toHaveClass(/is-on/);
  await expect(firstCard).toHaveClass(/is-known/);
  await expect(statsUnknown).toContainText('0/45');

  // 再改回「不认识」，并补足 5 个待学词。
  await firstCard.locator('.answer-btn--no').click();
  await expect(statsUnknown).toContainText('1/45');
  for (let n = 2; n <= 5; n++) {
    const card = page.locator('.screen-list .word-card:not(.is-known):not(.is-forgot)').first();
    await card.locator('.answer-btn--no').click();
    await expect(statsUnknown).toContainText(String(n) + '/45');
  }
  await page.getByRole('button', { name: /开始识词/ }).click();
  await expect(page.locator('.recognize-grid .word-card')).toHaveCount(5);

  // ---- 识词：听音后出现星标，标记为重点并跨刷新持久化；音标旁发音不触发循环 ----
  const recCards = page.locator('.recognize-grid .word-card');
  const recFirst = recCards.first();
  const recFirstHeadword = (await recFirst.locator('.word-card__word').innerText()).trim();
  await expect(recFirst.locator('.word-card__mark')).toHaveCount(0);
  await recFirst.locator('.word-card__word-btn').click();
  await expect(recFirst.locator('.word-card__heard')).toBeVisible({ timeout: 20000 });
  const star = recFirst.locator('.word-card__mark');
  await expect(star).toBeVisible();
  await star.click();
  await expect(star).toHaveAttribute('aria-pressed', 'true');
  await expect(star).toHaveAttribute('aria-label', /^取消重点标记：/);
  await expect(recFirst).toHaveClass(/is-marked/);

  // 展开中文后点音标旁的小喇叭：不推进循环。
  await recFirst.locator('.word-card__word-btn').click();
  await expect(recFirst).toHaveAttribute('data-cycle-phase', 'hide');
  await expect(recFirst.locator('.word-card__body')).toBeVisible();
  await recFirst.locator('.word-card__ipa-audio').click();
  await expect(recFirst).toHaveAttribute('data-cycle-phase', 'hide');
  await expect(recFirst.locator('.word-card__body')).toBeVisible();

  await page.reload();
  await page.waitForSelector('.recognize-grid .word-card');
  await expect(page.locator('.recognize-grid .word-card')).toHaveCount(5);
  const markedCards = page.locator('.recognize-grid .word-card.is-marked');
  await expect(markedCards).toHaveCount(1);
  expect((await markedCards.locator('.word-card__word').innerText()).trim()).toBe(recFirstHeadword);
  await expect(markedCards.locator('.word-card__mark')).toHaveAttribute('aria-pressed', 'true');

  for (let i = 0; i < 5; i++) {
    const card = recCards.nth(i);
    if (await card.locator('.word-card__heard').count() === 0) {
      await card.locator('.word-card__word-btn').click();
      await expect(card.locator('.word-card__heard')).toBeVisible({ timeout: 20000 });
    }
  }
  await page.getByRole('button', { name: /开始测试/ }).click();
  await expect(page.locator('.answer-grid .word-card')).toHaveCount(5);

  // ---- 首测：作答可改；最终让 2 个词错、3 个词会 ----
  const quiz = page.locator('.answer-grid .word-card');
  const q0 = quiz.nth(0);
  const q1 = quiz.nth(1);
  const q2 = quiz.nth(2);
  const q3 = quiz.nth(3);
  const q4 = quiz.nth(4);
  const forgotHeadword0 = (await q0.locator('.word-card__word').innerText()).trim();
  const forgotHeadword4 = (await q4.locator('.word-card__word').innerText()).trim();
  // 第 1 张：忘了 → 会 → 忘了（最终错）
  await q0.locator('.answer-btn--no').click();
  await expect(q0.locator('.answer-btn--no')).toHaveClass(/is-on/);
  await q0.locator('.answer-btn--yes').click();
  await expect(q0.locator('.answer-btn--yes')).toHaveClass(/is-on/);
  await expect(q0.locator('.answer-btn--no')).not.toHaveClass(/is-on/);
  await q0.locator('.answer-btn--no').click();
  await expect(q0.locator('.answer-btn--no')).toHaveClass(/is-on/);
  // 第 2 张：会 → 忘了 → 会（最终会）
  await q1.locator('.answer-btn--yes').click();
  await expect(q1.locator('.answer-btn--yes')).toHaveClass(/is-on/);
  await q1.locator('.answer-btn--no').click();
  await expect(q1.locator('.answer-btn--no')).toHaveClass(/is-on/);
  await expect(q1.locator('.answer-btn--yes')).not.toHaveClass(/is-on/);
  await q1.locator('.answer-btn--yes').click();
  await expect(q1.locator('.answer-btn--yes')).toHaveClass(/is-on/);
  await q2.locator('.answer-btn--yes').click();
  await expect(q2.locator('.answer-btn--yes')).toHaveClass(/is-on/);
  await q3.locator('.answer-btn--yes').click();
  await expect(q3.locator('.answer-btn--yes')).toHaveClass(/is-on/);
  await q4.locator('.answer-btn--no').click();
  await expect(q4.locator('.answer-btn--no')).toHaveClass(/is-on/);
  // 重点星标也出现在测试卡片上
  await expect(quiz.locator('.word-card__mark')).toHaveCount(5);

  const quizStats = page.locator('.action-bar .stats-inline__item');
  await expect(quizStats.nth(1)).toContainText('5');
  await expect(quizStats.nth(2)).toContainText('3');
  await expect(quizStats.nth(3)).toContainText('2');
  await page.getByRole('button', { name: /完成测试/ }).click();

  // ---- 最后复习：首测 2 个错词进入第 1 轮；2 轮未全对后第 3 轮全对才出报告 ----
  await expect(page.locator('.final-review-intro h2')).toHaveText('最后复习 · 第 1 轮');
  await expect(page.locator('.answer-grid .word-card')).toHaveCount(2);
  await expect(page.locator('.final-review-meta .stats-inline__item').first()).toContainText('2');
  const sourceWords = await page.locator('.final-review-source__words').innerText();
  expect(sourceWords).toContain(forgotHeadword0);
  expect(sourceWords).toContain(forgotHeadword4);
  await expect(page.locator('.answer-grid .word-card .word-card__mark')).toHaveCount(2);

  for (let i = 0; i < 2; i++) {
    const card = page.locator('.answer-grid .word-card').nth(i);
    await card.locator('.answer-btn--no').click();
    await expect(card.locator('.answer-btn--no')).toHaveClass(/is-on/);
  }
  await page.getByRole('button', { name: /完成第 1 轮/ }).click();
  await expect(page.locator('.final-review-intro h2')).toHaveText('最后复习 · 第 2 轮');
  await expect(page.locator('.answer-grid .word-card')).toHaveCount(2);

  const round2 = page.locator('.answer-grid .word-card');
  await round2.nth(0).locator('.answer-btn--yes').click();
  await expect(round2.nth(0).locator('.answer-btn--yes')).toHaveClass(/is-on/);
  await round2.nth(1).locator('.answer-btn--no').click();
  await expect(round2.nth(1).locator('.answer-btn--no')).toHaveClass(/is-on/);
  await page.getByRole('button', { name: /完成第 2 轮/ }).click();
  await expect(page.locator('.final-review-intro h2')).toHaveText('最后复习 · 第 3 轮');
  await expect(page.locator('.answer-grid .word-card')).toHaveCount(1);

  await page.locator('.answer-grid .word-card').first().locator('.answer-btn--yes').click();
  await expect(page.locator('.answer-grid .word-card').first().locator('.answer-btn--yes')).toHaveClass(/is-on/);
  await page.getByRole('button', { name: /完成第 3 轮/ }).click();

  // ---- 报告：首测统计保留，附最后复习摘要与轮次表 ----
  await expect(page.locator('.report__title')).toHaveText('学习测试报告');
  await expect(page.locator('.report__desc')).toContainText('首测忘记的 2 个词进入最后复习，共完成 3 轮');
  expect(await page.locator('.report-stat__value').allInnerTexts()).toEqual(['3', '2', '5']);
  expect(await page.locator('.report__final-item strong').allInnerTexts()).toEqual(['2', '3', '0']);
  await expect(page.locator('.final-review-table tbody tr')).toHaveCount(3);
  await expect(page.locator('.forgot-list__word')).toHaveCount(2);
  await expect(page.locator('.report__forgot h2')).toHaveText('首测忘记的词');

  await page.getByRole('button', { name: /确定，返回学习首页/ }).click();
  await expect(page).toHaveURL(/\/learn$/);

  // ---- 学完后可开始复习：5 个今日词，完成复习出报告 ----
  await page.waitForSelector('.home-actionbar');
  await page.getByRole('button', { name: /开始复习/ }).click();
  await expect(page).toHaveURL(/\/review\/session\//);
  await expect(page.locator('.answer-grid .word-card')).toHaveCount(5);
  for (let i = 0; i < 5; i++) {
    const card = page.locator('.answer-grid .word-card').nth(i);
    await card.locator('.answer-btn--yes').click();
    await expect(card.locator('.answer-btn--yes')).toHaveClass(/is-on/);
  }
  await page.getByRole('button', { name: /完成复习/ }).click();
  await expect(page.locator('.report__title')).toHaveText('复习报告');
  await expect(page.locator('.report__desc')).toContainText('不安排重学或重测');
});
