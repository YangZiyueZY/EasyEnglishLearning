# 崇高项目 Cloudflare Workers 部署方案

> 项目：Easily English Learning（以「崇高项目」为本次迁移工作名称）  
> 代码基线：2026-12-19，`/home/kingdove/EasilyEnglishIearning` 的 `main` 工作区与本地 SQLite 只读快照  
> 交付形式：完整 Markdown 文档，保存于 `docs/cloudflare-workers-迁移方案.md`  
> 方案性质：按初步计划确定的最终架构展开，不讨论架构取舍、改造难度或工期。

本文把初步计划中的“Workers 原生全栈 + D1 读副本 + R2 + Queues/Workflows + Browser Run”落实为可执行的代码、数据、部署与验收设计。凡涉及现有实现，均以仓库代码和本地数据实测为准；计划与现状不一致处会明确标出，不用计划口径覆盖代码事实。

## 实施状态（2026-12-19）

> 本节记录实际实施结果与相对原计划的偏差；下文保留原计划设计，便于追溯决策。实施以当前代码为准。

已完成（本地代码与 workerd/CI 级验证）：

- 新增 `apps/worker`（Hono + D1 + R2 + Queue + Workflow + Browser Run + Rate Limiting + Cron）与 49 条 API；原有 `apps/api` 与 147 条测试保留用于本地/迁移对照。
- D1 目标 18 张表：原 16 张 + `admin_audit_log` + `auth_attempts`；migrations `0001_initial.sql`、`0002_audit_and_auth_attempts.sql` 已通过本地 D1 与离线 SQLite 校验。
- scrypt（N=16384,r=8,p=1,64B）与 `timingSafeEqual` 已在本机 workerd + `nodejs_compat` 实测通过，沿用旧哈希/旧格式，不引入 PBKDF2。
- 登录/管理员登录失败控制：按 username+IP 的原子预占（每 15 分钟最多 5 次校验名额，锁 15 分钟）、成功后清除、过期窗口/锁自动重置；Cron 清理过期 `auth_attempts`；锁定/限流后 admin 登录只记日志不写审计行。
- 写路径使用 D1 `batch`、唯一约束、条件更新与重读；会话状态机、复习补词、抗遗忘、并发筛词/作答/完成、管理员最后一人保护、并发站点/用户设置 PATCH 均有测试。
- 请求体限制：认证 64 KiB、默认 1 MiB、自建词库 8 MiB；API 默认 `private, no-store`；`/api/site` 使用 ETag + Cache API；静态资源 `_headers` 已配置哈希长期缓存、安全响应头及 `/pdf-fonts/*` CORS。
- PDF 改用 Browser Run Quick Actions；Saira 内嵌，中文/IPA 使用 Worker 公共字体 `/pdf-fonts`（Noto Sans SC 400/700、DejaVu Sans，含许可文件），历史 PDF 缓存键包含内容哈希；当天不缓存，失败保留 `PDF_UNAVAILABLE` → 浏览器打印回退。
- CI/CD、双层环境 Wrangler 配置、SQLite→D1 导出/导入、81 个 zip→R2 上传、78 本 Workflow 触发、离线 migration 校验均已完成脚本/工作流；`wrangler deploy --dry-run` 生产/预发均通过。
- 自动化验证：Worker 13 文件/188 测试、web 7 文件/74 测试、旧 API 147 测试、shared 56 测试；全仓 `pnpm test` 通过（E2E 未在实际 staging 执行）。

尚未完成或仍需在真实 Cloudflare 环境验证：

- 远程 D1 migrations/导入（含 `sqlite_sequence`、单文件限制）、R2 实际上传/回读、Wrangler 部署、D1 read replication 与 bookmark 的真实延迟、真实 Cron/Workflow 认领 78 本、Queue/DLQ、Rate Limiting 命名空间。
- Browser Run 真实渲染是否按预期加载 `/pdf-fonts`（CORS、networkidle0、字体等待）以及中文/IPA glyph；仍需 staging 实渲染样例验收。
- 5 条 Playwright E2E 未对实际 staging Worker 运行；E2E workflow 已编写，需 staging URL 与 Admin 凭据。
- 计划中“逐条迁移 147 条旧 API 测试”实际改为保留旧测试 + 新增 188 条 Worker 测试；覆盖点对应但非一对一路由断言。
- 公共 manifest/目录的独立 ETag/边缘缓存未单独暴露（`/api/wordbooks` 为登录态合并响应，保持 no-store；`/api/site` 已缓存）。
- R2 历史 PDF/音频/失败导入临时对象的自动清理、UI 字体子集化/预加载、词库更新审计与部分低风险运维项仍待后续。
- `auth_sessions` 在域名切换时的保留/清空仍由切换执行者确认；旧 Cookie 跨域名不会生效。

## 阅读前：代码基线与口径校正

以下校正直接影响迁移设计，先列在最前：

| 计划口径 | 代码实际事实 | 本文处理 |
|---|---|---|
| 全量迁移“现有 18 张表” | `apps/api/src/db/schema.sql` 共 **16 张业务表**，另有 SQLite 内部表 `sqlite_sequence`；没有第 17、18 张业务表 | 按 16 张迁移；新增 `admin_audit_log` 与 `auth_attempts` 后目标为 18 张（见实施状态） |
| 现有 `revision` 字段做乐观锁 | 仅 `study_sessions.revision` 一个字段，当前只做无条件 `revision = revision + 1`，请求不带 revision，也没有版本冲突响应 | 目标中把该字段改造成条件更新（CAS）的版本依据；其余表用唯一约束、状态条件和 D1 主库串行写 |
| 为 `user_words`、`anti_occurrences`、`study_sessions` 等“补索引” | 计划列举的这几组索引**已经存在**；`auth_sessions(token_hash)` 本身就是主键，不需要再建同名索引 | 不重复建索引；按实际查询补充缺失索引 |
| 用 Queues 替代当前进程内 `setInterval` | 后端源码没有 `setInterval`；释义补全是进程内 `EnrichmentQueue` + `queueMicrotask`，进程启动时重排 `pending`；下载靠请求驱动 | Queue 迁移的是这套内存队列、重试缺失和跨实例不共享问题 |
| 现有 147 条 API 测试 | 迁移前实测旧 API 147 条通过（`apps/api/tests`）；当时 shared 56、web 63、E2E 5 条（README 的 141 已是旧数）。迁移后 Worker 188、web 74、旧 API 仍为 147 | 旧测试保留并新增 Worker 测试；当前单元测试共 465 条（56 + 74 + 147 + 188） |
| 81 本词库约 74MB、约 15.3 万词 | 81 个 zip 合计 73,983,183 字节（约 74MB / 70.56MiB）；manifest 声明 153,003 词；当前本机只入库 3 本、9,670 词，`wordbook_catalog` 中另 78 本为 `idle` | “预导入 81 本”是目标状态，不是现状；迁移中必须完成剩余 78 本预导入 |
| 词库目录属于公共缓存数据 | 当前 `GET /api/wordbooks` 要求登录，并返回用户自己的自建词库；公开可缓存的业务读只有 `GET /api/site`，`GET /api/health` 为无鉴权健康检查 | 不能整包缓存 `/api/wordbooks`；拆出官方目录的公共缓存，再与用户私有数据合并 |
| 适配现有 CI/部署 | 仓库没有 `.github`、Wrangler、D1/R2、`_redirects`/`_headers` 或任何 Cloudflare 配置 | CI、Worker、迁移脚本和两套环境都是新增项 |

