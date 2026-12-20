# Cloudflare Workers 部署与运维说明（生产 / 预发）

本文档对应已批准的迁移方案 [cloudflare-workers-迁移方案.md](cloudflare-workers-迁移方案.md)，说明生产 Worker `easy-english` 与预发 Worker `easy-english-staging` 的资源、配置、CI/CD、数据迁移、R2 词库发布、81 本预导入、切换与回滚。

> 本仓库不保存真实 Cloudflare API Token、账号 ID 或 E2E 管理员凭据；部署凭据放在 GitHub Environments 的 Secrets 中。当前部署的生产/预发 Worker、D1、R2、Queue 已创建，`wrangler.jsonc` 已填入真实 D1 `database_id`（资源标识不是 Secret），生产自定义域名为 `study.sumuxi.cfd`。迁移到其他账户时按第 2 节重建并替换资源。

## 当前部署记录（2026-12-20）

- 生产 Worker：`easy-english`，自定义域名 **https://study.sumuxi.cfd**（自定义域名已启用，TLS 正常），并保留 `https://easy-english.anxueshan2022.workers.dev`；预发 Worker：`easy-english-staging`（`https://easy-english-staging.anxueshan2022.workers.dev`，不绑定自定义域名）。
- Cloudflare 资源：生产/预发 D1、R2、Queue/DLQ 均已创建；D1 `read_replication` 已设为 `auto`；生产/预发 migrations 0001/0002 已应用。
- 生产 D1 已导入本地数据：KingDove 管理员 1 个、官方词库 81 本、官方词条 152,965 条、`wordbook_catalog` 81 行全部 ready、学习记录（user_words=5、study_sessions=4、anti_occurrences=30）保持不变。
- 生产 R2 已上传 81 个 zip 与 `wordbooks/manifest.json`（manifest 最后上传）。官方词库预导入共触发 78 个 Workflow：75 本由 Workflow 完成；`bec-2`、`chuzhongluan-2`、`gre-3` 因当前 Workers Free 账户的 Workflow 步骤 CPU 限制失败，已通过本地解析校验后离线写入 D1，最终 81 本全部 ready（152,965 词）。
- GitHub：`main` 推送到 `YangZiyueZY/EasyEnglishLearning`（含 Worker、迁移、脚本、工作流、字体）；`production` / `staging` GitHub Environments 与 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` secrets、`WORKER_URL` / `STAGING_URL` variables 已配置。`Deploy Worker` 在 main 上运行成功（D1 migrations -> Worker deploy -> `/api/health` 冒烟）。
- 生产冒烟已通过：在 `https://study.sumuxi.cfd` 注册临时用户 -> 学习会话（筛词 1 词、听音、测试、完成）-> 生成 A4 PDF（68,023 bytes）；PDF 中出现 Saira、Noto Sans SC（Regular/Bold）与 DejaVu Sans 字体。临时用户与连带学习记录已删除。
- **当前账户为 Workers Free**：`limits.cpu_ms` 不支持设置（部署报错 code 100328）；同时 D1 Free 每日 **100,000 行写入**配额被 152,965 词的首次导入消耗，配额耗尽后的注册/登录等写操作会失败（HTTP 500），需等待 UTC 次日 00:00 重置（生产写入冒烟已在耗尽前通过）。建议升级 Workers Paid：既解除 D1 写入限额，也允许设置 `"limits": { "cpu_ms": 120000 }` 以稳定后续大词库更新。

## 1. 资源清单与绑定

配置文件：[apps/worker/wrangler.jsonc](../apps/worker/wrangler.jsonc)。顶层是**生产**，`env.staging` 是**预发**；两套资源完全隔离。绑定名与 `apps/worker/src/env.ts` 的 `Env` 一致。

