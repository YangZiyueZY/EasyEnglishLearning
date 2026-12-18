# 易学英语 · Easily English Learning

一个前后端分离的英语单词背诵网站：**学习**、**抗遗忘**、**词库**、**个人主页**四部分。界面采用终末地风格（单一黄色强调、切角可点击、细线分区、宽体英文 + 粗体中文、真实数字装饰）。

开源仓库：<https://github.com/YangZiyueZY/EasyEnglishLearning> · 许可证：[AGPL-3.0-only](LICENSE)

- 静态前端：React 19 + TypeScript + Vite（可独立部署到任意静态托管）
- 动态后端：Node.js + Fastify + SQLite（better-sqlite3）
- 词库：官方目录共 81 本来自 kajweb/dict 的词书（初始预置 3 本，其余 78 本列在词库中心，点击后由服务端下载到服务器并缓存）；支持自建词库（文本 / 图片识词 / 导入导出 / 释义补全）
- AI 识图（可选，仅本地）：OpenAI、Anthropic Claude、Google Gemini、DeepSeek、通义千问 / DashScope、智谱 GLM、自定义 OpenAI 兼容接口；API Key 与图片不经过本项目服务端
- 发音/释义：爱词霸、百度、有道，设置中可选，自动回退本地词库 / 浏览器 TTS
- PDF：A4，每行 3 组 × 每组 5 词（左英右中，可选音标），每页最多 24 组 / 120 词；直接下载；不可用时回退浏览器打印

## 快速开始

环境要求：Node ≥ 22、pnpm 12、Linux/macOS；PDF 直出需要 Chromium（默认 `/usr/bin/chromium`，可用 `CHROMIUM_PATH` 覆盖）。

本仓库 `main` 分支已随附完整官方词库 zip（81 本，来源与授权说明见 [data/source-books/README.md](data/source-books/README.md)）。`db:seed` 只导入带 `preload: true` 的 3 本预置词库；其余 78 本在应用「词库中心」列出，用户点击后由服务端下载到服务器：

```bash
pnpm install
pnpm db:seed       # 建表 + 导入 3 本预置词库（幂等，约 10 秒）；其余 78 本在词库中心点击下载
pnpm dev           # API: 3101 + Web: 5173（Vite 代理 /api）
```

打开 <http://localhost:5173>，注册第一个账号即可使用。管理后台需要一个 Admin 账号：先注册普通账号，再执行 `pnpm admin:promote <用户名>` 将其设为 Admin，然后从 `/admin/login` 登录（当前本机数据库已将 `KingDove` 设为 Admin）。另外：`ALLOW_REGISTRATION` / `INVITE_CODE` / `DEFAULT_TIMEZONE` 只在首次初始化站点设置时作为默认值，之后以管理后台的「网站设置」为准。

### 局域网访问（生产构建）

其他设备（同一 Wi-Fi / 局域网）可直接访问本机托管的前后端：

```bash
pnpm build
pnpm start:lan        # API 绑定 0.0.0.0:3101，并托管已构建的前端
# 查看本机局域网 IP
hostname -I
# 其他设备打开 http://<本机局域网 IP>:3101
```

- 如果需要修改默认端口：`HOST=0.0.0.0 PORT=3101 pnpm start:lan`。
- 默认允许注册（同一局域网内拿到地址的人都能注册账号）；自己注册完成后，可登录管理后台 `/admin/login` 在「网站设置」关闭公开注册，或在首次初始化前用 `ALLOW_REGISTRATION=false pnpm start:lan`（已有账号仍可登录）。
- 如果其他设备打不开，请检查本机防火墙是否放行 3101/tcp，以及路由器是否开启了 AP 隔离。

生产构建 / 本地单进程运行：

```bash
pnpm build         # 前端 tsc + vite build
pnpm start         # API 启动；存在 apps/web/dist 时直接托管前端 → http://127.0.0.1:3101
```

更多脚本：

