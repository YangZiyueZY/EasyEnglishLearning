/**
 * Frontend resource & experience acceptance tests for the resource optimization.
 *
 * Run ONLY against a staging / newly deployed container (never legacy production):
 *   BASE_URL=http://127.0.0.1:3101 pnpm exec playwright test --config playwright.perf.config.ts
 *
 * Auth for lazy-route / wordbook tests:
 *   - Uses EE_BENCH_COOKIE if provided, or PERF_E2E_USERNAME / PERF_E2E_PASSWORD login;
 *   - Otherwise registers a disposable random user via /api/auth/register (same pattern
 *     as e2e/wordbooks.spec.ts). That writes a test user to the target DB, another reason
 *     never to point this suite at legacy production.
 */
import { test, expect, type Page, type BrowserContext, type Route } from '@playwright/test';

type MetricResource = {
  name: string;
  initiatorType: string;
  transferSize: number;
  encodedBodySize: number;
};

async function authContext(browser: import('@playwright/test').Browser, baseURL: string): Promise<{ context: BrowserContext; dispose: () => Promise<void> }> {
  const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', serviceWorkers: 'block' });
  const cookie = process.env.EE_BENCH_COOKIE;
  if (cookie) {
    const domain = new URL(baseURL).hostname;
    const pairs = cookie.split(';').map((s) => s.trim()).filter((s) => s.includes('='));
    await context.addCookies(pairs.map((pair) => {
      const idx = pair.indexOf('=');
      return { name: pair.slice(0, idx).trim(), value: pair.slice(idx + 1).trim(), domain, path: '/' };
    }));
    return { context, dispose: async () => { await context.close(); } };
  }
  const headers = { 'X-Requested-With': 'easily-english' };
  const envUser = process.env.PERF_E2E_USERNAME;
  const envPass = process.env.PERF_E2E_PASSWORD;
  const username = envUser || 'e2e_perf_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const password = envPass || 'PerfTest123!';
  const url = baseURL + (envUser ? '/api/auth/login' : '/api/auth/register');
  const resp = await context.request.post(url, { headers, data: { username, password } });
  if (!resp.ok()) {
    const body = await resp.text();
    await context.close();
    throw new Error(`Perf auth failed (${resp.status()}): ${body.slice(0, 200)}. Set EE_BENCH_COOKIE or PERF_E2E_USERNAME/PERF_E2E_PASSWORD.`);
  }
  return { context, dispose: async () => { await context.close(); } };
}