| 绑定 / 配置 | 生产（顶层） | 预发（`env.staging`） | 说明 |
|---|---|---|---|
| Worker | `easy-english` | `easy-english-staging` | 生产绑定 `study.sumuxi.cfd`，并保留 workers.dev；预发仅 workers.dev（`routes: []`） |
| 静态资源 `ASSETS` | `../web/dist` | `../web/dist` | `not_found_handling: single-page-application`；`run_worker_first: ["/api", "/api/*"]` |
| D1 `DB` | `easy-english` | `easy-english-staging` | `database_id` 已填入；`migrations_dir: migrations`；read replication 已设为 `auto` |
| R2 `STORAGE` | `easy-english-storage` | `easy-english-staging-storage` | 私有 bucket，不开启公共访问 |
| Queue `ENRICHMENT_QUEUE` | `easy-english-enrichment` | `easy-english-staging-enrichment` | producer + consumer；DLQ 同名加 `-dlq` |
| Workflow `WORDBOOK_IMPORT` | `wordbook-import` | `wordbook-import-staging` | 类名 `WordbookImportWorkflow` |
| Browser `BROWSER` | Browser Run | Browser Run | 当前 Free 账户实测 PDF 渲染可用；更高配额需 Paid |
| Rate limit `AUTH_RATE_LIMIT` | `namespace_id: 1001`，30 次/60s | `namespace_id: 1002`，300 次/60s | 账户内唯一的自选整数；仅作用于注册/登录/管理员登录 |
| Cron | `0 19 * * *`（UTC，= Asia/Shanghai 次日 03:00） | 同左 | 每日一次：清理过期会话/缓存、重置 stale downloading、校准目录、认领待导入词库 |
| 变量 | `COOKIE_SECURE=true`、`ENVIRONMENT=production`、`LOGIN_*=5/900/900` 等 | `ENVIRONMENT=staging`、`COOKIE_SECURE=true` 等 | 非敏感变量见配置；`INVITE_CODE` 用 secret；`PDF_FONT_BASE_URL` 可选，缺省取请求同源 `/pdf-fonts` |
| 可观测性 | Workers Logs 开启，采样率 1 | 同左 | 日志不得包含口令、token、邀请码、请求体或二进制 |

`compatibility_date: 2026-12-19`，`compatibility_flags: ["nodejs_compat"]`（`node:crypto` 的 scrypt/timingSafeEqual/randomBytes 已在 workerd 实测可用）。

## 2. 首次配置（只需一次）

### 2.1 账户前置

1. **Workers Paid**：计划口径假定 Paid（登录 scrypt、词库导入、Browser Run 与可配置 CPU 限制）。本次生产实测：当前 Free 账户的 scrypt、Browser Run、Queues/Workflows 与 D1 read replication 基本可用，但 `limits.cpu_ms` 不可配置，个别大词库的 Workflow 准备步骤会触发 CPU 限制（见上方部署记录）。若需长期稳定更新大词库，建议升级并在 `wrangler.jsonc` 设置 `limits.cpu_ms`。
2. 在 Cloudflare 控制台为 D1 数据库开启 **read replication**（Read Replicas）；Worker 通过 `withSession()` 使用 D1 Sessions API。
3. 确认账户的 `workers.dev` 子域可用（默认域名 `https://easy-english.<account-subdomain>.workers.dev`）。

### 2.2 创建资源（当前账户已完成；迁移账户时重建）

当前账户已经按以下名称创建资源，并把两个 D1 ID 写入 `wrangler.jsonc`；生产路由为 `study.sumuxi.cfd`，预发 `routes: []`。只有迁移到新账户或重建资源时才需执行本节。

```bash
cd apps/worker
# 生产
wrangler d1 create easy-english
wrangler r2 bucket create easy-english-storage
wrangler queues create easy-english-enrichment
wrangler queues create easy-english-enrichment-dlq
# 预发
wrangler d1 create easy-english-staging
wrangler r2 bucket create easy-english-staging-storage
wrangler queues create easy-english-staging-enrichment
wrangler queues create easy-english-staging-enrichment-dlq
```

- 重建账户时，把 `wrangler d1 create` 返回的两个 UUID 填入 `wrangler.jsonc` 对应 `database_id`。
- 如果改了 D1 / R2 / Queue / Workflow 名称，请同步修改 `wrangler.jsonc`；运维脚本会从该配置自动解析数据库名、bucket 名与 workflow 名，无需改脚本。
- Workflows 由 `wrangler deploy` 按 `workflows` 配置自动注册；Rate Limiting 绑定由 deploy 按 `ratelimits` 配置生效。
- `namespace_id` 是账户内唯一的自选整数（不是资源 ID）；若与账户内其他限流器冲突，换成未占用的数字。

### 2.3 运行时 Secrets

非敏感变量写在 `wrangler.jsonc` 的 `vars`。敏感值只用 `wrangler secret put`：

```bash
cd apps/worker
# 仅当站点启用邀请码时（为空则不需要）：
wrangler secret put INVITE_CODE                    # 生产（顶层环境）
wrangler secret put INVITE_CODE --env staging      # 预发
```

`INVITE_CODE` 也保存在 `site_settings.invite_code`（随数据迁移写入，管理后台可改）；环境 secret 只作为引导值。**不要把 secret 写进 `vars`、Git、日志或命令清单。**

### 2.4 本地校验（不触碰远程）