| 命令 | 作用 |
|---|---|
| `pnpm dev:api` / `pnpm dev:web` | 分开启动后端 / 前端 |
| `pnpm start:lan` | 生产模式启动并监听 `0.0.0.0`，供局域网其他设备访问 |
| `pnpm db:reset` | 清空 data/ 下数据库并重新建表（会丢失账号和学习记录） |
| `pnpm import:wordbooks` | 只导入词库（幂等） |
| `pnpm admin:promote <username>` | 将已有用户设为 Admin（用于首次启用管理后台） |
| `pnpm test` | 运行 shared + api 测试（API 测试较慢，约 2–3 分钟） |
| `pnpm test:domain` / `pnpm test:api` | 分开运行 |
| `pnpm typecheck` | 三个 workspace 的类型检查 |
| `pnpm e2e` | Playwright 端到端（需 API 已启动 + 已构建前端；见 e2e/README.md） |

环境变量见 `.env.example`：`PORT`、`HOST`、`DATABASE_PATH`、`APP_ORIGIN`、`ALLOW_REGISTRATION`、`INVITE_CODE`、`DEFAULT_TIMEZONE`、`CHROMIUM_PATH`、`WORD_BOOK_MANIFEST_URL`、`WORD_BOOK_RAW_BASE`、`WORD_BOOK_MANIFEST_TTL_MS`、`WORD_BOOK_DOWNLOAD_TIMEOUT_MS` 等。其中注册/邀请码/默认时区是站点设置首次初始化时的默认值，运行时由管理后台「网站设置」管理。AI 提供商/API Key **不是**服务端环境变量，只存在用户浏览器；所有服务端配置放 `.env`，不要提交。

## 界面与图标

- 终末地风格：纸面 + 墨色 + 单一黄色强调、切角按钮、细线分区、宽体英文与粗体中文、真实数字。
- 站点图标：两张叠放的单词卡（黄色前卡 + 墨色后卡 + 黑色 E）。源文件 [apps/web/public/icon.svg](apps/web/public/icon.svg)；已生成 favicon.ico、favicon.svg、16/32/48 PNG、apple-touch-icon、192/512 PWA 图标与 site.webmanifest。
- 多端适配：360 / 390 / 430 / 768 / 1024 / 1440 宽度；手机端底部 4 列标签栏（学习/抗遗忘/词库/个人主页）、固定操作条（学习首页 CTA 与会话操作条）、A4 预览自适应缩放、词卡/报告/日历/设置独立移动版式；词库中心、自建词库、AI 设置与图片识词弹窗均有移动版式。
- 表单控件自绘：下拉框（切角触发器 + 编号选项浮层）、日期选择器（自绘月历、今天/禁选未来）、复选框/单选框均取消浏览器默认外观（`appearance:none` + 墨色方块/对勾）；支持方向键/Enter/Escape 键盘操作与浅/深主题；页面中不再使用原生 `<select>` / `input[type=date]`。
- 详细约定与断点见 [长期记忆/UI设计规范.md](长期记忆/UI设计规范.md)。

## 功能

### 学习
1. **筛词**：拉取词库未学词；点卡片循环：播放读音 → 显示中文 → 隐藏中文 → 再播放；右侧「认识 / 不认识」。最多 45 个不认识；满 45 后勾叉锁定，只能撤销最新一步或开始识词；不足 45 也可开始。
2. **识词**：5 词一组（最多 9 组）；本组 5 个都听过才能下一组；每次进入一组重新随机组内顺序；上一组 / 随机顺序 / 下一组；右侧字典按钮看详细解释（所选释义源 + 回退）。
3. **学习测试**：本轮全部词，勾「会 / 忘了」，首次提交后不可改；全部答完后进入**学习测试报告**（忘词列表）；确认后回到学习首页。所有词（含答错）进入抗遗忘排期。

### 开始复习（学习首页按钮）
- 词单 = **今天首次听音且已完成首测的全部词**（必含）+ 更早的正在学习词按学习时间加权抽取；总数目标 **120**，可用词不足则全取。
- 完成后进入**复习报告**，不重学、不重测；完成后当天可再次开始；当天新学完的词会补入当天进行中的复习会话。
- 同词库有未完成学习流程时暂不可新建开始复习。