此外，当前本机数据库带未 checkpoint 的 `-wal`，且包含开发/验收残留（例如 1 个管理员 `KingDove`、4 个学习会话、若干缓存行）。这不是一个可直接复制的“干净生产库”，数据迁移必须先冻结并确认导出范围。

## 1. 目标与原则

### 1.1 目标状态

上线后为**纯 Cloudflare 运行**：浏览器访问 Worker `easy-english`；静态前端由 Workers Static Assets 提供，`/api/*` 由同源 Hono API 处理；数据在 D1，词库原始包、音频和 PDF 在 R2；释义补全走 Queues，词库导入/更新走 Workflows，PDF 走 Browser Run，定时任务走 Cron Triggers。不再需要本机 API、Tunnel 或 Chromium 进程。

必须保留的用户能力：账号注册/登录/退出、管理员账号与站点设置、学习筛词/识词/学习测试/复习、21 天抗遗忘、自建词库、官方词库、词典与音频、设置、A4 PDF 与浏览器打印回退、维护模式与功能开关。AI 识图继续只在浏览器本地运行，API Key 和图片不经过本项目服务端。

### 1.2 原则

1. **同源优先。** 前端继续通过同源 `/api/*` 调用，不启用 CORS；不把静态前端部署到另一个域名。Cookie、CSRF 头与现有 API 客户端契约保持不变。
2. **读多写少按 D1 分层。** 写走主库；普通读用最近只读副本；安全判定和“写后立即读”不走普通副本。
3. **重任务不阻塞请求。** 官方词库导入/更新与释义补全进入 Workflow / Queue；用户请求只做校验、入队或轻量同步写入。
4. **语义兼容。** 保留现有 49 条 API 路径、错误码、状态机、名额限制与幂等语义；只有计划明确规定的词库预导入/异步更新会产生行为变化。
5. **安全不降级。** HttpOnly/Secure/SameSite Cookie、CSRF 头、管理员保护、维护模式、功能开关、私有自建词库和审计都保留或加强。
6. **可回退。** 迁移期保留 `apps/api` 与本机 SQLite；最终切换前完成 staging 验收与数据校验。
7. **不新增架构组件。** 只使用计划中的 Worker、Static Assets、D1、R2、Queues、Workflows、Browser Run、Cron Triggers、Rate Limiting；不以 Durable Object 替代 D1，也不引入新的数据库或第三方托管。

### 1.3 目标验收口径

- 49 条现有 API 均能在 Worker 中找到等价实现；错误体、状态码、CSRF 与鉴权行为一致。
- 81 本官方词库全部预导入并可在词库中心直接选择；用户不再等待服务端下载。
- 静态哈希资源可长期命中边缘缓存；公开读接口具备 ETag/条件请求；会话等用户数据为 `private, no-store`。
- 计划性能目标：静态资源边缘命中；读接口 p95 约 <200ms，写接口 p95 约 <300ms，PDF 生成约 2–6 秒。最终以 staging 和生产同地域压测为准。
- 原 147 条 API 测试全部迁移通过，并补充 Worker/D1/R2/Queue/Workflow/缓存测试；5 条 E2E 在 staging 通过。
- 生产切换后不存在本机 API、磁盘词库缓存、Chromium 或 `curl` 后备依赖。

## 2. 目标架构

### 2.1 总体结构

```text
浏览器
  ↓
GitHub（main / staging）
  ↓ GitHub Actions：typecheck → test → build → D1 migration → wrangler deploy
Cloudflare Worker: easy-english
  ├─ Workers Static Assets   前端 SPA（哈希资源、SPA fallback）
  ├─ Hono API                /api/* 全部业务接口
  ├─ D1（read replication）  16 张业务表 + admin_audit_log + auth_attempts
  ├─ R2                     词库 zip / manifest、音频缓存、PDF 缓存
  ├─ Queues + Workflows     释义补全、词库导入/更新
  ├─ Browser Run            HTML → PDF
  └─ Cron Triggers          manifest 同步、会话清理、缓存维护
```

### 2.2 组件职责与代码落点

| 组件 | 职责 | 与现有代码的关系 |
|---|---|---|
| Worker `easy-english` | 统一入口：`/api/*` 路由、静态资源回退、认证与维护守卫 | 新增部署单元；生产名按计划为 `easy-english`，默认 `https://easy-english.anxueshan2022.workers.dev` |
| Workers Static Assets | 托管 `apps/web/dist`，按哈希缓存资源，提供 SPA fallback；提供 `/pdf-fonts` 公共字体 | `apps/web` 的 Vite 构建产物不提交仓库，由 CI 生成 |
| Hono API | 取代 Fastify 作为 Worker 中的 HTTP 路由层；Zod 校验、错误映射、Cookie/CSRF/限流中间件 | 49 条现有路由和响应契约从 `apps/api/src/routes` 迁移 |
| D1 | 账号、设置、词库词条、学习进度、会话、抗遗忘、目录、审计 | 取代 `better-sqlite3`；`schema.sql` 作为基线来源，转为 D1 migrations |
| R2 | 词库 zip/manifest、共享发音缓存、历史 PDF | 取代 `data/source-books`、`data/cache/wordbooks`、`data/cache/audio` 等本机文件路径 |
| Queues | 自建词库释义补全的异步队列与重试 | 取代 `services/enrichment.ts` 的进程内队列 |
| Workflows | 词库导入/版本更新的长任务编排与断点重试 | 取代 `services/wordbooks.ts` 的请求内下载/导入与全量 SQLite 事务 |
| Browser Run | 将现有 A4 版式 HTML 渲染为 PDF | 取代 `pdf/render.ts` 中的 `playwright-core` 与系统 Chromium |
| Cron Triggers | 每日 manifest 同步/目录刷新、过期会话和缓存清理 | 新增；当前没有后端定时任务 |
| Rate Limiting | 登录、注册、管理登录的边缘限流 | 新增；当前没有任何登录限流或失败锁定 |

### 2.3 请求路径

- **页面与资源**：`GET /assets/*` 命中文档；`/`、`/learn`、`/admin/users` 等 history 路由由 Static Assets 的 `not_found_handling: single-page-application` 返回 `index.html`；`/api/*` 必须先交给 Worker，不能被 SPA fallback 吞掉。Wrangler 的静态资源配置需对 `/api/*`（及 `/api`）声明“Worker 优先”，并保留当前语义：`/api` 未匹配返回 JSON 404，非 API 的 GET/HEAD 才回退 HTML。
- **API**：Hono 按“CSRF 校验 → 维护模式 → 自建词库功能开关 → 鉴权 → 业务处理 → 统一错误体”顺序执行。当前应用级中间件在 `apps/api/src/app.ts`，迁移时要保持相同次序，尤其是维护模式白名单与 403/503 错误码。
- **写请求**：默认使用 D1 主库会话（`first-primary`），完成后返回 D1 bookmark。
- **普通读**：在通过安全判定后读取最近只读副本。
- **PDF**：Worker 读取用户、日期、词库和 IPA 版本对应的数据 → 查 R2 历史缓存 → 未命中则调用 Browser Run → 保存历史缓存并返回字节流；失败返回 `503 PDF_UNAVAILABLE`，前端继续回退浏览器打印。
- **后台任务**：`POST /api/custom-banks/:id/enrich` 只负责入队；词库导入/更新由 Cron 或受控流程触发 Workflow。用户请求不等待第三方词典、zip 解析或批量 D1 写完成，也不触发词库重任务。

