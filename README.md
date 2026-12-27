# 易学英语 · Easily English Learning

一个前后端分离的英语单词背诵网站：**学习**、**抗遗忘**、**词库**、**个人主页**四部分。界面采用终末地风格（单一黄色强调、切角可点击、细线分区、宽体英文 + 粗体中文、真实数字装饰）。

线上部署：**https://study.sumuxi.cfd**（Cloudflare Workers，见 [部署运维文档](docs/cloudflare-workers-部署运维.md)）。

开源仓库：<https://github.com/YangZiyueZY/EasyEnglishLearning> · 许可证：[AGPL-3.0-only](LICENSE)

- 静态前端：React 19 + TypeScript + Vite；生产由 Workers Static Assets 同源托管（SPA fallback），与 `/api` 同源
- 动态后端：Cloudflare Workers（Hono + D1 + R2 + Queues/Workflows + Browser Run；生产部署见 [docs/cloudflare-workers-部署运维.md](docs/cloudflare-workers-部署运维.md)）；`apps/api`（Node.js + Fastify + SQLite）保留用于本地开发与迁移对照
- 词库：官方目录共 81 本来自 kajweb/dict 的词书；生产 Worker 通过 R2 + Workflows 预导入全部 81 本，本地旧 API 开发模式仍可预置 3 本、其余按需下载；支持自建词库（文本 / 图片识词 / 导入导出 / 释义补全）
- AI 识图（可选，仅本地）：OpenAI、Anthropic Claude、Google Gemini、DeepSeek、通义千问 / DashScope、智谱 GLM、自定义 OpenAI 兼容接口；API Key 与图片不经过本项目服务端
- 发音/释义：爱词霸、百度、有道，设置中可选，自动回退本地词库 / 浏览器 TTS
- PDF：A4，每行 3 组 × 每组 5 词（左英右中，可选音标），每页最多 24 组 / 120 词；生产用 Browser Run 直出并缓存历史 PDF，失败回退浏览器打印

## 快速开始

环境要求：Node ≥ 22、pnpm 12、Linux/macOS；本地旧 API 的 PDF 直出需要 Chromium（默认 `/usr/bin/chromium`，可用 `CHROMIUM_PATH` 覆盖），生产 Worker 使用 Browser Run。以下命令用于本地旧 API 开发与迁移对照；Cloudflare Worker 的构建与部署见下方「Cloudflare Workers 部署」章节。

本仓库 `main` 分支已随附完整官方词库 zip（81 本，来源与授权说明见 [data/source-books/README.md](data/source-books/README.md)）。本地旧 API 的 `db:seed` 只导入带 `preload: true` 的 3 本预置词库；其余 78 本在应用「词库中心」列出，点击后由旧 API 下载到服务器：