```bash
pnpm install
pnpm --filter @easily/worker typecheck
pnpm --filter @easily/worker test
pnpm check:migrations                      # 用 node:sqlite 离线应用 migrations 并检查表/索引/种子行
pnpm --filter @easily/web build
pnpm build:worker:dry-run                  # 构建 web + wrangler deploy --dry-run（生产顶层配置）
cd apps/worker && npx wrangler deploy --dry-run --env staging   # 预发配置 dry-run
```

`wrangler deploy --dry-run` 不需要登录，也不会上传 Worker 或读写生产资源；它只校验配置、绑定、assets 目录与打包。

## 3. 构建与部署（GitHub Actions）

| Workflow | 触发 | 做什么 | 是否触碰远程 |
|---|---|---|---|
| [.github/workflows/ci.yml](../.github/workflows/ci.yml) | `pull_request`、手动 | typecheck（全部包）、shared 领域测试、Worker 测试（workerd + 本地 D1/R2）、Web 单测 + 构建、`_headers` 检查、D1 migration 离线检查、生产与预发的 `wrangler deploy --dry-run` | **否**（不引用任何 Cloudflare/E2E secret） |
| [.github/workflows/deploy.yml](../.github/workflows/deploy.yml) | push 到 `staging` 或 `main`、手动 dispatch | 校验凭据 -> Worker typecheck -> Worker 测试 -> 构建 web -> `wrangler d1 migrations apply ... --remote` -> `wrangler deploy` -> 可选 `/api/health` 冒烟 | 是（仅受保护分支/环境） |
| [.github/workflows/e2e-staging.yml](../.github/workflows/e2e-staging.yml) | 仅手动 dispatch | 对已部署的 staging 运行 5 条 Playwright E2E | 是（仅 staging） |

部署目标映射：

- `main` 分支 / 手动选 `production` -> GitHub Environment `production` -> `wrangler ... --env=`（顶层生产配置）。
- `staging` 分支 / 手动选 `staging` -> GitHub Environment `staging` -> `wrangler ... --env staging`。
- **PR 永远只做检查**：`deploy.yml` 不监听 `pull_request`，fork PR 拿不到任何环境 secret。
- D1 migrations 先于 `wrangler deploy` 执行，迁移需保持向后兼容（先扩展后收缩）。

### 3.1 GitHub Secrets / Variables / Environments

在仓库 Settings -> Environments 创建 `staging` 与 `production`：

| 名称 | 类型 | 环境 | 说明 |
|---|---|---|---|
| `CLOUDFLARE_API_TOKEN` | Secret | staging、production | 建议最小权限：Workers Scripts Edit、D1 Edit、R2 Edit、Queues Edit、Workflows Edit；账户资源读取 |
| `CLOUDFLARE_ACCOUNT_ID` | Secret | staging、production | Cloudflare Account ID |
| `E2E_ADMIN_USERNAME` / `E2E_ADMIN_PASSWORD` | Secret | staging | 仅 E2E 管理员账号凭据；绝不进仓库/PR |
| `WORKER_URL` | Variable | staging、production | 可选；配置后 deploy 结束时 `curl /api/health` |
| `STAGING_URL` | Variable | staging | E2E workflow 的默认 `E2E_BASE_URL` |

建议在 `production` 环境启用 **Required reviewers**（人工审批），并为 `main` / `staging` 开启分支保护，要求 PR 通过 CI。

### 3.2 手动部署（应急/首次）

```bash
# 先登录 wrangler（或设置 CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID）
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...
pnpm --filter @easily/web build
cd apps/worker
# 预发：先迁移、再部署
wrangler d1 migrations apply DB --remote --env staging
wrangler deploy --env staging
# 生产：先迁移、再部署
wrangler d1 migrations apply DB --remote --env=
wrangler deploy --env=
```

`wrangler.jsonc` 同时定义了顶层与 `env.staging`，生产命令请显式带 `--env=`（空字符串）以选中顶层配置并消除 Wrangler 的多环境提示。

## 4. 静态资源与缓存

[apps/web/public/_headers](../apps/web/public/_headers) 在 `pnpm --filter @easily/web build` 时被 Vite 复制为 `apps/web/dist/_headers`（CI 会检查）。规则：