test.describe('resource optimization acceptance', () => {
  test('a) cold /login assets: gzip/br, font budget <=2 & <=50KB, total <=400KB, CLS <=0.05', async ({ browser, baseURL }, testInfo) => {
    const context = await browser.newContext({
      baseURL: baseURL!,
      viewport: { width: 1440, height: 1000 },
      locale: 'zh-CN',
      serviceWorkers: 'block',
    });
    await context.addInitScript(() => {
      (window as unknown as { __perfCls: number }).__perfCls = 0;
      try {
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const e = entry as PerformanceEntry & { hadRecentInput?: boolean; value?: number };
            if (!e.hadRecentInput) (window as unknown as { __perfCls: number }).__perfCls += e.value || 0;
          }
        });
        obs.observe({ type: 'layout-shift', buffered: true } as PerformanceObserverInit);
      } catch {
        // Older browsers without layout-shift support leave CLS at 0.
      }
    });

    const page = await context.newPage();
    const responseHeaders = new Map<string, Record<string, string>>();
    page.on('response', (resp) => {
      const u = resp.url();
      if (/\.(js|css)(\?|$)/i.test(u) || resp.request().resourceType() === 'document') {
        void resp.allHeaders().then((h) => responseHeaders.set(u, h)).catch(() => undefined);
      }
    });

    await page.goto('/login', { waitUntil: 'networkidle' });
    await expect(page.locator('.login-page').first()).toBeVisible();
    await page.waitForTimeout(1000);

    const metrics = await page.evaluate(() => {
      const navs = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
      const resources = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
      const list: MetricResource[] = resources.map((r) => ({
        name: r.name,
        initiatorType: r.initiatorType,
        transferSize: r.transferSize,
        encodedBodySize: r.encodedBodySize,
      }));
      if (navs[0]) {
        list.push({ name: navs[0].name, initiatorType: 'navigation', transferSize: navs[0].transferSize, encodedBodySize: navs[0].encodedBodySize });
      }
      return { resources: list, cls: (window as unknown as { __perfCls?: number }).__perfCls ?? 0 };
    });

    const effectiveBytes = (r: MetricResource) => (r.transferSize > 0 ? r.transferSize : r.encodedBodySize + 300);
    const isJs = (r: MetricResource) => /\.js(\?|$)/i.test(r.name) || r.initiatorType === 'script';
    const isCss = (r: MetricResource) => /\.css(\?|$)/i.test(r.name) || (r.initiatorType === 'link' && /\.css/i.test(r.name));
    const isFont = (r: MetricResource) => /\.(woff2?|ttf|otf)(\?|$)/i.test(r.name) || r.initiatorType === 'font';
    const isImage = (r: MetricResource) => r.initiatorType === 'img' || /\.(png|jpe?g|gif|webp|avif|svg|ico)(\?|$)/i.test(r.name);
    const isHtml = (r: MetricResource) => r.initiatorType === 'navigation';

    const jsResources = metrics.resources.filter(isJs);
    const cssResources = metrics.resources.filter(isCss);
    const fonts = metrics.resources.filter(isFont);
    const firstScreen = metrics.resources.filter((r) => isJs(r) || isCss(r) || isFont(r) || isImage(r) || isHtml(r));

    const missingEncoding: string[] = [];
    for (const r of [...jsResources, ...cssResources]) {
      const h = responseHeaders.get(r.name) || {};
      const encoding = (h['content-encoding'] || '').toLowerCase();
      if (!encoding.includes('gzip') && !encoding.includes('br')) missingEncoding.push(r.name);
    }

    const fontBytes = fonts.reduce((s, r) => s + effectiveBytes(r), 0);
    const totalBytes = firstScreen.reduce((s, r) => s + effectiveBytes(r), 0);
    const summary = {
      jsCount: jsResources.length,
      cssCount: cssResources.length,
      missingEncoding,
      fontCount: fonts.length,
      fontBytes,
      firstScreenCount: firstScreen.length,
      totalTransferBytes: totalBytes,
      cls: metrics.cls,
      fontUrls: fonts.map((f) => f.name.split('/').pop()),
    };
    await testInfo.attach('cold-login-perf-metrics.json', { body: JSON.stringify(summary, null, 2), contentType: 'application/json' });
    console.log('Cold /login metrics:', JSON.stringify(summary));

    await context.close();

    expect(jsResources.length).toBeGreaterThan(0);
    expect(cssResources.length).toBeGreaterThan(0);
    expect(missingEncoding, 'Main JS/CSS responses must carry Content-Encoding gzip or br').toEqual([]);
    expect(fonts.length, 'First-screen font request count').toBeLessThanOrEqual(2);
    expect(fontBytes, 'First-screen font transfer bytes').toBeLessThanOrEqual(50 * 1024);
    expect(totalBytes, 'Cold first-screen HTML+JS+CSS+font+image transfer bytes').toBeLessThanOrEqual(400 * 1024);
    expect(metrics.cls, 'Cumulative Layout Shift').toBeLessThanOrEqual(0.05);
  });

  test('b1) lazy route switching keeps main navigation / top bar visible', async ({ browser, baseURL }) => {
    const base = baseURL!;
    const { context, dispose } = await authContext(browser, base);
    try {
      const page = await context.newPage();
      await page.goto('/learn', { waitUntil: 'networkidle' });
      const topnav = page.locator('.topnav').first();
      await expect(topnav).toBeVisible();

      // Slow down lazy JS chunks AFTER initial page load so any regression that hides
      // the layout during Suspense fallback is observable.
      let slowChunks = true;
      await page.route('**/*.js', async (route: Route) => {
        if (slowChunks && route.request().url().includes('/assets/')) {
          await new Promise((r) => setTimeout(r, 1200));
        }
        await route.continue().catch(() => undefined);
      });

      await page.locator('.topnav a[href="/wordbooks"]').first().click();
      const deadline = Date.now() + 15000;
      let sawRouteLoaded = false;
      while (Date.now() < deadline) {
        expect(await topnav.isVisible(), 'topnav must remain visible during lazy route chunk load').toBeTruthy();
        if (await page.getByRole('heading', { name: '词库中心' }).isVisible().catch(() => false)) {
          sawRouteLoaded = true;
          break;
        }
        await page.waitForTimeout(100);
      }
      slowChunks = false;
      expect(sawRouteLoaded, 'lazy /wordbooks route should finish loading').toBeTruthy();
      await expect(topnav).toBeVisible();
      await expect(page.getByRole('heading', { name: '词库中心' })).toBeVisible();
    } finally {
      await dispose();
    }
  });

  test('b2) /api/site hanging >10s must not leave page in permanent LOADING', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL: baseURL!, viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
    const page = await context.newPage();
    const pending: Route[] = [];
    // Hold /api/site indefinitely (far beyond the 10s budget) without fulfilling or aborting.
    await page.route((url) => url.pathname === '/api/site', (route) => {
      pending.push(route);
    });

    try {
      const t0 = Date.now();
      await page.goto('/login', { waitUntil: 'domcontentloaded', timeout: 20000 });
      await expect(page.locator('.login-page').first()).toBeVisible({ timeout: 10000 });
      const elapsedMs = Date.now() - t0;
      expect(elapsedMs).toBeLessThan(10000);
      // Login UI must be interactive (username + password inputs), not just static HTML shell.
      await expect(page.locator('.login-page input').first()).toBeVisible();
      // Still hanging server-side: keep holding for another moment and confirm UI stays.
      expect(pending.length, 'test intends /api/site to remain unresolved').toBeGreaterThanOrEqual(1);
      await page.waitForTimeout(500);
      await expect(page.locator('.login-page').first()).toBeVisible();
    } finally {
      for (const r of pending) await r.abort().catch(() => undefined);
      await context.close();
    }
  });

  test('c) wordbook downloading polling pauses while page is hidden (15s)', async ({ browser, baseURL }) => {
    const base = baseURL!;
    const { context, dispose } = await authContext(browser, base);
    try {
      const page = await context.newPage();
      const wbRequests: number[] = [];
      await page.route((url) => url.pathname === '/api/wordbooks', async (route) => {
        if (route.request().method() !== 'GET') {
          // Never allow mutating refresh during a resource test.
          await route.abort().catch(() => undefined);
          return;
        }
        wbRequests.push(Date.now());
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            manifest: { source: 'local', fetchedAt: null, stale: false },
            catalog: [{
              slug: 'perf-mock-cet4',
              title: '性能测试模拟词库',
              description: 'mocked downloading status for polling test',
              sourceBookId: null,
              sortOrder: 1,
              version: '1.0.0',
              zipUrl: '',
              sha256: null,
              fileSize: 1000,
              wordCount: 100,
              status: 'downloading',
              bankId: null,
              downloadedAt: null,
              lastError: null,
              updateAvailable: false,
              bankWordCount: null,
            }],
            customBanks: [],
          }),
        });
      });
      // Safety: abort catalog refresh calls so the test never triggers real downloads.
      await page.route('**/api/wordbooks/refresh', (route) => route.abort());

      await page.goto('/wordbooks', { waitUntil: 'networkidle' });
      await expect(page.getByRole('heading', { name: '词库中心' })).toBeVisible();
      // Confirm downloading UI rendered and foreground polling works (3s interval).
      await expect(page.getByText(/后台导入中|后台更新中/).first()).toBeVisible();
      await page.waitForTimeout(3800);
      expect(wbRequests.length).toBeGreaterThanOrEqual(2);

      // Simulate hidden state. In headless Chromium simply opening another tab does not
      // always transition document.visibilityState, so we ALSO override visibilityState
      // and dispatch visibilitychange. If the page polls via document.visibilityState /
      // visibilitychange events, this exercises that guard deterministically.
      const other = await context.newPage();
      await other.goto('about:blank');
      await other.bringToFront();
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
      });

      const hiddenStart = Date.now();
      await page.waitForTimeout(15000);
      const duringHidden = wbRequests.filter((t) => t >= hiddenStart);
      expect(duringHidden, `Expected 0 /api/wordbooks requests while hidden for 15s, got ${duringHidden.length}`).toEqual([]);
      await other.close();
    } finally {
      await dispose();
    }
  });
});