### 2.4 代码组织与既有 API 的保留

建议新增 `apps/worker` 作为 Worker 包，`apps/api` 原样保留到上线验收，作为对照与回退。目标结构可以是：

```text
apps/worker/
  wrangler.jsonc
  migrations/               # D1 基线及后续迁移
  src/
    index.ts                # Worker fetch 入口
    app.ts                  # Hono 装配与中间件顺序
    routes/                 # 49 条 /api 路由，按现有分组迁移
    services/               # 会话、抗遗忘、词库、词典、PDF 等业务
    db/                     # D1 访问层、会话/主库/批次封装
    jobs/                   # Queue 消费者与 Workflow 步骤
    pdf/                    # 复用 A4 HTML 版式；移除 Chromium 启动
  tests/                    # Worker pool + D1/R2 本地 bindings
```

`packages/shared` 的日期、21 天排期与 120 词抽样没有 Node/数据库依赖，可直接复用。`apps/web` 不需要改页面与路由；API 客户端只需追加 D1 bookmark 的透明透传（见 3.3），不需要重写交互。Hono 路由必须沿用现有 49 条路径（完整清单见附录 A），不要用新的 URL 设计替代旧契约。

## 3. 核心性能设计

### 3.1 D1 数据模型与迁移方式

现有 16 张表如下，迁移时保留表名、主键、外键、级联、唯一约束和状态枚举。`session_*` 是两张表，`anti_*` 是三张表，不能只迁其中一张。

| 表 | 作用 | 迁移时需保留的关键约束/字段 |
|---|---|---|
| `users` | 账号、口令、角色、禁用、时区 | `username` NOCASE 唯一；`role` 枚举；`disabled_at`；`password_hash`；`last_login_at` |
| `auth_sessions` | 30 天登录会话 | `token_hash` 主键；`expires_at`；外键级联删除 |
| `site_settings` | 单行站点配置 | `id=1`；注册/维护/功能开关；默认主题/时区；邀请码 |
| `banks` | 官方/自建词库 | `slug` 唯一；`kind`；`owner_user_id`；`version` 是词库内容版本而非并发锁 |
| `words` | 词条与释义 JSON | `(bank_id, normalized)` 唯一；`enrichment_status`；`rank`；音频参数 |
| `user_settings` | 每用户当前词库、发音/释义源、口音、主题 | `current_bank_id` 可为空；用户外键级联 |
| `user_words` | 每用户每词状态与首听/学会日期 | 主键 `(user_id, word_id)`；`status` 四态；日期字段决定排期与打印 |
| `study_sessions` | 学习/复习/抗遗忘会话 | 6 种 phase、3 种 status；部分唯一索引保证同用户同词库同类型仅一个 active；`revision` |
| `session_filter_steps` | 筛词判定栈 | `UNIQUE(session_id, step_no)`；活跃判定按 `(session_id, word_id)` 唯一；撤销不物理删步骤 |
| `session_words` | 会话词、分组、听音与作答 | 主键 `(session_id, word_id)`；`result` 首次作答不可改；`heard_at` |
| `anti_cycles` | 每词一条抗遗忘周期 | `UNIQUE(user_id, word_id)`；`base_on`；`completed_at` |
| `anti_occurrences` | 每周期 6 次到期任务 | `UNIQUE(cycle_id, day_index)`；`day_index` 1–6；`status`；`due_on` |
| `anti_day_answers` | 当天去重作答 | 主键 `(user_id, bank_id, local_date, word_id)`；当天累计报告来源 |
| `dictionary_cache` | 在线释义缓存 | `cache_key` 主键；`expires_at`；可丢弃、可重建 |
| `wordbook_catalog` | 81 本词库目录与导入状态 | `slug` 主键；`idle/downloading/ready/failed`；`bank_id`；`sha256`、`file_size`、`word_count`、`version` |
| `app_meta` | 小型键值元数据 | manifest 等缓存元数据；当前全量 manifest 正文也在此表中 |

**迁移方式必须改变。** 当前 `apps/api/src/db/client.ts` 每次打开数据库都会读取 `schema.sql` 并执行幂等补列/补索引，没有迁移目录、版本表或 `user_version`。目标改为：

1. 以现有 16 张表 + 约束为基线生成第一份 D1 migration（建议路径 `apps/worker/migrations/0001_baseline.sql`），部署时显式执行，不在 Worker 请求中建表。
2. 新建 `admin_audit_log` 的迁移作为后续文件；之后所有 schema 变化走“新增迁移文件”，禁止回写修改已执行迁移。
3. 删除连接级 `journal_mode=WAL`、`busy_timeout`、`foreign_keys` 等本机 PRAGMA 用法；D1 的外键、部分索引、CHECK、COLLATE、AUTOINCREMENT 行为需在首个 migration 后用集成测试验证，不假定与 better-sqlite3 完全一致。
4. `app_meta` 保留小型元数据；当前 `wordbook.manifest.body`（实测 34,091 字符）这类完整 manifest 正文迁到 R2 对象，D1 只保留版本/etag/时间等轻量键，避免把大 JSON 放进数据库热路径。
5. 保留 `sqlite_sequence` 对应的自增高水位语义。当前库的自增高水位高于现存行，导入固定 ID 后要验证下一次插入不会与历史 ID 冲突。

`admin_audit_log` 是计划明确新增的表，建议至少包含：`id`、`operator_user_id`（失败登录可为空）、`target_type`、`target_id`、`action`、`result`、`created_at`。不要记录密码、会话 token、邀请码明文或请求体。审计表只追加、不通过普通业务 API 修改。

### 3.2 主库、读副本与一致性

D1 写操作全部走主库；普通读走最近只读副本。这里的关键不是“把所有 GET 都当只读”，而是先区分访问类别：

| 访问类别 | 例子 | 目标策略 |
|---|---|---|
| 安全判定读 | 校验 `auth_sessions`、`users.disabled_at/role`、维护模式、注册开关、功能开关、管理员守卫 | 走主库或等价强一致路径。副本延迟会重新放行已退出/已禁用会话或已关闭功能 |
| 写及写后立即读 | 答题、筛词、切换 phase、完成会话、修改设置、选择词库、管理操作 | `first-primary`；同一请求内复用 D1 会话；把 bookmark 传给紧随其后的读 |
| 有副作用的业务 GET | 会话读取/补词、抗遗忘清理、词典缓存写入、词库清理、首次站点设置初始化等 | 不按纯读处理；无 bookmark 时走主库写会话。能在迁移/注册/初始化/Cron 中前置的写入应前置 |
| 普通业务读（历史） | 个人主页历史统计、抗遗忘日历、自建词库列表、后台展示列表、历史日期打印 | 通过安全判定后用最近副本 |
| 当天打印/PDF | `GET /api/print/daily`、`GET /api/print/pdf` 读取当天 `learned_on` 与 `learning/learned` 的词条 | 刚听音/完成学习后可能立即可打印，属于写后立即读：当天请求走主库或携带最新 bookmark；只有历史日期可用副本/缓存 |
| 公共缓存读 | `/api/site`、官方 manifest/目录 | Cache API + ETag；首次初始化需在部署/迁移时完成；具体边界见第 4 节 |

