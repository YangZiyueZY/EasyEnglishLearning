import { test, expect, type APIRequestContext } from '@playwright/test';
import fs from 'node:fs';

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';
const SCREEN_DIR = process.env.E2E_SCREEN_DIR || '/tmp/qa-e2e-screens';
fs.mkdirSync(SCREEN_DIR, { recursive: true });
const HEADERS = { 'X-Requested-With': 'easily-english' };

async function register(request: APIRequestContext, prefix: string): Promise<{ bankId: number }> {
  const username = prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const res = await request.post('/api/auth/register', { headers: HEADERS, data: { username, password: 'password123' } });
  expect(res.ok()).toBeTruthy();
  const boot = await res.json();
  return { bankId: boot.banks[0].id as number };
}

function luminance(rgb: string): number {
  const m = rgb.match(/rgba?\(([^)]+)\)/);
  if (!m) throw new Error('无法解析颜色：' + rgb);
  const [r, g, b] = m[1]!.split(',').slice(0, 3).map((v) => {
    const s = Number.parseFloat(v) / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function hexToRgb(hex: string): string {
  const n = Number.parseInt(hex.replace('#', ''), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

test('答案选中态使用主题强调色：--signal 底 / --on-signal 字 / hover --signal-deep，换配色生效且仍可改选', async ({ request, browser }) => {
  const { bankId } = await register(request, 'e2e_accent');
  const create = await request.post('/api/sessions', { headers: HEADERS, data: { kind: 'learn', bankId } });
  expect(create.ok()).toBeTruthy();
  const sessionId = (await create.json()).sessionId as number;
  const state = await request.storageState();
  const context = await browser.newContext({ storageState: state, baseURL: BASE, viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  const page = await context.newPage();

  const buttonStyle = async (selector: string) => page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, color: cs.color, weight: cs.fontWeight };
  }, selector);

  await page.goto('/learn/session/' + sessionId);
  await page.waitForSelector('.screen-list .word-card');
  const yesSel = '.screen-list .word-card .answer-btn--yes.is-on';
  const noSel = '.screen-list .word-card .answer-btn--no.is-on';
  const first = page.locator('.screen-list .word-card').first();

  // 谷地黄（默认）：选中「认识」→ --signal 底 / --on-signal 字。
  await first.locator('.answer-btn--yes').click();
  await expect(first.locator('.answer-btn--yes')).toHaveClass(/is-on/);
  await page.mouse.move(4, 4);
  await expect.poll(async () => (await buttonStyle(yesSel))?.bg ?? '').toBe('rgb(255, 245, 0)');
  await expect.poll(async () => (await buttonStyle(yesSel))?.color ?? '').toBe('rgb(16, 17, 16)');
  const valley = await buttonStyle(yesSel);
  expect(Number(valley!.weight)).toBeGreaterThanOrEqual(700);
  expect(contrast(valley!.color, valley!.bg)).toBeGreaterThanOrEqual(4.5);
  const vars = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return { signal: cs.getPropertyValue('--signal').trim(), onSignal: cs.getPropertyValue('--on-signal').trim(), deep: cs.getPropertyValue('--signal-deep').trim() };
  });
  expect(vars).toEqual({ signal: '#fff500', onSignal: '#101110', deep: '#e8e000' });

  // hover：切到 --signal-deep（谷地黄 #e8e000）。
  await first.locator('.answer-btn--yes').hover();
  await expect.poll(async () => (await buttonStyle(yesSel))?.bg ?? '').toBe('rgb(232, 224, 0)');
  await page.mouse.move(4, 4);

  // 仍可改选：改点「不认识」→ 新选中也使用强调色，旧选中恢复普通样式。
  await first.locator('.answer-btn--no').click();
  await expect(first.locator('.answer-btn--no')).toHaveClass(/is-on/);
  await expect(first.locator('.answer-btn--yes')).not.toHaveClass(/is-on/);
  await page.mouse.move(4, 4);
  await expect.poll(async () => (await buttonStyle(noSel))?.bg ?? '').toBe('rgb(255, 245, 0)');
  await expect.poll(async () => (await buttonStyle('.screen-list .word-card .answer-btn--yes'))!.bg).not.toBe('rgb(255, 245, 0)');

  // 武陵青（浅色）：选中态跟随 --signal / --signal-deep。
  expect((await request.patch('/api/settings', { headers: HEADERS, data: { accentPalette: 'wuling' } })).ok()).toBeTruthy();
  await page.reload();
  await page.waitForSelector('.screen-list .word-card');
  const card2 = page.locator('.screen-list .word-card').first();
  await card2.locator('.answer-btn--yes').click();
  await expect(card2.locator('.answer-btn--yes')).toHaveClass(/is-on/);
  await page.mouse.move(4, 4);
  await expect.poll(async () => (await buttonStyle(yesSel))?.bg ?? '').toBe('rgb(20, 208, 208)');
  await expect.poll(async () => (await buttonStyle(yesSel))?.color ?? '').toBe('rgb(16, 17, 16)');
  const wuling = await buttonStyle(yesSel);
  expect(wuling!.color).toBe('rgb(16, 17, 16)');
  expect(contrast(wuling!.color, wuling!.bg)).toBeGreaterThanOrEqual(4.5);
  await card2.locator('.answer-btn--yes').hover();
  await expect.poll(async () => (await buttonStyle(yesSel))?.bg ?? '').toBe('rgb(16, 184, 184)');
  await page.mouse.move(4, 4);

  // 深色 + 重燃赤：选中态仍然清晰可读（红底深色字，对比度 ≥ 4.5）。
  expect((await request.patch('/api/settings', { headers: HEADERS, data: { theme: 'dark', accentPalette: 'ember' } })).ok()).toBeTruthy();
  await page.reload();
  await page.waitForSelector('.screen-list .word-card');
  const card3 = page.locator('.screen-list .word-card').first();
  await card3.locator('.answer-btn--no').click();
  await expect(card3.locator('.answer-btn--no')).toHaveClass(/is-on/);
  await page.mouse.move(4, 4);
  await expect.poll(async () => (await buttonStyle(noSel))?.bg ?? '').toBe('rgb(255, 59, 46)');
  // 深色主题下 --on-signal 由 app.css 的 dark 变量覆盖为 #161616；以页面实际计算值为准。
  const onSignal = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--on-signal').trim());
  await expect.poll(async () => (await buttonStyle(noSel))?.color ?? '').toBe(hexToRgb(onSignal));
  const ember = await buttonStyle(noSel);
  expect(ember!.color).toBe(hexToRgb(onSignal));
  expect(contrast(ember!.color, ember!.bg)).toBeGreaterThanOrEqual(4.5);
  await card3.locator('.answer-btn--no').hover();
  await expect.poll(async () => (await buttonStyle(noSel))?.bg ?? '').toBe('rgb(255, 95, 77)');
  await page.mouse.move(4, 4);

  await page.screenshot({ path: SCREEN_DIR + '/answer-accent-dark-ember-1440.png' });
  await request.patch('/api/settings', { headers: HEADERS, data: { theme: 'light', accentPalette: 'valley' } });
  await context.close();
});

test('移动端等高线：≤900 absolute 随文档且关闭 drift；桌面 fixed + drift；会话页同样生效', async ({ request, browser }) => {
  const { bankId } = await register(request, 'e2e_contour');
  const create = await request.post('/api/sessions', { headers: HEADERS, data: { kind: 'learn', bankId } });
  expect(create.ok()).toBeTruthy();
  const sessionId = (await create.json()).sessionId as number;
  const state = await request.storageState();
  const context = await browser.newContext({ storageState: state, baseURL: BASE, viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const page = await context.newPage();

  const pseudo = (selector: string, pseudoEl: '::before' | '::after') => page.evaluate(([sel, pe]) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const cs = getComputedStyle(el, pe);
    return { position: cs.position, display: cs.display, animationName: cs.animationName, opacity: cs.opacity };
  }, [selector, pseudoEl] as const);

  // 桌面：fixed + drift。
  await page.goto('/learn');
  await page.waitForSelector('.learn-hero');
  let shell = await pseudo('.app-shell', '::before');
  expect(shell!.position).toBe('fixed');
  expect(shell!.animationName).toBe('ee-contour-drift');
  expect(shell!.display).not.toBe('none');
  expect((await pseudo('.app-shell', '::after'))!.position).toBe('fixed');

  // 会话页（.session-page，独立布局）在桌面也是 fixed + drift。
  await page.goto('/learn/session/' + sessionId);
  await page.waitForSelector('.screen-list .word-card');
  let sessionBefore = await pseudo('.session-page', '::before');
  expect(sessionBefore!.position).toBe('fixed');
  expect(sessionBefore!.animationName).toBe('ee-contour-drift');
  await page.screenshot({ path: SCREEN_DIR + '/contour-session-desktop-1440.png' });

  // 768（≤900，仍在会话页）：absolute、无 drift；水印仍显示（>760）。
  await page.setViewportSize({ width: 768, height: 1024 });
  await expect.poll(async () => (await pseudo('.session-page', '::before'))?.position ?? '').toBe('absolute');
  sessionBefore = await pseudo('.session-page', '::before');
  expect(sessionBefore!.animationName).toBe('none');
  const sessionAfter768 = await pseudo('.session-page', '::after');
  expect(sessionAfter768!.position).toBe('absolute');
  expect(sessionAfter768!.display).not.toBe('none');

  // 首页 .app-shell 在 768 同样 absolute、无 drift。
  await page.goto('/learn');
  await page.waitForSelector('.learn-hero');
  await expect.poll(async () => (await pseudo('.app-shell', '::before'))?.position ?? '').toBe('absolute');
  shell = await pseudo('.app-shell', '::before');
  expect(shell!.animationName).toBe('none');
  const after768 = await pseudo('.app-shell', '::after');
  expect(after768!.position).toBe('absolute');
  expect(after768!.display).not.toBe('none');
  await page.screenshot({ path: SCREEN_DIR + '/contour-learn-mobile-768.png' });

  // 390（≤760）：absolute、无 drift；水印隐藏。
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(async () => (await pseudo('.app-shell', '::before'))?.position ?? '').toBe('absolute');
  shell = await pseudo('.app-shell', '::before');
  expect(shell!.animationName).toBe('none');
  const after390 = await pseudo('.app-shell', '::after');
  expect(after390!.position).toBe('absolute');
  expect(after390!.display).toBe('none');
  await page.screenshot({ path: SCREEN_DIR + '/contour-learn-mobile-390.png' });

  // 会话页（390）：absolute、无 drift；水印隐藏；背景随文档滚动、页面无横向溢出。
  await page.goto('/learn/session/' + sessionId);
  await page.waitForSelector('.screen-list .word-card');
  await expect.poll(async () => (await pseudo('.session-page', '::before'))?.position ?? '').toBe('absolute');
  expect((await pseudo('.session-page', '::before'))!.animationName).toBe('none');
  const sessionAfter390 = await pseudo('.session-page', '::after');
  expect(sessionAfter390!.position).toBe('absolute');
  expect(sessionAfter390!.display).toBe('none');
  const docMetrics = await page.evaluate(() => {
    window.scrollTo(0, 600);
    return { docH: document.documentElement.scrollHeight, innerW: window.innerWidth, docW: document.documentElement.scrollWidth };
  });
  expect(docMetrics.docH).toBeGreaterThan(900);
  await page.waitForTimeout(250);
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  const afterScroll = await page.evaluate(() => ({ innerW: window.innerWidth, docW: document.documentElement.scrollWidth }));
  expect(afterScroll.docW).toBeLessThanOrEqual(afterScroll.innerW + 1);
  expect((await pseudo('.session-page', '::before'))!.position).toBe('absolute');
  await page.screenshot({ path: SCREEN_DIR + '/contour-session-mobile-390.png' });

  // 回到桌面视口：会话页与首页都恢复 fixed + drift。
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(async () => (await pseudo('.session-page', '::before'))?.position ?? '').toBe('fixed');
  expect((await pseudo('.session-page', '::before'))!.animationName).toBe('ee-contour-drift');
  await page.goto('/learn');
  await page.waitForSelector('.learn-hero');
  await expect.poll(async () => (await pseudo('.app-shell', '::before'))?.position ?? '').toBe('fixed');
  expect((await pseudo('.app-shell', '::before'))!.animationName).toBe('ee-contour-drift');
  await context.close();
});
