import { test, expect } from '@playwright/test';

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';
const ADMIN_USERNAME = (process.env.E2E_ADMIN_USERNAME || '').trim();
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD || '';
const CSRF = { 'X-Requested-With': 'easily-english' };
const VIEWPORT = { width: 1440, height: 1000 };

test('管理后台：仅 Admin 可进入，账号管理与站点设置', async ({ request, browser }) => {
  test.skip(!ADMIN_USERNAME || !ADMIN_PASSWORD, '需要 E2E_ADMIN_USERNAME / E2E_ADMIN_PASSWORD 指向一个启用中的 Admin 账号');
  const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const normalName = 'e2e_adm_normal_' + stamp;
  const targetName = 'e2e_adm_target_' + stamp;

  // 普通账号：可以注册，但 /admin 显示无权访问，管理登录页拒绝。
  const reg = await request.post(BASE + '/api/auth/register', {
    headers: CSRF,
    data: { username: normalName, password: 'password123' },
  });
  expect(reg.ok()).toBeTruthy();
  const normalState = await request.storageState();
  const normalCtx = await browser.newContext({ storageState: normalState, baseURL: BASE, viewport: VIEWPORT, locale: 'zh-CN' });
  const normalPage = await normalCtx.newPage();
  await normalPage.goto(BASE + '/admin');
  await expect(normalPage.getByRole('heading', { name: '需要管理员权限' })).toBeVisible();
  await normalPage.goto(BASE + '/admin/login');
  await expect(normalPage.getByRole('heading', { name: '管理员登录' })).toBeVisible();
  await normalPage.locator('input[autocomplete="username"]').fill(normalName);
  await normalPage.locator('input[autocomplete="current-password"]').fill('password123');
  await normalPage.getByRole('button', { name: /登录管理后台/ }).click();
  await expect(normalPage.locator('.form__error')).toContainText('仅管理员');

  const context = await browser.newContext({ baseURL: BASE, viewport: VIEWPORT, locale: 'zh-CN' });
  const page = await context.newPage();
  let originalSettings: Record<string, unknown> | null = null;
  let adminReady = false;

  try {
    // Admin 独立登录入口。
    await page.goto(BASE + '/admin/login');
    await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
    await page.locator('input[autocomplete="username"]').fill(ADMIN_USERNAME);
    await page.locator('input[autocomplete="current-password"]').fill(ADMIN_PASSWORD);
    await page.getByRole('button', { name: /登录管理后台/ }).click();
    await page.waitForURL(BASE + '/admin');
    await expect(page.getByRole('heading', { name: '总览' })).toBeVisible();
    adminReady = true;

    const settingsRes = await context.request.get(BASE + '/api/admin/settings');
    expect(settingsRes.ok()).toBeTruthy();
    originalSettings = (await settingsRes.json()).settings as Record<string, unknown>;

    // 账号管理：创建 → 搜索 → 禁用 → 启用 → 重置密码 → 强制下线 → 删除。
    await page.goto(BASE + '/admin/users');
    await expect(page.getByRole('heading', { name: '账号管理' })).toBeVisible();
    await expect(page.locator('.admin-users, .admin-empty').first()).toBeVisible();
    await page.getByRole('button', { name: /创建账号/ }).first().click();
    const createDialog = page.getByRole('dialog', { name: '创建账号' });
    await expect(createDialog).toBeVisible();
    await createDialog.locator('input').first().fill(targetName);
    await createDialog.locator('.admin-pass input').fill('TargetPass12345');
    await createDialog.getByRole('button', { name: '创建账号' }).click();
    await expect(page.getByText('已创建账号').first()).toBeVisible();

    await page.locator('input[placeholder^="搜索用户名"]').fill(targetName);
    await page.locator('.admin-toolbar button[type="submit"]').click();
    const row = page.locator('.admin-user', { hasText: targetName });
    await expect(row).toBeVisible();

    await row.getByRole('button', { name: '禁用', exact: true }).click();
    const disableDialog = page.getByRole('dialog', { name: '禁用账号' });
    await disableDialog.getByRole('button', { name: '确认禁用' }).click();
    await expect(row.getByText('已禁用')).toBeVisible();

    await row.getByRole('button', { name: '启用', exact: true }).click();
    await expect(row.getByRole('button', { name: '禁用', exact: true })).toBeVisible();

    await row.getByRole('button', { name: '重置密码', exact: true }).click();
    const resetDialog = page.getByRole('dialog', { name: '重置密码' });
    const pwInputs = resetDialog.locator('input[autocomplete="new-password"]');
    await pwInputs.nth(0).fill('TargetNew12345');
    await pwInputs.nth(1).fill('TargetNew12345');
    await resetDialog.getByRole('button', { name: '重置密码', exact: true }).click();
    await expect(page.getByText(/已重置/).first()).toBeVisible();

    await row.getByRole('button', { name: '强制下线', exact: true }).click();
    const logoutDialog = page.getByRole('dialog', { name: '强制下线' });
    await logoutDialog.getByRole('button', { name: '确认强制下线' }).click();
    await expect(page.getByText(/已强制/).first()).toBeVisible();

    await row.getByRole('button', { name: '删除', exact: true }).click();
    const deleteDialog = page.getByRole('dialog', { name: '删除账号' });
    await deleteDialog.getByLabel('输入要删除的用户名以确认').fill(targetName);
    await deleteDialog.getByRole('button', { name: '确认删除' }).click();
    await expect(page.locator('.admin-user', { hasText: targetName })).toHaveCount(0);

    // 网站设置：保存公告 → 主站公告生效 → 恢复原设置。
    await page.goto(BASE + '/admin/settings');
    await expect(page.getByRole('heading', { name: '网站设置' })).toBeVisible();
    const marker = 'E2E 站点公告 ' + stamp;
    await page.getByLabel(/站点公告/).fill(marker);
    await page.getByRole('button', { name: '保存修改' }).click();
    await expect(page.getByText('站点设置已保存').first()).toBeVisible();
    const publicSite = await (await context.request.get(BASE + '/api/site')).json();
    expect(publicSite.site.announcement).toBe(marker);
    await page.goto(BASE + '/learn');
    await expect(page.getByText(marker).first()).toBeVisible();
  } finally {
    if (originalSettings && adminReady) {
      const patch = { ...originalSettings };
      delete patch.updatedAt;
      await context.request.patch(BASE + '/api/admin/settings', { headers: CSRF, data: patch }).catch(() => undefined);
    }
    if (adminReady) {
      for (const name of [targetName, normalName]) {
        const list = await context.request.get(BASE + '/api/admin/users?q=' + encodeURIComponent(name)).catch(() => null);
        if (!list || !list.ok()) continue;
        const data = await list.json();
        for (const user of data.users as Array<{ id: number; username: string }>) {
          if (user.username === name) {
            await context.request.delete(BASE + '/api/admin/users/' + user.id, { headers: CSRF }).catch(() => undefined);
          }
        }
      }
    }
    await normalCtx.close();
    await context.close();
  }
});