**必须按写路径处理、不能误走只读副本的现有 GET：**

- `GET /api/sessions/:id`：抗遗忘跨日访问会置 `abandoned`，复习会话会补入当日新学词并递增 revision（`apps/api/src/services/sessions.ts`）。
- `GET /api/anti/today` 与 `GET /api/banks/:bankId/home`：会调用过期抗遗忘会话清理（`apps/api/src/services/anti.ts`、`home.ts`）。
- `GET /api/dictionary/lookup`：在线查词会读写 `dictionary_cache`（miss 时先拉第三方再写缓存，命中时可能惰性删过期行）。查词仍要同步返回，不能简单改成异步；目标把该缓存路径固定到主库（或只让带最新 bookmark 的读参与），不能把整个 GET 当作无写副本读。
- `GET /api/wordbooks`（尤其 `?refresh=1`）与 `POST /api/wordbooks/refresh`：当前会刷新 manifest、写 `app_meta`、同步 catalog，并在读取时执行 stale `downloading` 清理。目标把远端 manifest/下载与 stale 清理移到 R2/Cron/受控流程（见 3.5）；带 `refresh=1` 的 GET 只做读取/比对、不写 D1，目录元数据校准仅由带 CSRF 的 POST 或 Cron 执行。
- `GET /api/site`：首次访问会通过 `ensureSiteSettings` 插入单行设置。目标在迁移时预置该行，让公开读真正只读；若缺失，仍应由主库初始化。
- `GET /api/auth/me`：`getBootstrap` 会补建或修正 `user_settings`。目标在迁移/注册时保证设置行存在，让该 GET 成为纯读；仍保留主库兜底，避免读到旧副本后重复写入。
- `GET /api/print/daily` 与 `GET /api/print/pdf`：按账号时区的 `learned_on` 取当天词（`status IN ('learning','learned')`）；首听或学习完成后可能马上进入当天打印，因此当天打印必须读到最新写入的数据。
- `GET /api/anti/calendar` 本身不写库，但没有必要在未通过安全校验前读副本。

发音和 PDF 的 GET 还会写 R2 缓存/历史 PDF；R2 写入不属于 D1 副本一致性问题，但必须在鉴权后发生，且当天 PDF 不长期缓存（见第 6、4 节）。

**写后立即读的 bookmark 传递。** D1 的 Sessions API 可在一次写会话后取得 bookmark，后续查询携带该 bookmark 即可看到刚写入的数据。当前前端在答题/切换阶段后会在 6 秒轮询或重新加载时再发 GET；若这些 GET 随机落到副本，会把旧快照覆盖回界面。目标做法：

1. 所有写请求在响应中附带 D1 bookmark（内部响应头，名称实现时确定），同请求内“写后再读”直接复用该 D1 会话。
2. `apps/web/src/api/client.ts` 透明保存最近 bookmark，并在后续请求中回传；页面交互和路由不变。这属于传输层小改动，不是重写前端。
3. 页面刷新或 bookmark 缺失时，`/api/sessions/:id` 与安全判定走主库；拿到新 bookmark 后再传递。
4. 不在不同用户/不同来源之间共享 bookmark，也不把它写入 URL、日志或缓存对象。

**安全判定走主库的影响要纳入容量评估。** 每个已登录请求都要验证会话，若全部走主库，主库读压力会上升。这里选择安全一致性优先：D1 仍可承担大量普通读；若 staging 压测显示主库成为瓶颈，只能在不违反计划的前提下调整安全读策略与缓存，不得改回本地 API 或引入计划外数据库。

### 3.3 事务改写：`batch()`、条件更新与幂等

当前所有业务写路径依赖 better-sqlite3 的同步事务（`db.transaction(...).immediate()`）。D1 不提供可跨网络往返的交互式读改写事务，因此以下语义必须重写，不能机械替换 API：

- 当前事务里先读状态、再校验、再插入/更新，D1 中要让**每一条写语句都带上前置条件**（如 `WHERE revision = ?`、`WHERE result IS NULL`、`INSERT ... WHERE NOT EXISTS (...)`），或依赖唯一索引，最后由版本递增语句作为提交标记。
- D1 `batch()` 中某条 SQL 报错可中止提交，但“条件不满足”通常只是 0 行变化，不是错误。因此必须检查批次结果中的变化行数；任何关键条件未满足都视为冲突，重新读取并有限重试，不能把“batch 返回成功”当成“所有业务前置条件都成立”。
- 多批次的工作（例如导入整本词库）不能假设跨批次有 ACID 回滚；必须逐批幂等、可重跑，并由最后的状态切换表示完成。
- 继续使用现有 uniqueness 作为最后防线，而不是只靠应用层判断。

现有 `revision` 只是变更计数，不能直接声称已有乐观锁。目标把它用于 `study_sessions` 的条件更新：服务端读取当前 `session` 与 revision，在批次中为变更语句加上 `revision = 期望值`，并递增 revision；0 行变化时重读、判断操作是否已经生效（幂等）或重试。无需要求前端提交 revision 字段。

| 现有写流程 | 目标处理 | 幂等/冲突约束 |
|---|---|---|
| 注册（用户 + 设置 + 会话） | 口令哈希在事务外计算；用 D1 `batch()` 写 `users`、`user_settings`、`auth_sessions` | `username` 唯一；重复注册返回 400；不要复制 BetterSQLite 的 `tx.immediate()` |
| 筛词/撤销（步骤 + `user_words` + revision） | 把“未判定”“45 个上限”“仍是 screening”写进条件写；批次后检查行数 | `(session_id, step_no)`、活跃 `(session_id, word_id)` 唯一；重复判定 409 `ALREADY_DECIDED`；版冲突后重读按幂等处理 |
| 听音（`session_words.heard_at` + `user_words`） | 条件更新 `heard_at IS NULL`；首次听音与 `user_words` 起始写入同批；先到者生效 | 已有 `heard_at` 直接返回；`first_heard_at`、`learned_on` 取首次；不要重复覆盖日期 |
| 作答（答题 + 抗遗忘结清 + 日答案 + revision） | 用 `UPDATE ... WHERE result IS NULL` 竞争首次作答；anti 的 occurrence 关闭、`anti_day_answers` 写入、cycle 完成判定同批；重读后用主键记录结果 | 已答返回 `accepted:false` + 原结果；`anti_day_answers` 主键去重；`anti_occurrences` 只关闭 `pending` 且 `due_on <= local_date` |
| 学习测试完成（置 learned + 建 cycle + 6 条 occurrence + 冻结报告） | 按词分片幂等插入 cycle/occurrence；所有词完成后用条件更新把 active 改为 completed 并写 `summary_json`；未完成时重试补写 | `anti_cycles UNIQUE(user_id, word_id)`、`anti_occurrences UNIQUE(cycle_id, day_index)`、报告冻结后直接返回；不能因为半途失败把会话标成完成 |
| 复习当日补词（在 GET 里触发） | 保留现有 GET 合同，但强制主库写会话；用唯一 `(session_id, word_id)` 防重；补词后递增 revision | 只对当天 active review 生效；重复 GET 不重复插入；不要把补词放到只读副本 |
| 自建词库增删/导入/批量删除 | 限制检查下沉到条件语句；批量分片；删除前仍要确认不存在 active 会话；保留现有 50/20,000/2,000/2MB 边界 | 词库归属、`(bank_id, normalized)` 唯一、活动会话保护；超限整体拒绝，不产生半截数据 |
| 官方词库导入/更新 | 交给 Workflows，逐批 upsert；`wordbook_catalog.status` 作为进度/可用性状态；最后置 `ready` | `slug`、`(bank_id, normalized)`、`sha256/version`；已有 bank id 和词 id 要保留，用户进度不能被删除 |