- `/*`：`Cache-Control: public, max-age=0, must-revalidate` —— HTML、favicon、`site.webmanifest` 与 SPA fallback 每次重新验证，发布后立刻拿到新的 chunk 引用；同时设置 `X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin-when-cross-origin` 与 `X-Frame-Options: DENY`。
- `/assets/*`：先 `! Cache-Control` 解除宽规则，再设置 `Cache-Control: public, max-age=31536000, immutable` —— Vite 带内容哈希的 JS/CSS/字体可长期缓存。
- `/pdf-fonts/*`：版本化文件名的 Noto Sans SC（400/700）与 DejaVu Sans；设置一年 immutable、`Access-Control-Allow-Origin: *` 与 `Cross-Origin-Resource-Policy: cross-origin`，供 Browser Run 从公共 URL 拉取 PDF 字体（R2 保持私有）。字体与许可证位于 [apps/web/public/pdf-fonts](../apps/web/public/pdf-fonts)。
- Workers Static Assets 的 `_headers` 规则**不会**作用于 Worker 代码生成的响应（`/api/*` 自己设置响应头）；同一响应里重复的 `Cache-Control` 会冲突，所以必须先 detach。

上线验收（必须实际请求）：

```bash
BASE=https://easy-english.<account-subdomain>.workers.dev
curl -sI "$BASE/assets/$(ls apps/web/dist/assets | grep -m1 '\.js$')" | grep -i cache-control   # public, max-age=31536000, immutable
curl -sI "$BASE/learn" | grep -i cache-control    # public, max-age=0, must-revalidate（SPA fallback 为 200 HTML）
curl -sI "$BASE/" | grep -i cache-control         # public, max-age=0, must-revalidate
curl -s  "$BASE/api/not-exist"                      # JSON 404 {"error":{"code":"NOT_FOUND",...}}，不能是 HTML
```

`_headers` 只在边缘生效；`wrangler dev` 或本地静态服务器可能不体现，最终以 staging/生产响应头为准（见第 12 节未验证项）。

## 5. 数据迁移（SQLite -> D1）

脚本：

- [scripts/export-sqlite-for-d1.mjs](../scripts/export-sqlite-for-d1.mjs)：`data/easily-english.db` -> `data/migration/`（SQL + JSON）。
- [scripts/import-sqlite-export-to-d1.mjs](../scripts/import-sqlite-export-to-d1.mjs)：生成 D1 导入命令清单，`--execute` 时逐文件导入并预检。
- [scripts/check-d1-migrations.mjs](../scripts/check-d1-migrations.mjs)：离线校验 migrations 的表、索引与 `site_settings` 种子行。

脚本需要 Node.js 内置 `node:sqlite`（推荐 Node 24；Node 22.5+ 可加 `--experimental-sqlite`）。CI 使用 Node 24。

### 5.1 冻结与导出

1. **停止本机 API 写入**（`apps/api` 进程），确认没有其他进程在写 `data/easily-english.db`。
2. 执行导出：

```bash
pnpm migrate:export
# 等价于 node scripts/export-sqlite-for-d1.mjs [--source data/easily-english.db] [--out data/migration]
# 可选：--skip-cache（不导出 dictionary_cache）、--exclude t1,t2、--plain-insert
```

脚本行为：

- 对源库执行 `PRAGMA wal_checkpoint(TRUNCATE)`（`-wal` 合并进 `.db`；若返回 busy 会告警）；
- 用 `VACUUM INTO data/migration/source-snapshot.db` 生成一致快照；导出只读快照；
- 校验 `integrity_check` 与 `foreign_key_check`；
- 按外键安全顺序导出全部 **16 张表**，保留主键、ID、时间戳、口令哈希、`KingDove`、`site_settings`、3 本词库与学习/抗遗忘记录、81 行 `wordbook_catalog`；
- 生成 `010_users_001.sql` ... `160_app_meta_*.sql`（每个 INSERT 语句 < 50KB、每个文件约 1MB，单文件由 D1 事务性导入）、`900_sqlite_sequence.sql`、`verify.sql`、`export.json`、`import-manifest.json`。
- 默认使用 `INSERT ... ON CONFLICT(<主键>) DO UPDATE`（幂等 upsert，不使用 `REPLACE`，因此重跑不会触发级联删除）；`site_settings` 始终 upsert（因为迁移 0002 预置了单行）。

**产物安全**：`data/migration/` 含口令哈希与全部用户数据，目录内的 `.gitignore` 让整个目录被 git 忽略；**不要提交、不要上传到公开位置**。切换完成后按保留策略离线保存或删除。

本次实测导出（2026-12-19，源库 `data/easily-english.db`）：