### 抗遗忘
- 每个词按首次听音日 D0 的第 **1 / 2 / 4 / 7 / 15 / 21** 天安排 6 次复习。
- 每天刷新到期队列；漏做累加到之后；同一词只出现一次；一次作答结清该词截至当天的所有到期任务。
- 全部答完后「结束抗遗忘」→ 报告：正确率 = 当天答对去重词数 ÷ 当天到期去重总词数；忘词只记录，不重置、不追加排期。
- 抗遗忘会话按自然日绑定；跨天未完成时已答生效、未答留到之后。

### 个人主页
- 当前词库统计：已背（已认识 + 正在学习）、已认识、正在学习、剩余未学、今日新学。
- 抗遗忘月历：计划 / 今日待复习 / 逾期 / 已完成 / 补做 / 无任务与真实数量。
- 打印设置 + A4 预览：按首次听音日取词，每行 3 组 × 每组 5 词（左英右中，可选音标），每页最多 24 组 / 120 词；直接下载 PDF 或浏览器打印。
- 设置：发音源、释义源、口音（美/英）、主题（浅/深）；账号退出。

## 管理后台（仅 Admin 账号）

- 入口：**独立页面 `/admin/login`**，只接受 `role=admin` 且未被禁用的账号；普通账号在 `/login` 正常学习，访问 `/admin` 会看到无权访问页。管理员也可以继续使用主站。
- 首次启用：注册一个普通账号后执行 `pnpm admin:promote <用户名>`，再打开 `/admin/login`。当前本机数据库已将 `KingDove` 设为 Admin；管理后台里还可以创建其他管理员/普通账号、提升/降级角色。
- 账号管理（`/admin/users`）：用户列表/搜索/分页/学习概览（已背、已认识、在学、学习会话数、自建词库数、活跃会话）；创建账号、编辑用户名/时区/角色、重置密码、启用/禁用、强制下线、删除账号。保护：不能删除、禁用、降级或强制下线当前登录的自己；至少保留一个启用状态的管理员；禁用与删除会撤销该用户的全部会话。
- 网站设置（`/admin/settings`）：站点名称/副标题、全站公告、开放注册、邀请码、维护模式、新用户默认主题、默认时区、自建词库功能开关、AI 识图功能开关。
  - 维护模式开启后：普通用户与未登录访客的 API 请求返回 `503 MAINTENANCE_MODE`，前端显示维护页；管理员仍可登录后台和主站。关闭后恢复正常。
  - 关闭注册时已有账号仍可登录；邀请码非空时新注册必须填写。新用户按默认主题/时区初始化。
  - 关闭自建词库后其管理 API 返回 `403 FEATURE_DISABLED`，前端隐藏入口；关闭 AI 识图后前端隐藏/禁用识图入口（AI Key 本来就只保存在浏览器）。
- API：`/api/admin/*`（除 `/api/admin/login` 外均要求 Admin 会话；普通账号 403 `ADMIN_REQUIRED`）、公开 `GET /api/site`（站点名/公告/注册开放/维护模式/功能开关，不泄露邀请码）。
- 安全约定：Admin 登录与普通登录共用 HttpOnly session cookie，但独立登录接口只接受管理员；所有写操作带 CSRF 头；密码继续使用 scrypt 哈希；管理后台不提供查看密码。
- 更细的接口、数据模型与验收见 [长期记忆/管理后台设计.md](长期记忆/管理后台设计.md)。

## 词库中心、自建词库与 AI 识图

### 官方词库按需下载