```bash
pnpm install
pnpm db:seed       # 本地旧 API：建表 + 导入 3 本预置词库（幂等，约 10 秒）；其余 78 本点击下载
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

开发模式也可以让局域网访问（带 Vite 热更新，不建议公网使用）：

```bash
pnpm dev:lan          # API: 0.0.0.0:3101 + Web: 0.0.0.0:5173
# 其他设备打开 http://<本机局域网 IP>:5173
```

生产构建 / 本地单进程运行：

```bash
pnpm build         # 前端 tsc + vite build
pnpm start         # API 启动；存在 apps/web/dist 时直接托管前端 → http://127.0.0.1:3101
```

更多脚本：

| 命令 | 作用 |
|---|---|
| `pnpm dev:api` / `pnpm dev:web` | 分开启动后端 / 前端 |
| `pnpm dev:lan` | 开发模式（Vite HMR）同时监听局域网：3101 + 5173 |
| `pnpm start:lan` | 生产模式启动并监听 `0.0.0.0`，供局域网其他设备访问 |
| `pnpm db:reset` | 清空 data/ 下数据库并重新建表（会丢失账号和学习记录） |
| `pnpm import:wordbooks` | 只导入词库（幂等） |
| `pnpm admin:promote <username>` | 将已有用户设为 Admin（用于首次启用管理后台） |
| `pnpm test` | 运行全部 workspace 测试（shared + web + api + worker；API 测试较慢，约 2–3 分钟） |
| `pnpm test:domain` / `pnpm test:api` / `pnpm test:worker` | 分开运行领域 / 旧 API / Worker 测试 |
| `pnpm typecheck` | 全部 workspace 的类型检查（含 Worker：`pnpm typecheck:worker`） |
| `pnpm e2e` | Playwright 端到端（需 API 已启动 + 已构建前端；见 e2e/README.md） |

环境变量见 `.env.example`：`PORT`、`HOST`、`DATABASE_PATH`、`APP_ORIGIN`、`ALLOW_REGISTRATION`、`INVITE_CODE`、`DEFAULT_TIMEZONE`、`CHROMIUM_PATH`、`WORD_BOOK_MANIFEST_URL`、`WORD_BOOK_RAW_BASE`、`WORD_BOOK_MANIFEST_TTL_MS`、`WORD_BOOK_DOWNLOAD_TIMEOUT_MS` 等。其中注册/邀请码/默认时区是站点设置首次初始化时的默认值，运行时由管理后台「网站设置」管理。普通用户的本地 AI 配置/API Key 只存在其浏览器；管理员可在 `/admin/ai` 配置一份站点默认 AI（保存在服务端 `ai_default_settings` 表，Key 只写不读、绝不下发），未配置完整本地 AI 的用户可通过本站服务端代理识图。所有服务端配置放 `.env`，不要提交。

## Cloudflare Workers 部署（生产 / 预发）

生产运行在 Cloudflare Workers：`apps/worker`（Hono API）+ Workers Static Assets（`apps/web/dist`）+ D1 + R2 + Queues + Workflows + Browser Run + Cron。生产自定义域名为 **https://study.sumuxi.cfd**。完整资源清单、Secrets、CI/CD、数据迁移、R2 上传、81 本预导入、切换与回滚见 **[docs/cloudflare-workers-部署运维.md](docs/cloudflare-workers-部署运维.md)**；设计见 [docs/cloudflare-workers-迁移方案.md](docs/cloudflare-workers-迁移方案.md)。`apps/api`（Node/Fastify/SQLite）仍保留用于本地开发与迁移对照，不作为生产入口。

- 配置文件：[apps/worker/wrangler.jsonc](apps/worker/wrangler.jsonc)（顶层 = 生产 `easy-english` + 自定义域名 `study.sumuxi.cfd`，`env.staging` = 预发；D1 `database_id` 已填当前账户资源）。
- 静态缓存：[apps/web/public/_headers](apps/web/public/_headers)（`/assets/*` 一年 immutable；HTML 与 SPA fallback 每次重新验证）；构建时复制到 `apps/web/dist/_headers`。
- CI/CD：PR 只跑检查（typecheck、worker tests、web build/tests、worker deploy dry-run、migration 检查），不引用任何 Cloudflare/E2E secret；push `staging` / `main` 才按环境执行 D1 migrations + `wrangler deploy`；Cloudflare Token、Account ID 与 E2E 管理员凭据只放 GitHub Environments Secrets。见 [.github/workflows/ci.yml](.github/workflows/ci.yml)、[.github/workflows/deploy.yml](.github/workflows/deploy.yml)、[.github/workflows/e2e-staging.yml](.github/workflows/e2e-staging.yml)。
- 数据迁移产物 `data/migration/`（SQL / JSON / 快照 / 命令清单）含用户数据与口令哈希，目录内 `.gitignore` 已整体忽略，**不要提交或公开**。

| 命令 | 作用 |
|---|---|
| `pnpm dev:worker` | 本地运行 Worker（`wrangler dev`；需先 `pnpm build` 生成 `apps/web/dist`） |
| `pnpm test:worker` / `pnpm typecheck:worker` | Worker 测试（workerd + 本地 D1/R2）/ 类型检查 |
| `pnpm build:worker:dry-run` | 构建前端 + `wrangler deploy --dry-run`（不连接 Cloudflare） |
| `pnpm check:migrations` | 离线校验 `apps/worker/migrations` 的表、索引与种子行 |
| `pnpm db:migrate:worker:local` | 本地 D1 应用 migrations |
| `pnpm migrate:export` | 冻结导出 `data/easily-english.db` 的 16 张表 → `data/migration/`（SQL + JSON，含 WAL checkpoint 与一致快照） |
| `pnpm migrate:import --env staging` | 生成 D1 导入命令；加 `--execute` 执行（预检目标表、逐文件事务导入） |
| `pnpm r2:upload-wordbooks --env staging` | 校验 81 个 zip + manifest 并生成命令；加 `--execute` 用 `wrangler r2 object put` 上传（zip 先、manifest 后） |
| `pnpm wordbooks:trigger-import --env staging` | 生成/执行（`--execute`）剩余 78 本词库的 Workflow 触发命令（默认跳过 3 本 preload） |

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
- 首次启用：本地旧 API 注册一个普通账号后执行 `pnpm admin:promote <用户名>`，再打开 `/admin/login`；生产 Worker 由数据迁移保留 `KingDove` 的 Admin 角色，之后可在管理后台继续创建管理员/普通账号、提升/降级角色，不再依赖本机命令。
- 账号管理（`/admin/users`）：用户列表/搜索/分页/学习概览（已背、已认识、在学、学习会话数、自建词库数、活跃会话）；创建账号、编辑用户名/时区/角色、重置密码、启用/禁用、强制下线、删除账号。保护：不能删除、禁用、降级或强制下线当前登录的自己；至少保留一个启用状态的管理员；禁用与删除会撤销该用户的全部会话。
- 网站设置（`/admin/settings`）：站点名称/副标题、全站公告、开放注册、邀请码、维护模式、新用户默认主题、默认时区、自建词库功能开关、AI 识图功能开关。
  - 关闭 AI 识图后前端隐藏入口且服务端默认代理返回 `FEATURE_DISABLED`；已有浏览器本地配置的直连路径不受服务端开关控制。
  - 维护模式开启后：普通用户与未登录访客的 API 请求返回 `503 MAINTENANCE_MODE`，前端显示维护页；管理员仍可登录后台和主站。关闭后恢复正常。
  - 关闭注册时已有账号仍可登录；邀请码非空时新注册必须填写。新用户按默认主题/时区初始化。
  - 关闭自建词库后其管理 API 返回 `403 FEATURE_DISABLED`，前端隐藏入口；关闭 AI 识图后前端隐藏/禁用识图入口，管理员默认代理同步禁用。
- 默认 AI 配置（`/admin/ai`）：配置站点级默认 AI 提供商、Base URL、模型、API Key 与启用开关。Key 只写不读，管理端/普通接口均不返回明文或掩码；默认配置仅由服务端用于固定用途的图片识词代理 `POST /api/ai/extract`。修改提供商或 Base URL 会使旧 Key 失效；启用前必须配置完整。管理员可在「网站设置 → AI 识图」关闭总开关。
- 学习进度管理（`/admin/users/:id/progress`，由账号管理页“进度管理”进入）：按词库/状态/关键词查看某个用户的学习记录与统计；从可访问词库的未跟踪词中批量添加为“已认识”；将词移出该用户进度并清除其抗遗忘排期（不删除词库词条、其他用户数据或已完成会话历史）。目标用户在词库有进行中的学习会话时，相关写操作返回 `409 ACTIVE_SESSION_EXISTS`。
- API：`/api/admin/*`（除 `/api/admin/login` 外均要求 Admin 会话；普通账号 403 `ADMIN_REQUIRED`）、公开 `GET /api/site`（站点名/公告/注册开放/维护模式/功能开关，不泄露邀请码）。
- 安全约定：Admin 登录与普通登录共用 HttpOnly session cookie，但独立登录接口只接受管理员；所有写操作带 CSRF 头；密码继续使用 scrypt 哈希；管理后台不提供查看密码。
- 更细的接口、数据模型与验收见 [长期记忆/管理后台设计.md](长期记忆/管理后台设计.md)。

## 词库中心、自建词库与 AI 识图

### 官方词库

#### 生产 Worker（当前部署目标）

- manifest v2 与 **81 本** zip 随仓库分发（[data/source-books](data/source-books)）；部署时上传到 R2：`wordbooks/manifest.json` 与 `wordbooks/<slug>/<version>.zip`（脚本见 [scripts/upload-wordbooks-to-r2.mjs](scripts/upload-wordbooks-to-r2.mjs)）。Worker 运行时不读取本机磁盘、不实时从 GitHub 下载、不调用 `curl`。
- 生产目标是 **81 本全部预导入 D1**（manifest 声明 153,003 词；按 normalized 去重后约 152,965 词、153,009 条有效记录），用户打开词库中心不再等待下载。初始 3 本随 SQLite 数据迁移；其余 78 本由 `WordbookImportWorkflow` 预导入（Cron 每轮认领最多 10 本，或运维脚本逐本触发）。
- 词库中心 `POST /api/wordbooks/catalog/:slug/select` 只选择已就绪词库；`GET /api/wordbooks` 只读 D1 目录和本人自建词库；`POST /api/wordbooks/refresh` 只检查 R2 已发布 manifest 并校准目录，**不下载 zip、不导入、不触发 Workflow**。新版本由 Cron/受控流程认领后后台导入；导入期间保留旧版本可用，成功后才推进 `banks.version`，源中删除的词不自动删除。
- 词库下载/校验/分批写入在 Workflow 中完成（fileSize、SHA-256、zip/JSONL、至少一个有效词；400 词分块、每批幂等）；失败保留旧版本并标记 `failed`，可重试。R2 原始包与目录状态用于版本更新和重导入。
- 生产运行与预导入步骤见 [docs/cloudflare-workers-部署运维.md](docs/cloudflare-workers-部署运维.md)；架构与限制见 [docs/cloudflare-workers-迁移方案.md](docs/cloudflare-workers-迁移方案.md)。

#### 本地旧 API（开发/迁移对照）

- `pnpm db:seed` 只预置 `preload: true` 的 3 本；其余 78 本由旧 API 在用户点击时下载、校验、事务导入并缓存到 `data/cache/wordbooks`。
- 旧 API 默认从 GitHub raw 拉 manifest（`WORD_BOOK_MANIFEST_URL` 可覆盖），传输失败时会回退系统 `curl` 或本地种子 zip；该路径只用于本地开发与迁移对照，生产 Worker 不使用。
- 旧 API 服务端接口同样为 `GET /api/wordbooks`、`POST /api/wordbooks/refresh`、`POST /api/wordbooks/catalog/:slug/select`，但 select 会同步下载并导入，属于旧行为。

### 自建词库

- 独立页面 `/wordbooks` 与 `/wordbooks/:id`：新建、重命名/简介、删除、设为当前；文本加词（`@easily/shared` 的 `parseWordInputText` 预览）、图片识词、导入 JSON/CSV/文本、导出 JSON/CSV、编辑/删除/批量删除、释义补全状态与重试。
- 自建词库属于当前账号（`banks.kind='custom'` + `owner_user_id`），仅本人可见；复用现有筛词/识词/测试/复习/抗遗忘/PDF 流程。
 - 限制：每用户 50 个自建词库、单词库上限 20,000 词、单次添加/导入 2,000 词、导入内容 ≤2MB、原图 ≤25MB、单次识图最多提取 2,000 词（本地完整 AI 配置由浏览器直连；管理员站点默认由服务端代理）。
- 释义：复用现有词典适配器（爱词霸 → 百度 → 有道 → 本地词库）后台异步补全；用户提供的释义直接采用；补全失败可在管理页重试。
- 删除词条/词库会级联删除学习进度与历史；存在进行中的学习/复习/抗遗忘会话时拒绝删除。

### AI 识图（本地优先 / 站点默认代理）

- 独立页面 `/wordbooks/ai`：选择提供商、填写 API Key、可选 Base URL、自动/手动拉取模型列表、选择或手填模型、保存/清除。
- 支持：OpenAI、Anthropic Claude、Google Gemini、DeepSeek、通义千问 / DashScope、智谱 GLM、自定义 OpenAI 兼容接口（可填 `http://localhost:...` 本机代理）。
- **本地配置优先**：用户自己的 AI 配置与 API Key 保存在浏览器 `localStorage`（key `ee.ai.config.v1`），不随账号同步、不上传服务端；本地 active provider 配置完整时，识图请求仍由浏览器直连提供商。
- **管理员默认兜底**：本地配置不完整时，若管理员在 `/admin/ai` 启用并配置完整的站点默认 AI，前端只调用本站 `POST /api/ai/extract`，由服务端使用已保存 Key 调上游；普通用户只能读取 `{available, providerId, model}` 摘要，永远拿不到 Key 或管理员自定义 Base URL。本地与站点默认的优先级在请求前确定，失败不静默切换。
- **服务端代理边界**：仅固定图片识词用途（`POST /api/ai/extract`），不接受用户指定 URL/模型/prompt；鉴权、`aiImageEnabled` 开关、MIME/大小（解码后 ≤1,250,000 字节，路由 2 MiB）与超时由服务端校验，错误统一脱敏，图片仅在单次请求内存中处理、不落盘不入库。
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
apps/worker    Cloudflare Worker API（Hono + D1 + R2 + Queues/Workflows + Browser Run）与 D1 migrations
packages/shared  纯领域算法（21 天排期、120 抽样、日期、词表解析）与测试
scripts/       SQLite→D1 导出/导入、R2 词库上传、Workflow 触发等运维脚本
docs/          Cloudflare Workers 迁移方案与部署运维说明
.github/workflows  PR 检查、staging/main 部署、staging E2E
data/source-books  81 本词书 zip + manifest（v2，preload 标记 3 本预置）
data/cache/wordbooks  服务端按需下载的词库缓存（gitignored）
e2e            Playwright 端到端测试
长期记忆/       项目记忆与交接文档（先读这里）
```

完整架构、数据表、状态机、接口契约、进度与风险见 [长期记忆/README.md](长期记忆/README.md)。

## 测试

- 领域：56 个 Vitest 测试（`packages/shared/tests`，含单词列表解析）。
- 前端单元：74 个 Vitest 测试（`apps/web/src/ai/__tests__` 与 API/词库页测试，覆盖配置存储、7 类提供商、模型/识图响应解析、图片压缩、AI 设置页与图片弹窗、D1 bookmark 透传与词库异步交互；全部 mock fetch）。
- 旧后端：147 个 Vitest 测试（API、状态机、数据源解析、manifest v2、官方词库下载/校验/缓存/版本更新、自建词库 CRUD/权限/导入导出/补全、PDF、静态托管），使用 Fastify inject + 临时 SQLite；Chromium PDF 测试较重，系统高负载时可能偶发 `Printing failed`，单独重跑可通过。
- Worker：13 个测试文件、188 个 Vitest 测试（`pnpm test:worker`，Vitest + `@cloudflare/vitest-plugin` 运行在 workerd；使用本地 D1/R2 bindings 与 `apps/worker/migrations`，覆盖认证/管理、学习会话/抗遗忘、词库目录与导入、自建词库、词典/音频、PDF 与字体、请求体限制、站点缓存与健康检查等）。在本地/CI 中不依赖真实 Chrome、第三方网络或 Cloudflare 凭据。
- 端到端：Playwright 5 条真实浏览器流程（注册→学习→测试报告→复习报告；个人主页 + PDF 下载；词库中心→新建自建词库→文本加词→导出 JSON；自绘下拉框/日期选择器/复选框；管理后台：普通账号被拒、Admin 登录、账号生命周期、站点设置生效）。本地运行需先启动旧 API 并构建前端；对已部署 staging Worker 可手动触发 `.github/workflows/e2e-staging.yml`。管理后台用例需要 `E2E_ADMIN_USERNAME` / `E2E_ADMIN_PASSWORD`（未提供时跳过）。
- 手动验收记录见 [长期记忆/开发进度.md](长期记忆/开发进度.md)。

## 字体与素材

- UI：Saira（OFL）、Noto Sans SC、Noto Sans（OFL），通过 @fontsource 自托管。
- PDF：Worker 内嵌 Saira；中文/IPA 使用静态资源 `apps/web/public/pdf-fonts/` 中的 Noto Sans SC 与 DejaVu Sans（含许可文件），并保留系统字体回退；本地旧 API 仍使用 `apps/api/src/pdf/fonts/Saira.ttf` + 系统 Noto Sans CJK SC / DejaVu Sans。
- 界面遵循 endfield-ui skill 的设计规则，不使用游戏官方素材。

## 开源许可证

Copyright (c) 2026 YangZiyueZY and contributors.

- 本项目代码与原创文档采用 **AGPL-3.0-only**（GNU Affero General Public License v3.0）；全文见 [LICENSE](LICENSE)。通过修改版本提供网络服务时，按 AGPL 要求需向用户提供对应源代码。
- 第三方内容（随仓库分发的词库数据、词典/发音站点数据、测试 fixture、字体、设计规则参考与依赖）不适用本项目许可，权利归各自权利人；详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 本项目与有道、百度、爱词霸、kajweb 等第三方无关联、未获其背书；对外部署前请自行确认数据源使用条款。