| 表 | 行数 | 表 | 行数 |
|---|---:|---|---:|
| `users` | 1（`KingDove`，admin） | `session_words` | 15 |
| `site_settings` | 1 | `anti_cycles` | 5 |
| `banks` | 3（gaokao-image / highschool-ordered / xdf-highschool） | `anti_occurrences` | 30 |
| `words` | 9,670 | `anti_day_answers` | 0 |
| `user_settings` | 1 | `auth_sessions` | 2 |
| `user_words` | 5 | `dictionary_cache` | 23 |
| `study_sessions` | 4 | `wordbook_catalog` | 81（3 ready + 78 idle） |
| `session_filter_steps` | 5 | `app_meta` | 2 |

合计 9,848 行，31 个 SQL 文件（约 15.8MB），快照 19,845,120 字节。`sqlite_sequence` 高水位：`users=54, banks=18, words=9705, study_sessions=48, session_filter_steps=188, anti_cycles=179, anti_occurrences=1074`（高于现存最大 ID，`900_sqlite_sequence.sql` 用于恢复，避免新 ID 与历史 ID 冲突）。

### 5.2 导入 D1

先应用迁移，再导入（导入脚本不会自动跑 migrations）：

```bash
# 1) 预发
cd apps/worker && wrangler d1 migrations apply DB --remote --env staging && cd ../..
# 2) 先生成命令清单核对（不连接 D1）
node scripts/import-sqlite-export-to-d1.mjs --env staging
# 3) 执行（自动预检目标表是否已有数据）
node scripts/import-sqlite-export-to-d1.mjs --env staging --execute
# 4) 验证（可选：--execute --verify 会自动跑 verify.sql；也可单独执行）
cd apps/worker && wrangler d1 execute easy-english-staging --remote --env staging --file ../../data/migration/verify.sql
```

生产把 `--env staging` 换成 `--env production`，迁移命令去掉 `--env`（或写 `--env=`）。命令清单位于 `data/migration/d1-import-commands-<env>.txt`。

安全机制：

- 导入前校验每个 SQL 文件的 sha256 与 `import-manifest.json` 一致；
- `--execute` 会逐表 `COUNT(*)` 预检：除 `site_settings` 外，目标表只要已有数据就拒绝导入（`--force` 可跳过，SQL 为按主键 upsert，不会删除行）；
- 表不存在/连不上会直接失败并提示先执行 migrations；
- 支持 `--only t1,t2` / `--skip t1,t2` / `--skip-sequences` / `--local --persist-to <dir>`（本地演练）。

本地演练（不连接远程）：

```bash
cd apps/worker && wrangler d1 migrations apply DB --local --env staging --persist-to /tmp/ee-d1-local && cd ../..
node scripts/import-sqlite-export-to-d1.mjs --env staging --local --persist-to /tmp/ee-d1-local --execute --verify
```

导入后核对 `verify.sql` 输出：`users`（KingDove 为 admin）、`site_settings`（含邀请码只输出布尔值）、`banks`（3 本）、`words`（9,670）、`wordbook_catalog`（3 ready + 78 idle）、`sqlite_sequence` 高水位。随后抽查页面学习进度、抗遗忘日历、词库选择与 PDF。

> **重要**：`banks` 与 `words` 的主键是后续用户进度（`user_words.word_id` 等）的引用。最终 D1 若要先重建再预导入 81 本，必须保证这 3 本已就绪词库的 `banks.id` / `words.id` 与本机导出一致（本仓库推荐顺序：先完整导入本机数据，再在同一 D1 上用 Workflow 导入剩余 78 本）。若 D1 已经由 Workflow 从零导入 81 本，再单独导入用户数据可能因 ID 不一致而错挂进度：只有在确认 ID 对齐后才可用 `--only users,site_settings,user_settings,user_words,study_sessions,session_filter_steps,session_words,anti_cycles,anti_occurrences,anti_day_answers,auth_sessions` 只导入业务数据，且不要导入 `banks`/`words`/`wordbook_catalog`。

### 5.3 正式切换时的数据

- 切换前再次冻结本机写入并重新导出/导入，不要使用过期的导出产物。
- `auth_sessions` 2 行哈希会随导出迁移，但旧浏览器 Cookie 绑定旧域名（`APP_ORIGIN`），在 `workers.dev` 新域名不会自动生效，用户需重新登录；若决定清空会话，在最终导入时用 `--skip auth_sessions` 或在导入后删除行。
- 81 本中已有 3 本 ready（9,670 词）；剩余 78 本必须在切换前完成导入（见第 7 节），不能把 `wordbook_catalog` 的 81 行误当成 81 本已入库。

## 6. R2 词库上传（81 zip + manifest）

Worker 使用的 key 约定（见 `apps/worker/src/services/wordbookImport.ts`）：

