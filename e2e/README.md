# E2E 测试

使用 Playwright + 系统 Chromium，对真实运行中的 API + 已构建前端做冒烟。

前置条件：

1. 已安装依赖并导入词库：`pnpm install`、`pnpm db:seed`
2. 已构建前端：`pnpm build`
3. API 正在运行且托管前端：`pnpm start`（默认 http://127.0.0.1:3101）；或者设置 `E2E_BASE_URL` 指向自己的环境
4. Chromium 位于 `/usr/bin/chromium`，或通过 `CHROMIUM_PATH` 指定

运行：

```bash
pnpm e2e
```

- `learning.spec.ts`：真实浏览器走完注册、筛词、识词（真实音频播放）、学习测试报告、开始复习报告。
- `account.spec.ts`：重点星标乐观更新/成功提示/个人主页重点单词列表取消；退出登录（个人主页/设置页/宽屏顶栏，窄屏隐藏顶栏图标且 5 个移动标签完整）。
- `ai-study.spec.ts`：AI 助学的本地 AI 生成（拦截 OpenAI 兼容接口）、短文红标、5 题作答判分、刷新后保存与重新生成覆盖；无今日词空状态与 AI 未配置引导。
- `appearance.spec.ts`：会/不会（筛选）选中态使用当前主题强调色与 hover/hover-deep、换配色、对比度；移动端等高线 absolute 随文档与关闭 drift、桌面 fixed。
- `lookup.spec.ts`：例句点词速查、原形回退、详细释义切换与返回、已标重点按钮“取消重点”。
- `theme.spec.ts`：五套配色、深色主题、动效四档、等高线开关与持久化、五色可读性。
- `visual.spec.ts`：1440/1024/768/390 六页面无横向溢出、5 导航/5 移动标签、操作条、暗色与五套配色截图。
- `print.spec.ts`：通过 API 准备 7 个已首测词，验证个人主页统计、打印预览与直接下载 PDF。
- `wordbooks.spec.ts`：注册后进入词库中心，验证 5 项导航、官方词库目录、新建自建词库、文本加词去重、导出 JSON 并检查内容。
- `controls.spec.ts`：验证自绘下拉框选择并持久化、顶栏深色下拉框、打印日期选择器（上个月/选择日期/URL 同步）、复选框原生语义与 `appearance:none`。
- 每次测试使用新的随机用户名，不清空数据库；测试数据可在重置数据库时删除（`pnpm db:reset` 后重新 `pnpm db:seed`）。
- 未自动化的边界（跨日、120 抽样、45 上限、抗遗忘逾期累加/去重）由 `apps/api/tests` 与 `packages/shared/tests` 覆盖；抗遗忘/日历页面的真实数据由手动验收。
- 测试依赖“可播放的真实音频”才能进入识词测试；如果服务器没有可用音频且浏览器无 TTS，识词门控会失败，这是产品预期（未听到读音不能进入测试）。

- `admin.spec.ts`（需环境变量）：验证普通账号 `/admin` 403、管理登录拒绝普通账号、Admin 登录、账号创建/搜索/禁用/启用/重置密码/强制下线/删除、站点公告保存并在主站生效、自动恢复原站点设置并清理测试账号。运行：

```bash
E2E_ADMIN_USERNAME=<admin用户名> E2E_ADMIN_PASSWORD=<admin密码> pnpm e2e
```

未设置这两个环境变量时该用例会跳过。管理员账号可通过 `pnpm admin:promote <用户名>` 创建；不要使用真实管理员密码之外的方式在测试中直接改库。