现有 `/api/wordbooks/catalog/:slug/select` 会“先下载并导完整本，再选中”，目标因 81 本已预导入改为“已 ready 直接选中”；版本更新应异步完成，不在用户请求里等待整本导入。这是计划要求的用户可感知行为变化，需要前端状态适配（见第 8 节），不能在 Worker 里继续同步执行旧逻辑。

### 3.4 索引与查询性能

计划点名的索引已在代码中：`idx_user_words_bank_status(user_id, bank_id, status)`、`idx_anti_occ_due(user_id, bank_id, status, due_on)`、`idx_study_sessions_user_bank(user_id, bank_id, kind, status)`；`auth_sessions.token_hash` 是主键。另有 `idx_user_words_bank_learned_on`、`idx_anti_occ_word`、`idx_session_words_session_group`、`idx_wordbook_catalog_bank` 等，以及只在 `migrateSchema` 中创建的 `idx_banks_owner`、`idx_words_enrichment`（`idx_wordbook_catalog_bank` 在 schema 与 migrateSchema 中重复声明）。迁移时不要重复建同名/重复索引。

按实际查询，目标还需要重点验证并补充：

- `words(normalized)`：字典回退和释义补全按 normalized 跨库查询，现有 `(bank_id, normalized)` 唯一索引不能单独服务这种查询；81 本全量入库后这是高收益索引。
- `findLocalWord` 还包含 `lower(headword) = ?` 的兜底；应改为可命中索引的规范化查询，或在 D1 验证表达式索引/查询重写，避免全表扫描。
- `dictionary_cache(expires_at)`：Cron 清理过期缓存需要；当前只有主键，按 `expires_at` 删除会扫描。
- `auth_sessions(expires_at)`：Cron 清理过期会话需要；现有 `idx_auth_sessions_user` 不能服务全局时间范围。
- `admin_audit_log(operator_user_id, created_at)` 与 `(created_at)`：审计查询按操作人和时间过滤。

查询应尽量用集合式 SQL 和批量绑定，避免 D1 上逐词/逐行往返。当前 `completeSession` 会按词循环做 lookup/insert，`addWordsToBank` 和各导入路径也是在循环里准备语句；迁移时先收集数据，再按 D1 batch 分片提交。不要把所有行塞进一条巨 SQL，批次大小需按 D1 限制和 Worker 内存/CPU 在 staging 实测后确定。

### 3.5 81 本词库预导入与目录读取

目标是在 D1 中预先导入全部 81 本。当前仓库事实：81 个 zip 与 v2 manifest 齐全，manifest 声明 153,003 词；本地 D1 等价库只有 3 本 ready（9,670 词），其余 78 条为 idle。迁移不能把“目录有 81 行”当成“已导入 81 本”。

- 初始切换前，在 staging 和最终 D1 上用 Workflows 导入剩余 78 本；全部 `ready` 后再切流量。实际行数以按 `normalized` 去重后的入库数为准，manifest 数字只用于校验上限和告警。
- 官方目录和 manifest 可缓存，但 `/api/wordbooks` 仍要合并用户私有的自建词库，因此响应本身不能公共缓存（见第 4 节）。
- R2 中保存原始 zip 与 manifest；Worker 不依赖本机磁盘、GitHub 实时下载或 `curl`。当前 `zip_url` 多为 `data/source-books/...` 相对路径，目标由 slug/version 映射到 R2 key；`zip_url` 保留来源信息，不再直接作为 Worker 下载地址。
- 当前服务默认从 GitHub raw 的主分支拉 manifest（`WORD_BOOK_MANIFEST_URL`），下载失败还会回退系统 `curl` 或本地种子 zip；这些运行时依赖在 Worker 中全部移除，由 R2 发布 manifest/zip、Workflow 导入和 Cron 目录同步替代。
- 版本更新保留 `banks.id`、已有 `word_id` 与学习进度；源中删除的词不自动删除（现有导入行为）。
- 刷新入口的保留契约：普通 `GET /api/wordbooks` 只读 D1 中已同步的目录并合并自建词库；`GET /api/wordbooks?refresh=1` 绕过公共缓存重读 R2 已发布 manifest 并做比对，**不写 D1、不触发 Workflow**；`POST /api/wordbooks/refresh` 在 D1 主库校准 catalog 的轻量元数据/版本标记并返回更新后的 `WordbooksResponse`，但**不下载 zip、不在请求内导入、也不触发 Workflow**。词库更新仍由 Cron/受控运维触发，保持现有“登录 + CSRF”保护；刷新只读取可信 R2 manifest，不能成为任意内容写入入口。这样现有“刷新词库清单”按钮有确定语义，前端可把提示从“已刷新”改成“已检查更新，后台按计划处理”。
- `POST /api/wordbooks/catalog/:slug/select` 对已 ready 的最新版直接设为当前词库；若只有旧版本可用而新版本尚未完成（未开始或 downloading），则返回当前可用 bank 与状态，由 Cron/受控流程继续处理，不能把整本导入变成同步阻塞，也不能由用户请求启动重任务。所有入口都保持 `{bank, catalog}` 返回形状，避免前端返工。

## 4. 边缘缓存

### 4.1 静态资源

现状：`apps/web/dist` 实测共 620 个文件、约 19MB，其中 `assets/` 内 609 个文件（含 588 个 Noto Sans SC 分片字体）；`@fastify/static` 使用默认值，所有静态文件都是 `Cache-Control: public, max-age=0`，没有 immutable 长缓存。Vite 输出文件名带内容哈希，`index.html` 使用根绝对路径（`base` 为 `/`），前端是 BrowserRouter。

目标：

- `/assets/*` 的哈希资源设置 `Cache-Control: public, max-age=31536000, immutable`。
- `index.html` 及 SPA fallback 的 HTML 不参与缓存（至少 `no-cache, must-revalidate`，严格要求不驻留时用 `no-store`），避免发布后仍使用旧的 chunk 引用。
- 继续用 `not_found_handling: single-page-application`；`/api` 与 `/api/*` 由 Worker 先处理，保持 JSON 404，不能被 fallback 成 HTML。
- 用 Workers Static Assets 支持的响应头配置（如 `_headers` 规则；以锁定的 Wrangler/Cloudflare 版本为准）落实缓存策略。上线验收必须真正请求 `/assets/<hash>`、`/learn`、`/api/not-exist` 与 `/` 检查响应头，不能只看构建产物。
- 构建产物由 CI 生成，继续 gitignore；不要在子路径部署，除非同时改 Vite `base` 和 PWA `start_url`/`scope`。当前方案保持根路径。