- `wordbooks/manifest.json`：`data/source-books/manifest.json` 原样上传（schemaVersion 2，81 本，manifest 声明 153,003 词、73,983,183 字节）。
- `wordbooks/<slug>/<version>.zip`：由 manifest 的 `slug` + `version` 推导，不依赖 `zipUrl`。
- `tmp/wordbook-import/` 前缀是 Workflow 的临时分块对象，会自动清理，不属于运维发布内容。

脚本：[scripts/upload-wordbooks-to-r2.mjs](../scripts/upload-wordbooks-to-r2.mjs)。上传前会全量校验：slug/version 安全（不含 `/`、`..`）、zip 存在、大小与 sha256 与 manifest 一致、数量为 81（不同则需 `--allow-count-mismatch`）、key 不重复。

```bash
# 只校验并生成命令清单（不连接 R2）
node scripts/upload-wordbooks-to-r2.mjs --env staging
# 上传（zip 全部成功后最后才上传 manifest，避免 manifest 指向尚未上传的对象）
node scripts/upload-wordbooks-to-r2.mjs --env staging --execute
# 可选：重新下载每个对象并比对 sha256
node scripts/upload-wordbooks-to-r2.mjs --env staging --execute --verify
```

命令清单写入 `data/migration/r2-upload-commands-<env>.txt`，每条命令等价于：

```bash
cd apps/worker
wrangler r2 object put <bucket>/wordbooks/<slug>/<version>.zip --file ../../data/source-books/<zip> --remote --content-type application/zip -y --env staging
wrangler r2 object put <bucket>/wordbooks/manifest.json --file ../../data/source-books/manifest.json --remote --content-type application/json -y --env staging
```

生产环境把 `--env staging` 去掉并把 bucket 换为 `easy-english-storage`（脚本会从 `wrangler.jsonc` 自动解析）。`--only slug` 只上传指定词库且不上传 manifest（用于单本修正）。

R2 bucket 必须保持**私有**（不配置公共访问/自定义域名）；Worker 经鉴权后从绑定 `STORAGE` 读取。

## 7. 81 本预导入（Workflows）

前提：

1. D1 已应用 migrations 并导入本机数据（`wordbook_catalog` 81 行：3 ready + 78 idle；本机导出的 catalog 版本/sha256/大小与当前 manifest 完全一致，已核对 0 处差异）；
2. 81 个 zip 与 `wordbooks/manifest.json` 已上传到对应环境的 R2；
3. 已部署带 `WORDBOOK_IMPORT` 绑定与 `scheduled` 处理器的 Worker。

两种运行方式：

**方式 A（推荐，受控且快速）：直接触发 Workflow**

```bash
# 先 dry-run 生成命令清单：默认触发 78 本非 preload 词库
node scripts/trigger-wordbook-import.mjs --env staging
node scripts/trigger-wordbook-import.mjs --env staging --execute
# 只触发部分：--only slug1,slug2；限制数量：--limit 10；控制速度：--delay-ms 3000；跳过失败继续：--continue-on-error
# 生产：node scripts/trigger-wordbook-import.mjs --env production --execute
```

每条命令是 `wrangler workflows trigger <workflow> '{"slug":"...","reason":"preimport"}' [--env staging]`。Workflow 内部按 `load-manifest -> prepare-import -> import-chunk-N -> finalize` 分步执行，逐批幂等 upsert，失败时目录置 `failed` 且不推进 `banks.version`；重试/重跑安全。脚本默认间隔 2 秒，可加 `--limit` 分批观察。

**方式 B：交给 Cron 认领**

Cron 每天 `0 19 * * *`（Asia/Shanghai 03:00）执行：清理过期 `auth_sessions` / `dictionary_cache`、重置 stale `downloading`、从 R2 manifest 校准目录，然后每次最多认领 `MAX_IMPORT_CLAIMS_PER_RUN = 10` 本（按 `sort_order`）并启动 Workflow。78 本约需 8 轮。每日一次 Cron 意味着初始预导入需要 8 天；如需用 Cron 加速，可临时把 `triggers.crons` 改为较密（如每 10–15 分钟）部署到预发，导入完成后恢复为每日并重新部署。生产初始导入建议用方式 A，避免修改生产 Cron。

**监控与验收**：

```bash
cd apps/worker
wrangler workflows instances list wordbook-import --env staging
wrangler d1 execute easy-english-staging --remote --env staging --command "SELECT status, COUNT(*) AS n FROM wordbook_catalog GROUP BY status"
wrangler d1 execute easy-english-staging --remote --env staging --command "SELECT COUNT(*) AS words, COUNT(DISTINCT bank_id) AS banks FROM words"
wrangler d1 execute easy-english-staging --remote --env staging --command "SELECT id, slug, version FROM banks ORDER BY id LIMIT 5"
```

