import { test, expect } from '@playwright/test';
import fs from 'node:fs';

test('API 完成学习后，个人主页统计与 A4 PDF 导出', async ({ request, browser }) => {
  const username = 'e2e_pdf_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const headers = { 'X-Requested-With': 'easily-english' };
  const reg = await request.post('/api/auth/register', { headers, data: { username, password: 'password123' } });
  expect(reg.ok()).toBeTruthy();
  const boot = await reg.json();
  const bankId = boot.banks[0].id;
  const state = await request.storageState();
  const home = await (await request.get('/api/banks/' + bankId + '/home')).json();

  const create = await request.post('/api/sessions', { headers, data: { kind: 'learn', bankId } });
  expect(create.ok()).toBeTruthy();
  const sessionId = (await create.json()).sessionId;
  const snapshot = await (await request.get('/api/sessions/' + sessionId)).json();
  const words = snapshot.screening.items.slice(0, 7);
  for (const w of words) {
    const res = await request.post('/api/sessions/' + sessionId + '/screen', { headers, data: { wordId: w.id, decision: 'unknown' } });
    expect(res.ok()).toBeTruthy();
  }
  expect((await request.post('/api/sessions/' + sessionId + '/start-recognize', { headers, data: {} })).ok()).toBeTruthy();
  for (const w of words) {
    const res = await request.post('/api/sessions/' + sessionId + '/heard', { headers, data: { wordId: w.id } });
    expect(res.ok()).toBeTruthy();
  }
  expect((await request.post('/api/sessions/' + sessionId + '/start-test', { headers, data: {} })).ok()).toBeTruthy();
  for (const w of words) {
    expect((await request.post('/api/sessions/' + sessionId + '/answer', { headers, data: { wordId: w.id, result: 'known' } })).ok()).toBeTruthy();
  }
  expect((await request.post('/api/sessions/' + sessionId + '/complete', { headers, data: {} })).ok()).toBeTruthy();

  const context = await browser.newContext({ storageState: state, acceptDownloads: true, viewport: { width: 1440, height: 1000 } });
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

  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 60000 }),
    page.getByRole('button', { name: /导出 PDF/ }).click(),
  ]);
  const filePath = await download.path();
  expect(filePath).toBeTruthy();
  const buf = fs.readFileSync(filePath as string);
  expect(buf.length).toBeGreaterThan(5000);
  expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  expect(download.suggestedFilename()).toBe('words-' + home.today + '.pdf');
  await context.close();
});