### 4.2 公共 API、ETag 与私有响应

计划中的公共缓存对象包括 `/api/site`、manifest 与官方词库目录。实现时要避免把用户私有部分一起缓存：

- `/api/site` 是真正的公开读，可由 Cache API 缓存；响应带 ETag，客户端带 `If-None-Match` 时返回 304。内容只来自 `site_settings` 的公开投影，不泄露邀请码。
- 官方 manifest/目录作为独立公共数据缓存（带内容版本/ETag），再在请求内合并自建词库等用户数据，组合后的 `/api/wordbooks` 响应设 `private, no-store`。
- 管理员修改站点设置、注册/维护/功能开关或词库目录版本后，要更新 ETag/缓存版本并清理对应缓存。维护模式等运行开关需要短 TTL 或主动失效；在 staging 验证多地点/多 Pop 的切换延迟，不能依赖长时间缓存保证安全。
- 用户相关接口一律 `private, no-store`：`/api/auth/me`、设置、会话读写、自建词库、后台管理、打印数据、`/api/wordbooks` 的合并响应等。
- 当前已存在的私有缓存头要继续保留：`GET /api/sessions/:id` 的 `no-store`、自建词库导出的 `no-store`；音频的 `private, max-age=3600` 可按新缓存方案调整，但不能变成公共 CDN 可越权访问的资源。

Cache API 的缓存键不要包含 Cookie；如果响应因用户而异，就不能放进共享缓存。ETag 是内容协商，不是鉴权替代品。

### 4.3 音频缓存与 Range

- 发音字节按现有来源顺序（自动：有道 → 百度 → 爱词霸，再浏览器 TTS）回源一次，成功后写入 R2，并用 Cache API 加速热门音频。
- 端点仍先完成登录校验与参数校验，再查缓存/R2，避免未登录请求通过缓存绕过鉴权；R2 bucket 不公开，字体/词库包也通过受控路径提供。
- 支持 HTTP Range：完整对象可缓存；收到字节范围请求时返回正确的 206、`Content-Range`、`Accept-Ranges` 与长度。Cache API 与 R2 的组合行为需单独测试，不能假设部分响应会被标准缓存正确缓存。
- 失败不写缓存；保留现有字节合法性检查与来源回退。当前本地音频缓存位于 `data/cache/audio`，迁移后不再使用本机磁盘。

### 4.4 目标与边界

计划性能目标为静态边缘命中、读接口 p95 约 <200ms、写接口 p95 约 <300ms、PDF 约 2–6 秒。这些是验收目标，不是代码保证：D1 读副本与 Cache API 的实际命中、安全判定走主库的开销、Browser Run 冷启动和第三方数据源都必须用 staging 数据实测。

## 5. 后台与重任务

### 5.1 词库导入/更新：Workflows

当前 `services/wordbooks.ts` 在请求内下载 zip、校验大小/SHA-256、用 `adm-zip` 解析、在单个 better-sqlite3 事务内导入并 `rename` 缓存，失败后整批回滚。这在本机成立，但在 Workers 中无法照搬：没有本地文件系统、不能长事务、一次请求也不适合长时 CPU。目标由 Workflow 编排：

1. 从 R2 读取 manifest 条目与 zip；校验 `fileSize`、SHA-256、zip 可解析、至少有一个有效词。SHA-256 用 Web Crypto/流式方式实现，不依赖 Node `fs` 或 `createHash`；当前 `adm-zip` 是整包 Node 依赖，必须在 Worker/Workflow 运行时验证，必要时换成 Workers 兼容的 zip 解析实现。
2. 解析 JSONL 词条；保留 `normalized` 去重和“已有词 id/进度不删”的语义。
3. 分批写入 D1：先确保官方 bank（同 slug 不撞自建 bank），再按批次 upsert 词条；每批可重跑且不破坏已有进度。已有 bank 的 `id` 和当前 `version` 在全部批次成功前保持不变。
4. Manifest 同步（Cron 或 `POST /api/wordbooks/refresh`）先把 `wordbook_catalog` 的新版本/校验值写入，暂时保留 `banks.version` 为旧值，使 `updateAvailable` 可见；Cron/受控流程认领更新时再把 catalog 条件置为 `downloading` 并启动 Workflow。只有全部批次成功，才把 `banks.version` 推进到新版本、写 `downloaded_at` 并置 `ready`；失败写 `failed` 与原因，重试/断点续跑。
5. 当前 `mapCatalogBook` 以 `bank.version !== catalog.version` 计算 `updateAvailable`。目标在 Workflow 成功前保持 `banks.version` 为旧值，因此 catalog 更新后会显示 `updateAvailable=true`；当 Cron/受控流程已把 `status` 置为 `downloading` 时，前端同时看到“有更新 + 下载中”，不能误以为已完成；成功后两者一致，`updateAvailable=false`。**注意当前 `importBookIntoBank` 在导入开始时就会更新 `banks.version`，目标必须把版本推进延后到全部批次成功，否则界面会在词条尚未写完时就显示版本已切换。**

**需要明确的实现边界：** 当前整本导入由单个 SQLite 事务保证“要么全成、要么全回滚”。D1 的分批写入跨多个批次，无法保持同样的大事务原子性。若批次中途失败，D1 可能已包含部分新版本行，用户请求可能读到混合版本。目标实现必须：把 `wordbook_catalog.status` 保持为 `downloading` 直到全部完成；对重试采用幂等 upsert；把“版本何时对用户可见”作为明确规则。**是否接受更新窗口内的短暂混合版本，还是必须提供强一致切换，属于待确认项（见第 11 节）；在确认前不得通过引入计划外新表/新数据库或 Durable Object 来绕开计划架构。**

当前同 slug 的“并发下载合并”只是进程内 `WeakMap`，跨 Worker isolate 不成立。目标改用 D1 中 `wordbook_catalog.status` 的条件切换、Workflow 幂等步骤和 Cron 对 stale 状态的修复，不引入 Durable Object。

触发方式：每日 Cron 从 R2 的已发布 manifest 或已标记的 `updateAvailable` 发现版本变化后触发 Workflow，运维也可在受控流程中触发；用户侧刷新只做 manifest 比对/轻量目录校准，**不触发 Workflow**，避免任意登录用户反复启动重任务。当前 49 条路由没有“管理员词库更新”接口，是否需要新增受控管理入口、以及更新期间前端如何呈现，需在实施方案中确认。`POST /api/wordbooks/catalog/:slug/select` 不再承担“现场下载整本”或启动重任务的职责。

### 5.2 释义补全：Queues

现状必须先纠正：**没有 setInterval**。`EnrichmentQueue` 在 `apps/api/src/routes/customBanks.ts` 初始化，纯内存、并发 3、用 `queueMicrotask` 调度；进程启动时 `enqueuePending()` 只重排 `pending`，失败词不会自动重试。多实例之间没有共享队列，进程退出会丢未完成任务。

目标：