验收口径：`wordbook_catalog` 81 行全部 `ready`；`banks` 81 个官方词库（id 1–3 仍对应 gaokao-image / highschool-ordered / xdf-highschool）；`words` 约 152,965 行（按 `normalized` 去重后的实际入库数；manifest 声明 153,003，14 本书存在重复 normalized 词条，如 pepchuzhong8-2 466→463、waiyanshizhong-1 629→619，因此单本实际词数可能小于 manifest `wordCount`）；用户进度（`user_words` 等）未被删除。

失败处理：查看 `wordbook_catalog.last_error` 与 workflow 实例；修复（例如 R2 对象缺失/校验失败）后重新触发该 slug 或等待 Cron 重试。

## 8. 切换与回滚

切换清单：

1. staging 全功能验收（第 9 节）+ 5 条 E2E 通过；81 本全部 ready。
2. 冻结本机写入 -> 重新导出 -> 对最终 D1 导入/校验（第 5 节）；确认最终 D1 的 81 本已预导入或按第 7 节补齐。
3. 切换访问入口到 Worker 域名；验证登录、学习、词库中心、抗遗忘、PDF、管理后台、静态缓存头与 `/api` JSON 404。
4. 观察窗口内保留：本机数据库冷备、`apps/api`、Cloudflare 旧版本部署（`wrangler deployments list` / `wrangler rollback`）、D1 Time Travel/导出备份。
5. 验收后再停本机 API/Chromium；本机数据库只作为冷备，不回写 D1。

回滚注意：

- `workers.dev` 默认域名不能做 DNS 级回切；紧急回退用 Workers 版本回滚（`wrangler rollback [deployment-id]`）或把入口切回旧服务。
- D1 迁移保持向后兼容；若新迁移破坏旧代码，先回滚 Worker 再评估是否前滚修复。
- D1 误操作可用 Time Travel / 备份恢复（导入前先 `wrangler d1 export` 备份）。

## 9. 上线验收清单

- [ ] `GET /api/health` 实际查询 D1 返回 200。
- [ ] 静态资源：`/assets/*` 为 `public, max-age=31536000, immutable`；`/`、`/learn` 为 `public, max-age=0, must-revalidate`；SPA 深链返回 HTML 200。
- [ ] `/api/not-exist` 返回 JSON 404（不是 SPA HTML）。
- [ ] 登录/注册/管理员登录：Cookie 带 `Secure`、`HttpOnly`、`SameSite=Lax`；失败 5 次锁定 15 分钟；CSRF 头缺失 403。
- [ ] 学习全流程、筛词 45、识词 5 词分组、测试、复习 120、抗遗忘 D+1/2/4/7/15/21、跨日边界与报告冻结。
- [ ] 词库中心显示 81 本；选择已 ready 词库不触发下载；刷新只校准不触发 Workflow。
- [ ] 自建词库 CRUD/导入导出/补全队列（`wrangler queues` 指标正常，失败进 DLQ）。
- [ ] 词典回退、音频 R2 + Range（206 / `Content-Range`）且未登录不可访问。
- [ ] 当天 PDF 不缓存、历史 PDF 命中缓存；Browser Run 失败返回 `503 PDF_UNAVAILABLE` 且前端回退 `window.print()`。
- [ ] 历史 PDF 缓存键含 user + date + bank + IPA + PDF_CACHE_VERSION + 当日内容哈希；自建词库改词或官方词库更新后不会命中旧 PDF。
- [ ] Browser Run PDF 能加载 `/pdf-fonts/noto-sans-sc-sc-400-v1.woff2`、700 与 DejaVuSans-v1.ttf；含中文、IPA、长释义的多页样例不漏字、不出现方块。
- [ ] 管理员操作写入 `admin_audit_log`，不记录口令/token/邀请码/请求体。
- [ ] Cron 日志与 Workflow 实例正常；Workers Logs 中无敏感信息。
- [ ] 旧浏览器 Cookie 在新域名失效属预期；确认用户重新登录流程。

## 10. 可观测性

- `wrangler.jsonc` 已开启 Workers Logs（`observability.logs.enabled`，采样率 1）；可在 Cloudflare 控制台 Workers Logs 查看。Worker 对非 test 环境输出结构化 `http_request` 日志（requestId、method、path、status、durationMs），响应带 `X-Request-Id`；不记录请求体、Cookie 或用户口令。
- 关注：请求错误率与 `INTERNAL_ERROR`、D1 慢查询/错误、登录失败率与 `RATE_LIMITED`、Queue backlog/DLQ、Workflow 失败实例、Browser Run 失败率与耗时、R2 读写错误。
- 日志规范：不得输出口令、密码哈希、会话 token、邀请码、AI Key、图片、完整请求体、PDF/音频字节。
- 告警阈值在 staging 基线测量后再定；不要凭空承诺固定错误率。