- manifest v2 位于 [data/source-books/manifest.json](data/source-books/manifest.json)，**81 本**词库 zip 同目录随 `main` 分发；默认从 `https://raw.githubusercontent.com/YangZiyueZY/EasyEnglishLearning/main/data/source-books/manifest.json` 拉取（`WORD_BOOK_MANIFEST_URL` 可覆盖，`WORD_BOOK_RAW_BASE` 可指向镜像）。
- 本地 `db:seed` 只预置带 `preload: true` 的 3 本（高考、高中正序、新东方高中）；其余 78 本 manifest 中 `preload: false`，服务端启动/刷新清单后会出现在官方目录列表，状态为「未下载」，用户点击「下载并使用」时下载到服务器并导入，之后状态变为「已下载」。
- 用户在“词库中心”选择官方词库时，服务端下载 zip → 校验 `fileSize` / `SHA-256` / zip / JSONL → 事务导入 `banks` / `words` → 写入缓存 → 设为当前词库；下载一次后所有用户共享词表，学习进度各自独立。
- 缓存：zip 在 `data/cache/wordbooks/<slug>/<version>/`，清单与状态在 SQLite `wordbook_catalog` / `app_meta`；已下载词库在 GitHub 不可达时仍可用（缓存清单 + 旧数据）；首次下载需要网络。
- 失败处理：下载/校验/导入失败会保留旧版本与当前词库，词库状态标记 `failed` 并显示原因，可重试；同 slug 并发下载合并；版本更新标记 `updateAvailable`，显式更新时保留 word id 与学习进度，源中删除的词不自动删除。
- 网络说明：部分网络会重置 Node 到 GitHub raw 的 TLS 连接；此时服务端自动回退系统 `curl`（再回退本地 `data/source-books` 种子 zip）。生产环境请确保 `curl` 可用；也可用 `WORD_BOOK_MANIFEST_URL` / `WORD_BOOK_RAW_BASE` 指向可达镜像。
- 服务端接口：`GET /api/wordbooks`、`POST /api/wordbooks/refresh`、`POST /api/wordbooks/catalog/:slug/select`。
- 词库中心默认展示**已下载**的官方词库（如 3 / 81 本）；可切换到「未下载」或「全部」查看并下载其他词书，也支持按标题/简介搜索。

### 自建词库

- 独立页面 `/wordbooks` 与 `/wordbooks/:id`：新建、重命名/简介、删除、设为当前；文本加词（`@easily/shared` 的 `parseWordInputText` 预览）、图片识词、导入 JSON/CSV/文本、导出 JSON/CSV、编辑/删除/批量删除、释义补全状态与重试。
- 自建词库属于当前账号（`banks.kind='custom'` + `owner_user_id`），仅本人可见；复用现有筛词/识词/测试/复习/抗遗忘/PDF 流程。
- 限制：每用户 50 个自建词库、单词库上限 20,000 词、单次添加/导入 2,000 词、导入内容 ≤2MB、原图 ≤10MB、单次识图最多提取 300 词。
- 释义：复用现有词典适配器（爱词霸 → 百度 → 有道 → 本地词库）后台异步补全；用户提供的释义直接采用；补全失败可在管理页重试。
- 删除词条/词库会级联删除学习进度与历史；存在进行中的学习/复习/抗遗忘会话时拒绝删除。

### AI 识图（仅本地）

- 独立页面 `/wordbooks/ai`：选择提供商、填写 API Key、可选 Base URL、自动/手动拉取模型列表、选择或手填模型、保存/清除。
- 支持：OpenAI、Anthropic Claude、Google Gemini、DeepSeek、通义千问 / DashScope、智谱 GLM、自定义 OpenAI 兼容接口（可填 `http://localhost:...` 本机代理）。
- **AI 配置、API Key、模型请求与图片都只在浏览器本地**：localStorage key 为 `ee.ai.config.v1`；模型列表请求与识图请求由浏览器直接发往提供商，不经过本项目后端，不写入服务端数据库/日志。
- 图片在浏览器压缩为长边 ≤1600px 的 JPEG 后发送；识图结果先展示勾选列表（已在词库的词自动跳过），确认后只把选中的单词文本提交到自建词库。
- 若提供商不允许浏览器跨域（CORS）：页面给出明确中文提示，可改用官方直连可用的提供商，或在自定义接口中填写本机代理 Base URL（One-API / Ollama 等）；不会回落到本项目服务端。
- 完整实现约定与边界见 [长期记忆/词库与AI功能设计.md](长期记忆/词库与AI功能设计.md)。

## 词库

| 应用词库 | 来源仓库 ID | 原始词数 | 实际入库 |
|---|---|---:|---:|
| 高考必备词汇（图片记忆） | GaoZhongluan_2 | 3,668 | 3,665 |
| 高中英语词汇（正序版） | GaoZhong_2 | 3,668 | 3,665 |
| 新东方高中词汇 | GaoZhong_3 | 2,340 | 2,340 |