- 在新增/导入词条、重排失败词、`POST /api/custom-banks/:id/enrich` 时向 Queue 投递任务；消息只携带必要标识，消费者重新读取当前词条状态，避免对已删除/已完成的词重复工作。
- 消费者按现有词典回退顺序和超时策略批量拉取释义，归一化后写 `words` 与 `dictionary_cache`；保留“用户已有释义不覆盖”的条件更新。
- 失败按 Queue 机制重试，最终失败仍落为 `failed` 并可在页面重试；重复投递/重试不能覆盖用户主动填写的释义。
- 队列并发需与第三方站点的实际承受能力匹配，并监控失败率；不要从 Worker 请求内直接 `await` 整批第三方请求。
- 现有 `ENRICHMENT_CONCURRENCY=3` 可作为初始参考，但上限应在 staging 和第三方可达性测试后确定；本文不预设新的阈值。

### 5.3 Cron Triggers

Cron 只做低风险、幂等、可重入的维护，写操作走 D1 主库：

- **每日 manifest 同步**：从 R2 的已发布 manifest 重建/刷新官方目录和版本标记，不访问本机文件、不实时从 GitHub 下载 zip。发现新版本时按受控策略触发 Workflow。
- **过期会话清理**：按 `auth_sessions.expires_at` 删除，索引见 3.4；保留现有 30 天 TTL 语义。
- **临时缓存维护**：清理过期 `dictionary_cache`、残留的 `downloading` 状态、R2 中按时效管理的临时/历史对象；不删除仍被 catalog 引用的原始 zip 和当前可用 PDF。
- **不替代业务惰性清理**：现有跨日抗遗忘会话闲置清理与复习补词属于业务状态变更，继续由对应读写路径执行；Cron 可做补充清理，但不得改变“跨日已答生效、未答留待之后”的规则。

### 5.4 同步请求边界

用户上传文本、批量删除仍按现有 API 同步处理，但必须有明确上限：自建词库路由的请求体上限 8MiB；导入内容 2MB、单次最多 2,000 词；每用户最多 50 个自建词库、每库最多 20,000 词；单次批量删除最多 2,000 词。AI 识图仍只在浏览器本地（原图上限 25MB、单次提取 2,000 词由前端约束），服务端只接收确认后的单词文本。

同步写入使用 D1 batch；超过现有上限的输入按当前契约拒绝，不能因迁移到 Worker 就变成“无限接受”。词库整本导入/版本更新和释义补全是异步；如未来需要更大的自建词库导入，需另行设计任务入口，不能在本次迁移中偷偷扩展 API。

## 6. PDF

### 6.1 复用现有版式，替换渲染器

当前 `apps/api/src/pdf/render.ts` 的 A4 HTML 版式完整：A4 纵向，每行 3 组、每组 5 词、每页 24 组 / 120 词，左英右中可选 IPA，HTML 转义、分页与页眉页脚都已实现。迁移时保留并复用这段 HTML 生成逻辑，删除 `playwright-core`、系统 Chromium 探测、常驻浏览器、预热与关闭逻辑；改由 Browser Run 的 Quick Actions 把同一份 HTML 转为 PDF。

路由契约保持不变：无词时 `409 NO_WORDS_TO_PRINT`；Browser Run 不可用/超时/失败时 `503 PDF_UNAVAILABLE`。前端 `PrintPage` 已在该错误码时自动调用 `window.print()`，此回退必须保留。

### 6.2 字体与字形

现状只有 `Saira.ttf` 随源码内嵌为 base64；中文和 IPA 依赖系统字体（`Noto Sans CJK SC`、`Noto Sans`、`DejaVu Sans`）。Browser Run 的渲染环境不保证有这些系统字体，不能假定与当前本机一致。目标：

- Saira、中文（Noto Sans SC）和覆盖 IPA 的字体由 Worker Static Assets 提供只读公共 URL（也可由 Worker 代理 R2 对象），Browser Run 才能拉取到；R2 bucket 本身不开放公共读。保留 OFL/第三方许可文件。
- 用 Browser Run 实际渲染一次含中文、音标、长释义、多页的样例，校验不漏字、不替换字形、不出现字体回退造成的拥挤；本机单元测试不能代替这项验收。
- 前端界面字体子集化/预加载与 PDF 字体是两套消费方，不能为了省体积破坏终末地主题的字体效果；PDF 仍需真实中文和 IPA 字形。

### 6.3 历史日期缓存与当天数据

按计划，历史日期 PDF 可按“用户 + 日期 + 词库 + IPA 版本”缓存到 R2；当天数据不长期缓存，避免学习结果变化后仍下载旧表。写入前要确认目标是历史日期，并保持鉴权，R2 不公开。

缓存键当前缺少“词库内容版本”：自建词条可编辑，官方词库更新也可能改变释义；如果仅按用户/日期/词库/IPA 缓存，历史 PDF 可能在内容更新后永久陈旧。是否把 `banks.version` 或词条更新时间纳入缓存键需要在实施时确认，不能在未确认时直接使用永不过期缓存。

### 6.4 容量与降级

Browser Run 按 Paid 的 10 小时/月配额设计，免费额度不足；并发和失败率要监控。PDF 请求必须登录、校验 bank 访问权限、复用现有每日词筛选；Browser Run 失败时返回现有错误码并回退浏览器打印，不能把失败变成空白下载。历史缓存命中不消耗 Browser Run 配额，但缓存清理和对象数量需纳入 Cron。

## 7. 安全与认证

### 7.1 口令与旧账号兼容

现有口令格式是 `scrypt$N$r$p$salt_b64$hash_b64`（N=16384、r=8、p=1、64 字节），使用 `node:crypto` 的异步 `scrypt` 与 `timingSafeEqual`。计划要求先验证 Workers 运行时是否支持；这一项是迁移前的硬门槛，不能直接假定支持或直接改成 PBKDF2：

- 在目标 Paid Worker 中运行真实兼容性测试，验证现有哈希可校验、可生成新哈希、错误口令拒绝、CPU/内存耗时在 30s CPU 限制内；同时测试 `timingSafeEqual` 与随机数生成。
- 若兼容，保留 scrypt 与现有字符串格式，迁移无需重置口令。
- 若不能兼容，需要同时实现“旧 scrypt 哈希校验 + 校验成功后重写为 PBKDF2”的渐进升级。**仅用 PBKDF2 无法校验旧的 scrypt 记录**；若 Worker 内无法执行 scrypt 验证，就必须另有可验证旧口令的工作负载，或决定强制重置。该决定属于执行前待确认项，不能承诺“下一次登录自动迁移”却不给验证手段。
- 无论哪种算法，都不在日志、响应或审计中输出明文口令、盐或哈希；管理员后台仍不提供查看密码。

### 7.2 Cookie、会话与 CSRF

- 继续使用 `ee_session` Cookie，HttpOnly、SameSite=Lax、30 天；目标补上 `Secure`（staging/prod 均为 HTTPS）。数据库仍只存 token 的 SHA-256 哈希；迁移后 token 生成、哈希与比较改用 Web Crypto/等价运行时能力，避免依赖 Node `randomBytes`/`createHash`。
- 所有非 GET/HEAD/OPTIONS 请求保留 `X-Requested-With: easily-english` 校验；CSRF 中间件顺序保持在路由之前，并保留当前对未匹配路径的行为测试。
- 保持同源 `/api`，不启用 CORS；现有 `APP_ORIGIN` 在代码中未被使用，不应为了 Workers 引入新的跨域方案。若未来绑定自定义域名，仍是同源访问。
- 管理登录与普通登录共用 Cookie 但独立接口；只有启用中的 admin 可进入，普通账号 403 `ADMIN_REQUIRED`。
- 维持现有管理员保护：不能删除/禁用/降级/强制下线当前自己，至少保留一个启用管理员，禁用/删除/重置密码按现有规则撤销会话。
- 会话清理 Cron 只能删除已过期记录，不得误删仍在有效期的会话。

