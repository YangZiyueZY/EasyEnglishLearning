import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';

const SCREEN_DIR = process.env.E2E_SCREEN_DIR || '/tmp/qa-e2e-screens';
fs.mkdirSync(SCREEN_DIR, { recursive: true });

const PALETTES = [
  { key: 'valley', label: '谷地黄', signal: '#fff500' },
  { key: 'wuling', label: '武陵青', signal: '#14d0d0' },
  { key: 'ember', label: '重燃赤', signal: '#ff3b2e' },
  { key: 'abyss', label: '浸蓝', signal: '#7d6fff' },
  { key: 'foundation', label: '基石蓝', signal: '#4b93ff' },
] as const;

function rgbOf(color: string): [number, number, number] {
  const value = color.trim();
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    const full = hex.length === 3 ? hex.split('').map((c) => c + c).join('') : hex;
    const n = Number.parseInt(full, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const match = value.match(/rgba?\(([^)]+)\)/);
  if (match) {
    const parts = match[1].split(',').map((p) => Number.parseFloat(p));
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
  }
  throw new Error('无法解析颜色：' + color);
}

function luminance(color: string): number {
  const [r, g, b] = rgbOf(color).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(fg: string, bg: string): number {
  const a = luminance(fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function hexToRgb(hex: string): string {
  const [r, g, b] = rgbOf(hex);
  return `rgb(${r}, ${g}, ${b})`;
}

async function cssVar(page: Page, name: string): Promise<string> {
  return page.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name);
}

/** Computed time values are normalised to seconds when short (210ms -> ".21s"); compare in ms. */
function timeMs(value: string): number {
  const v = value.trim();
  if (v.endsWith('ms')) return Number.parseFloat(v);
  if (v.endsWith('s')) return Number.parseFloat(v) * 1000;
  return Number.NaN;
}

async function chooseOption(page: Page, trigger: string, optionName: RegExp): Promise<void> {
  const control = page.locator(trigger);
  // Scroll first and let the scroll event settle: the menu closes on scroll, so clicking
  // in the same tick as Playwright's auto-scroll would immediately dismiss it.
  await control.scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await control.click();
  await expect(page.getByRole('listbox')).toBeVisible();
  await page.getByRole('option', { name: optionName }).click();
  await expect(page.getByRole('listbox')).toHaveCount(0);
}

/** 核对当前主题/配色下：正文、次要文字、强调文字、强调底文字四组对比度达到可读标准。 */
async function assertReadable(page: Page, label: string): Promise<void> {
  const vars = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const get = (name: string) => cs.getPropertyValue(name).trim();
    return {
      theme: document.documentElement.dataset.theme,
      paper: get('--paper'), ink: get('--ink'), ink2: get('--ink-2'),
      signal: get('--signal'), signalStrong: get('--signal-strong'), onSignal: get('--on-signal'),
    };
  });
  const accentText = vars.theme === 'dark' ? vars.signal : vars.signalStrong;
  const pairs: Array<[string, string, string, number]> = [
    ['正文 ink/paper', vars.ink, vars.paper, 7],
    ['次要文字 ink-2/paper', vars.ink2, vars.paper, 4.5],
    ['强调文字 signal-text/paper', accentText, vars.paper, 4.5],
    ['强调底文字 on-signal/signal', vars.onSignal, vars.signal, 4.5],
  ];
  for (const [name, fg, bg, min] of pairs) {
    const ratio = contrast(fg, bg);
    expect(ratio, `${label} ${name}：${fg} on ${bg} 对比度 ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(min);
  }
}

test('设置：五套配色、深色主题、动效四档与等高线开关切换并持久化（含五色可读性）', async ({ request, browser }) => {
  const username = 'e2e_theme_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const headers = { 'X-Requested-With': 'easily-english' };
  const reg = await request.post('/api/auth/register', { headers, data: { username, password: 'password123' } });
  expect(reg.ok()).toBeTruthy();
  const boot = await reg.json();
  expect(boot.settings).toMatchObject({ theme: 'light', accentPalette: 'valley', motionLevel: 'standard', contourEnabled: true });
  const state = await request.storageState();

  const context = await browser.newContext({ storageState: state, viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  const page = await context.newPage();
  const html = page.locator('html');
  const meSettings = () => page.evaluate(async () => (await (await fetch('/api/auth/me')).json()).settings);

  await page.goto('/settings');
  await page.waitForSelector('.settings-grid');
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect(html).toHaveAttribute('data-palette', 'valley');
  await expect(html).toHaveAttribute('data-motion', 'standard');
  await expect(html).toHaveAttribute('data-contour', 'on');
  await expect(page.locator('.settings-palette__swatch')).toHaveCount(5);
  expect(await page.locator('.settings-palette__name').allInnerTexts()).toEqual(PALETTES.map((p) => p.label));
  await expect(page.locator('[data-swatch="valley"]')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => cssVar(page, '--signal')).toBe('#fff500');

  // ---- 1) 浅色下五套配色：html 属性、计算样式、服务端持久化、可读性、截图 ----
  for (const palette of PALETTES) {
    await page.locator('[data-swatch="' + palette.key + '"]').click();
    await expect(html).toHaveAttribute('data-palette', palette.key);
    await expect(page.locator('[data-swatch="' + palette.key + '"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.settings-palette__swatch[aria-pressed="true"]')).toHaveCount(1);
    await expect.poll(() => cssVar(page, '--signal')).toBe(palette.signal);
    // 真实计算样式：控件 ::after 的强调色随 data-palette 变化。
    const accentBg = await page.evaluate(() => {
      const el = document.querySelector('.settings-palette__swatch');
      return el ? getComputedStyle(el, '::after').backgroundColor : '';
    });
    expect(accentBg, 'light/' + palette.key + ' accent computed background').toBe(hexToRgb(palette.signal));
    await expect.poll(async () => (await meSettings()).accentPalette).toBe(palette.key);
    await assertReadable(page, 'light/' + palette.key);
    await page.waitForTimeout(350);
    await page.screenshot({ path: SCREEN_DIR + '/settings-light-' + palette.key + '-1440.png' });
  }
  // 刷新后持久化（最后一次为 foundation）
  await page.reload();
  await page.waitForSelector('.settings-grid');
  await expect(html).toHaveAttribute('data-palette', 'foundation');
  await expect(page.locator('[data-swatch="foundation"]')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => cssVar(page, '--signal')).toBe('#4b93ff');

  // ---- 2) 深色主题：data-theme、计算背景色、五套配色可读性与截图 ----
  await chooseOption(page, '#settings-theme', /深色/);
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(16, 17, 16)');
  for (const palette of PALETTES) {
    await page.locator('[data-swatch="' + palette.key + '"]').click();
    await expect(html).toHaveAttribute('data-palette', palette.key);
    await expect.poll(() => cssVar(page, '--signal')).toBe(palette.signal);
    await assertReadable(page, 'dark/' + palette.key);
    await page.waitForTimeout(350);
    await page.screenshot({ path: SCREEN_DIR + '/settings-dark-' + palette.key + '-1440.png' });
  }
  await page.reload();
  await page.waitForSelector('.settings-grid');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(html).toHaveAttribute('data-palette', 'foundation');
  await expect.poll(async () => (await meSettings()).theme).toBe('dark');
  // 回到浅色
  await chooseOption(page, '#settings-theme', /浅色/);
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(232, 232, 226)');

  // ---- 3) 动效强度四档：data-motion、CSS 变量/渲染计算、服务端持久化、刷新持久化 ----
  const motions = [
    { key: 'soft', name: /柔和/, enter: 210, contour: 110000 },
    { key: 'standard', name: /标准/, enter: 260, contour: 70000 },
    { key: 'lively', name: /轻快/, enter: 340, contour: 34000 },
  ] as const;
  for (const motion of motions) {
    await chooseOption(page, '#settings-motion', motion.name);
    await expect(html).toHaveAttribute('data-motion', motion.key);
    await expect.poll(async () => timeMs(await cssVar(page, '--motion-enter'))).toBe(motion.enter);
    await expect.poll(async () => timeMs(await cssVar(page, '--contour-duration'))).toBe(motion.contour);
    await expect.poll(() => page.evaluate(() => {
      const el = document.querySelector('.app-shell');
      return el ? getComputedStyle(el, '::before').animationName : '';
    })).toBe('ee-contour-drift');
    await expect.poll(async () => (await meSettings()).motionLevel).toBe(motion.key);
  }
  await chooseOption(page, '#settings-motion', /关闭/);
  await expect(html).toHaveAttribute('data-motion', 'off');
  // 关闭后全局覆盖：过渡时长压到 0.001ms，等高线不再有动画。
  await expect.poll(async () => {
    const v = await page.evaluate(() => {
      const el = document.querySelector('.settings-palette__swatch');
      return el ? getComputedStyle(el, '::after').transitionDuration : '';
    });
    return timeMs(v);
  }).toBeLessThanOrEqual(1);
  await expect.poll(() => page.evaluate(() => {
    const el = document.querySelector('.app-shell');
    return el ? getComputedStyle(el, '::before').animationName : '';
  })).toBe('none');
  await expect.poll(async () => (await meSettings()).motionLevel).toBe('off');
  // 切回轻快后刷新，确认持久化
  await chooseOption(page, '#settings-motion', /轻快/);
  await expect(html).toHaveAttribute('data-motion', 'lively');
  await page.reload();
  await page.waitForSelector('.settings-grid');
  await expect(html).toHaveAttribute('data-motion', 'lively');
  await expect.poll(async () => timeMs(await cssVar(page, '--motion-enter'))).toBe(340);
  await expect.poll(async () => (await meSettings()).motionLevel).toBe('lively');

  // ---- 4) 等高线开关：data-contour、伪元素计算样式、服务端与刷新持久化 ----
  const contourDisplay = () => page.evaluate(() => {
    const el = document.querySelector('.app-shell');
    return el ? getComputedStyle(el, '::before').display : '';
  });
  await expect(page.locator('.settings-toggle input[type=checkbox]')).toBeChecked();
  await expect.poll(contourDisplay).not.toBe('none');
  // 受控复选框要等 PATCH /api/settings 返回后才翻转，用 click 而不是 uncheck()（后者要求立即变化）。
  await page.locator('.settings-toggle input[type=checkbox]').click();
  await expect(html).toHaveAttribute('data-contour', 'off');
  await expect(page.locator('.settings-toggle input[type=checkbox]')).not.toBeChecked();
  await expect.poll(contourDisplay).toBe('none');
  await expect.poll(async () => (await meSettings()).contourEnabled).toBe(false);
  await page.reload();
  await page.waitForSelector('.settings-grid');
  await expect(html).toHaveAttribute('data-contour', 'off');
  await expect(page.locator('.settings-toggle input[type=checkbox]')).not.toBeChecked();
  await expect.poll(contourDisplay).toBe('none');
  await page.locator('.settings-toggle input[type=checkbox]').click();
  await expect(html).toHaveAttribute('data-contour', 'on');
  await expect(page.locator('.settings-toggle input[type=checkbox]')).toBeChecked();
  await expect.poll(contourDisplay).not.toBe('none');
  await expect.poll(async () => (await meSettings()).contourEnabled).toBe(true);
  await page.reload();
  await page.waitForSelector('.settings-grid');
  await expect(html).toHaveAttribute('data-contour', 'on');
  await expect(page.locator('.settings-toggle input[type=checkbox]')).toBeChecked();

  await context.close();
});