来源：<https://github.com/kajweb/dict>（用户指定）。两本 3668 词的书各有 3 个重复词（may / march / miss 的不同大小写形式），按 normalized 去重后实际入库 3665。仓库未附 LICENSE，README 说明数据抓自有道背单词。

> 以上 3 本为初始预置词库；完整官方目录包含来自 <https://github.com/kajweb/dict> 的 81 本词书（见 `data/source-books/manifest.json`）。所有 zip 已随本仓库 `main` 分发（维护者已确认有权公开分发）；词库数据不纳入 AGPL，权利归原方。详见 [data/source-books/README.md](data/source-books/README.md) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 数据源

- 发音：有道 `dictvoice`、百度 `gettts`、爱词霸词条页音频（服务端代理 + 缓存）。自动顺序：有道 → 百度 → 爱词霸 → 浏览器 TTS。
- 释义：爱词霸 / 百度 / 有道，后端适配器归一化；自动顺序：爱词霸 → 百度 → 有道 → 本地词库。失败自动回退并标注来源。
- 设置里可以分别固定选择发音源和释义源；AI 释义本期不接入。
- 第三方站点接口可能变更或限流，失败时回退，不阻塞学习；不绕过登录/验证码。

## 目录

```
apps/web       React 静态前端
apps/api       Fastify + SQLite 动态后端
packages/shared  纯领域算法（21 天排期、120 抽样、日期、词表解析）与测试
data/source-books  81 本词书 zip + manifest（v2，preload 标记 3 本预置）
data/cache/wordbooks  服务端按需下载的词库缓存（gitignored）
e2e            Playwright 端到端测试
长期记忆/       项目记忆与交接文档（先读这里）
```

完整架构、数据表、状态机、接口契约、进度与风险见 [长期记忆/README.md](长期记忆/README.md)。

## 测试

- 领域：56 个 Vitest 测试（`packages/shared/tests`，含单词列表解析）。
- 前端单元：63 个 Vitest 测试（`apps/web/src/ai/__tests__`，配置存储、7 类提供商、模型/识图响应解析、图片压缩、AI 设置页与图片弹窗冒烟；全部 mock fetch）。
- 后端：141 个 Vitest 测试（API、状态机、数据源解析、manifest v2、官方词库下载/校验/缓存/版本更新、自建词库 CRUD/权限/导入导出/补全、PDF、静态托管），使用 Fastify inject + 临时 SQLite；Chromium PDF 测试较重，系统高负载时可能偶发 `Printing failed`，单独重跑可通过。
- 端到端：Playwright 5 条真实浏览器流程（注册→学习→测试报告→复习报告；个人主页 + PDF 下载；词库中心→新建自建词库→文本加词→导出 JSON；自绘下拉框/日期选择器/复选框；管理后台：普通账号被拒、Admin 登录、账号生命周期、站点设置生效），需先启动 API 并构建前端；管理后台用例需要 `E2E_ADMIN_USERNAME` / `E2E_ADMIN_PASSWORD`（未提供时跳过）。
- 手动验收记录见 [长期记忆/开发进度.md](长期记忆/开发进度.md)。

## 字体与素材

- UI：Saira（OFL）、Noto Sans SC、Noto Sans（OFL），通过 @fontsource 自托管。
- PDF：Saira（随附 OFL 许可，位于 `apps/api/src/pdf/fonts/`）+ 系统 Noto Sans CJK SC / DejaVu Sans。
- 界面遵循 endfield-ui skill 的设计规则，不使用游戏官方素材。

## 开源许可证

Copyright (c) 2026 YangZiyueZY and contributors.

- 本项目代码与原创文档采用 **AGPL-3.0-only**（GNU Affero General Public License v3.0）；全文见 [LICENSE](LICENSE)。通过修改版本提供网络服务时，按 AGPL 要求需向用户提供对应源代码。
- 第三方内容（随仓库分发的词库数据、词典/发音站点数据、测试 fixture、字体、设计规则参考与依赖）不适用本项目许可，权利归各自权利人；详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 本项目与有道、百度、爱词霸、kajweb 等第三方无关联、未获其背书；对外部署前请自行确认数据源使用条款。