### 7.3 限流与失败次数控制

当前登录、注册、管理登录没有任何限流或失败锁定。目标使用 Cloudflare Rate Limiting 对登录/注册/管理登录进行边缘限流，并增加失败次数控制：

- 边缘限流拦截高频撞库/注册洪水；失败次数控制防止针对单账号的持续猜测。
- 失败计数的存储位置、跨地点一致性和锁定时长尚未在代码或计划中规定；由于不能用 Durable Object 做单点，需在 D1 条件计数/既有表字段等方案中确认。本文不虚构表名或阈值；这是待确认项。
- 失败/锁定响应不能泄露账号是否存在；现有登录对不存在用户与错误口令统一返回 `INVALID_CREDENTIALS`，应保留。

### 7.4 管理后台审计与站点控制

- 新增 `admin_audit_log` 记录管理员登录成功/失败、账号创建/修改/禁用/启用/删除、重置密码、强制下线、站点设置与功能开关变更、词库更新操作等；字段见 3.1，写入走主库，不能因日志失败而回滚关键业务，除非安全评审另有要求。
- 不审计口令、token、邀请码值和完整请求体。查询入口仅 Admin；保留策略需确认，但审计表不提供普通用户访问。
- 维护模式、注册/邀请码、自建词库开关、AI 识图开关全部保留；继续由 D1 站点设置驱动。维护模式白名单保持当前范围（health/site/login/logout/admin），普通用户与访客返回 503；管理员仍可进入后台和主站。
- 安全相关开关读取走主库（见 3.2），避免关闭注册/开启维护后副本短时放行。前端维护页拦截不替代服务端校验。
- 本机 `pnpm admin:promote` 直接写 SQLite，迁移后不能在生产使用；已有 `KingDove` 的管理员角色由数据迁移保留，后续管理员提升走已有的管理后台能力或受控 D1 操作并留审计。注册/邀请码/默认时区的环境变量只是首次初始化 `site_settings` 的默认值，运行时仍以 D1 站点设置为准。

### 7.5 AI、密钥与数据边界

AI 提供商、API Key、模型列表与图片继续只在浏览器本地保存和直连；服务端不新增 AI 代理、不记录 Key/图片。Cloudflare 侧只放部署/运行所需的凭据与配置，通过 Wrangler Secrets/GitHub Actions Secrets 管理，不提交仓库。R2 中的词库/音频/PDF 对象不开放公共读；公开的是 Worker 静态前端资源，以及 `/pdf-fonts` 只读 PDF 字体资源（Worker Assets）。

## 8. 前端与资源

### 8.1 页面与路由不变

`apps/web` 继续使用 React 19 + Vite 6 + React Router 7；现有路由（`/login`、`/learn`、`/learn/session/:sessionId`、`/review/session/:sessionId`、`/anti`、`/anti/session/:sessionId`、`/profile`、`/print`、`/settings`、`/wordbooks`、`/wordbooks/ai`、`/wordbooks/:bankId` 及 `/admin*`）保持。SPA 深链由 Static Assets fallback 支持，不能只配置首页。

API 客户端继续请求相对 `/api/*`、带 Cookie 与 CSRF 头；不改自绘下拉框、日期选择器、复选框、登录页、PDF 预览或管理后台的交互。计划中的“页面/路由基本不改”按页面结构、路由和交互口径理解；需要的最小代码改动为：D1 bookmark 响应/请求头的透明存取、词库“更新/刷新”从同步下载改为异步状态后的提示/轮询，以及构建期字体子集化/预加载；这些不属于页面或交互重写。

### 8.2 静态资源与字体

现状 dist 共 620 个文件、约 19MB，其中 assets 内 609 个文件（含 588 个 Noto Sans SC 分片）；哈希 JS/CSS 适合长期缓存，字体是首屏体积的主要来源。目标在保留 Saira/Noto Sans/Noto Sans SC 视觉与终末地主题的前提下做子集化/预加载：只输出版本实际使用的字重与字形，保留 `unicode-range` 切片策略，首屏字体按需加载；图标/PWA manifest 按原路径提供。字体优化必须做实际设备验收，不能用压缩比例代替视觉验收。

构建产物仍由 `pnpm --filter @easily/web build` 生成，CI 在部署前构建；`index.html` 不缓存，哈希资源 immutable。`site.webmanifest` 当前 `start_url` 为 `/learn`、`scope` 为 `/`，方案不改变部署根路径。

### 8.3 词库交互的异步语义

预导入 81 本后，用户第一次打开词库中心应看到已就绪目录，选择就是“设当前词库”，不再触发下载。版本更新时，页面现有“更新并使用”按钮不能继续等待整本导入完成，需要显示“有可用更新/后台处理中”并在稍后刷新 catalog；选词库不能因后台更新被阻塞。现有“刷新词库清单”按钮可继续调用 `/api/wordbooks/refresh`，但其语义变为检查 R2 已发布 manifest 并校准目录，不重新下载也不启动 Workflow；提示文案应相应调整。计划要求 Workflows 不阻塞用户请求，因此这是必须接受的前端行为调整。

## 9. 迁移与发布

### 9.1 基础环境

1. 开通 Workers Paid；当前账户是 Free，登录 scrypt、词库导入和 PDF 会超出 Free 的 10ms/请求限制，Paid 的默认 30s CPU、D1 读副本和 Browser Run 10 小时/月是前提。
2. 在 Cloudflare 创建 staging/prod 两套 Worker、D1 数据库、R2 bucket、Queues、Workflows、Rate Limiting 绑定和 Cron；开启 D1 read replication。资源命名在创建时确认，本文不把建议名当作既定事实；生产 Worker 名按计划为 `easy-english`。
3. 使用默认域名 `https://easy-english.anxueshan2022.workers.dev`；自定义域名需要时再绑定。无论哪种域名，都保持同源 `/api`。
4. 在 `apps/worker/wrangler.jsonc` 固定兼容日期/标志、D1/R2/Queue/Browser/静态资源绑定和 `run_worker_first` 的 `/api` 路由；Worker 代码中不读取本机路径、不使用 `child_process`。
5. 在 GitHub Actions 配置 Cloudflare 凭据（Secrets）与 staging/prod 环境；创建 staging 分支/环境保护。不要把 token 写入仓库或日志。
6. 保留 `apps/api`、本机 SQLite 和 `data/source-books` 作为迁移期对照，不上线到生产流量。

### 9.2 Worker API

先搭 Hono 路由层 + D1 访问层 + D1 migrations，跑通 `GET /api/health`、`/api/auth/*`、`GET /api/site`。按现有 49 条路由的顺序移植（完整清单见附录 A），保留错误体 `{ error: { code, message, details? } }` 和状态码；Fastify 的 `inject` 测试改为 Worker fetch 测试。
