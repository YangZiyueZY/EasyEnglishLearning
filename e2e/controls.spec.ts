import { test, expect } from '@playwright/test';

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';

test('自绘下拉框、日期选择器与复选框（不依赖浏览器原生控件）', async ({ request, browser }) => {
  const username = 'e2e_controls_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const headers = { 'X-Requested-With': 'easily-english' };
  const reg = await request.post('/api/auth/register', { headers, data: { username, password: 'password123' } });
  expect(reg.ok()).toBeTruthy();
  const boot = await reg.json();
  const bankId = boot.banks[0].id;
  const home = await (await request.get('/api/banks/' + bankId + '/home')).json();
  const state = await request.storageState();
  const context = await browser.newContext({
    storageState: state,
    baseURL: BASE,
    viewport: { width: 1440, height: 1000 },
    locale: 'zh-CN',
  });
  const page = await context.newPage();

  // Settings: custom select replaces the native select; selection persists.
  await page.goto(BASE + '/settings');
  await expect(page.locator('#settings-audio-source')).toBeVisible();
  await expect(page.locator('select')).toHaveCount(0);
  await page.locator('#settings-audio-source').click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.getByRole('option', { name: /百度/ }).click();
  await expect(page.locator('#settings-audio-source')).toContainText('百度');
  await page.reload();
  await expect(page.locator('#settings-audio-source')).toContainText('百度');

  // Command-bar bank switch uses dark custom listbox.
  await page.locator('.bank-switch .select-menu__trigger').click();
  await expect(page.locator('.select-menu__panel--dark')).toBeVisible();
  await expect(page.locator('.select-menu__panel--dark [role=option]').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.select-menu__panel--dark')).toHaveCount(0);

  // Print date picker: no native input[type=date]; pick a day from previous month.
  const [year, month] = String(home.today).split('-').map(Number);
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const picked = prevYear + '-' + String(prevMonth).padStart(2, '0') + '-15';
  await page.goto(BASE + '/print?date=' + home.today + '&ipa=1');
  await expect(page.locator('#print-date')).toBeVisible();
  await expect(page.locator('input[type=date]')).toHaveCount(0);
  await page.locator('#print-date').click();
  await expect(page.locator('.date-picker__panel')).toBeVisible();
  await expect(page.locator('.date-picker__weekday')).toHaveCount(7);
  await page.getByRole('button', { name: '上个月' }).click();
  await page.locator('.date-picker__day[data-date="' + picked + '"]').click();
  await expect(page.locator('.date-picker__panel')).toHaveCount(0);
  await expect(page.locator('#print-date')).toContainText(picked);
  await expect(page).toHaveURL(new RegExp('date=' + picked));

  // Custom checkbox keeps native checked semantics while appearance is reset.
  const checkbox = page.locator('.print-controls input[type=checkbox]');
  await expect(checkbox).toBeChecked();
  expect(await checkbox.evaluate((el) => getComputedStyle(el).appearance)).toBe('none');
  await checkbox.uncheck();
  await expect(checkbox).not.toBeChecked();
  await context.close();
});