## 11. 本地开发（Worker）

```bash
pnpm --filter @easily/web build        # 先生成 apps/web/dist（assets 目录）
pnpm dev:worker                        # apps/worker: wrangler dev，本地 D1/R2/Queue 模拟
pnpm db:migrate:worker:local           # 本地 D1 应用 migrations（绑定 DB）
pnpm test:worker                       # vitest + @cloudflare/vitest-plugin（workerd + 本地 D1/R2）
```

- 本地 HTTP 开发可设置 `COOKIE_SECURE=false`（通过 `.dev.vars`，不要提交）；生产/预发必须为 `true`。
- `.dev.vars` 可放 `INVITE_CODE` 等本地 secret；`wrangler dev` 会自动加载。
- 本地 D1 数据位于 `.wrangler/state`；`wrangler.test.jsonc` / `vitest.config.ts` / `tests/helpers.ts` 是测试专用配置，不要用于生产部署。

## 12. 已验证项、未验证项与交付边界

### 12.1 2026-12-20 生产部署已验证

- production Worker `easy-english` 部署成功；自定义域名 `study.sumuxi.cfd` 已在 Workers Custom Domains 中启用且 TLS/`/api/health` 正常，`workers.dev` 备用入口正常。
- 生产 D1：远程 migrations 0001/0002 应用成功；本地 SQLite 导出的 31 个 SQL / 9,848 行导入完成；`users=1`（KingDove 为 admin）、`official_banks=81`、`official_words=152,965`、`wordbook_catalog ready=81`、`user_words=5`、`study_sessions=4`、`anti_occurrences=30`。
- D1 `read_replication.mode=auto` 已通过 API 启用；Worker 使用 Sessions API 与 `x-ee-d1-bookmark`。未做跨区延迟基准测试。
- 生产 R2 上传 81 个 zip 和 manifest；`wordbook_catalog` 81 本全部 ready。78 个预导入 Workflow 中 75 个由 Workflow 完成，3 个（bec-2、chuzhongluan-2、gre-3）在 Free 账户 CPU 限制下失败后通过离线解析/SQL 导入补齐。
- 生产静态资源：`/` 返回 HTML 200，`cache-control: public, max-age=0, must-revalidate`；`X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options` 生效；`/api/health` 为 `private, no-store`。
- 生产 Browser Run：PDF 接口返回 200、`application/pdf`、68,023 bytes；PDF 内嵌 Saira、Noto Sans SC（Regular/Bold）与 DejaVu Sans。临时测试用户及其学习记录已清理。
- GitHub：`main` 推送成功（commit `cc23efc`）；`production`/`staging` Environments、Cloudflare secrets、`WORKER_URL`/`STAGING_URL` 已配置；`Deploy Worker` 在 main 上成功完成 migrations、tests、build、deploy 与健康检查。

### 12.2 仍未验证 / 后续事项

- 5 条 Playwright E2E 未在实际 staging Worker 运行；E2E workflow 仍需 staging URL 与 `E2E_ADMIN_USERNAME` / `E2E_ADMIN_PASSWORD`，staging D1 尚未导入种子数据。
- staging Worker 已部署但尚未做完整冒烟与数据验收；`staging` Git 分支尚未创建（配置、资源与 secrets 已就绪，可在需要时创建并推送触发 staging 部署）。
- Queue consumer/DLQ、Rate Limiting 命名空间在真实负载下的行为、Cron 实际触发未做端到端验证；`notify`/`enrichment` 队列只在实现和本地测试中覆盖。
- Browser Run 中文/IPA 的字形外观仍需人工查看样例；目前只验证 PDF 内含目标字体与文件有效性。
- R2 历史 PDF/音频/失败导入临时对象的自动清理、`r2 object` 逐对象 `--verify` 回读、UI 字体子集化/预加载与低风险审计项仍未完成。
- 当前账户为 Workers Free，不能设置 `limits.cpu_ms`（部署报错 100328）；不适合依赖大词库 Workflow CPU 步骤长期稳定运行，建议按第 2.1 节升级 Workers Paid。
- 旧 API 的 5 条 E2E、`.github/workflows/ci.yml` 的远程执行、Playwright Chromium 在 Actions 上的路径处理仍需在真实 CI 中确认。
