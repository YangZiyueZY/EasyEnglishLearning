# 易学英语 · Easily English Learning

一个前后端分离的英语单词背诵网站：**学习**、**抗遗忘**、**词库**、**AI 助学**、**个人主页**五部分。界面采用终末地工业编辑风：纸墨为主、五套强调色（谷地黄 / 武陵青 / 重燃赤 / 浸蓝 / 基石蓝）、切角可点击、细线分区、宽体英文 + 粗体中文、真实数字装饰；配色、动效强度和等高线背景可在设置中切换。

项目采用服务器部署：可以直接从源码运行，或使用 Docker 镜像运行。

- 前端：React 19 + TypeScript + Vite，生产构建由后端同源托管
- 后端：Node.js + Fastify + SQLite（better-sqlite3），服务端 PDF 直出使用 Chromium
- 词库：官方目录共 85 本词书，随仓库分发（81 本来自 kajweb/dict，4 本来自 lxznjy 词表）；支持自建词库（文本 / 图片识词 / 导入导出 / 释义补全）
- AI：支持 OpenAI、Anthropic Claude、Google Gemini、DeepSeek、通义千问 / DashScope、智谱 GLM 及自定义 OpenAI 兼容接口；同一份配置用于 AI 识图与 AI 助学，本地配置优先，管理员可配置站点默认 AI 由服务端代理
- 发音 / 释义：发音支持词书朗读（lxznjy 词表配套 OSS 英文音频，美音）、有道、百度、爱词霸，释义支持爱词霸、百度、有道；设置中可选，自动回退本地词库 / 浏览器 TTS
- PDF：A4，每行 2 组 × 每组 5 词（左英右中，音标可选且只显示所选口音，默认英音），每页最多 16 组 / 80 词；优先在用户浏览器本地生成并直接下载 PDF（不占服务端资源），本地生成失败时回退服务端导出或浏览器打印

## 源码运行

环境要求：**Node.js ≥ 22.18（推荐 Node 24）**、pnpm 12、Linux / macOS。Node ≥ 22.18 原生支持 TypeScript 类型擦除（推荐 Node 24 以获得稳定默认开启的类型擦除），生产启动、建库、导入词库与管理员提升均直接用 `node src/*.ts` 运行，不依赖 tsx。PDF 默认在浏览器本地生成；仅当浏览器本地生成失败回退服务端 PDF 接口时才需要服务端 Chromium，建议安装 `chromium` 与 Noto CJK 字体；也可通过 `CHROMIUM_PATH` 指定浏览器路径。

```bash
pnpm install
pnpm db:seed       # 建表并导入 3 本预置词库（幂等）
pnpm dev           # API: 3101 + Web: 5173（Vite 代理 /api）
```

打开 <http://localhost:5173> 注册账号即可使用。系统不会自动创建管理员：先注册一个普通账号，再执行下面的命令将其提升为管理员，然后从 `/admin/login` 登录：

```bash
pnpm admin:promote <用户名>
```

### 生产构建

```bash
pnpm build         # 前端 tsc + vite build
pnpm start:lan     # 监听 0.0.0.0:3101，托管前端与 API
# 等价于：HOST=0.0.0.0 node apps/api/src/index.ts（生产运行时不需要 tsx / typescript / vite）
```

其他设备可通过 `http://<服务器 IP>:3101` 访问。`ALLOW_REGISTRATION` / `INVITE_CODE` / `DEFAULT_TIMEZONE` 只在首次初始化站点设置时作为默认值，之后由管理后台「网站设置」管理。

开发模式需要局域网访问时：

```bash
pnpm dev:lan       # API: 0.0.0.0:3101 + Web: 0.0.0.0:5173
```

### 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm dev` / `pnpm dev:lan` | 开发模式（Vite HMR）；`dev:lan` 监听局域网 |
| `pnpm build` / `pnpm start:lan` | 构建前端并以生产模式启动服务器 |
| `pnpm db:seed` / `pnpm db:reset` | 导入 3 本预置词库 / 清空数据库后重建 |
| `pnpm import:wordbooks` | 只导入词库（幂等） |
| `pnpm admin:promote <用户名>` | 将已有账号提升为管理员 |
| `pnpm test` | 运行领域、API、前端全部单元测试 |
| `pnpm test:domain` / `pnpm test:api` | 分开运行领域 / API 测试 |
| `pnpm typecheck` | 全部 workspace 类型检查 |
| `pnpm e2e` | Playwright 端到端（需已启动服务器并构建前端，见 [e2e/README.md](e2e/README.md)） |

## Docker 部署

镜像发布在 GitHub Container Registry，支持 `linux/amd64` 与 `linux/arm64`：

```bash
docker run -d --name easily-english \
  -p 3101:3101 \
  -v easily-english-data:/app/data \
  ghcr.io/yangziyuezy/easyenglishlearning:latest
```

 - 首次启动时，如果数据目录下没有数据库，容器入口脚本会直接执行 `node /app/apps/api/src/db/seed.ts` 建表并导入 3 本预置词库；设置 `AUTO_SEED=false` 可关闭自动初始化。挂载了空的命名卷或宿主机目录时，入口会自动把镜像内置的 `manifest.json` 与 3 个预置词包补齐到 `/app/data/source-books`。
 - 数据（SQLite 数据库、词库缓存、账号自定义字体）保存在 `/app/data`，建议挂载命名卷或持久化目录；使用宿主机目录时请确保容器内 UID 1000 可写。
 - 镜像采用多阶段构建 + `pnpm deploy --prod` 裁剪：只包含 Node 24 运行时、约 67 MiB 的生产 `node_modules`、API 源码、`packages/shared` 源码、前端 `dist`，以及 Chromium、Noto CJK 字体、`tini`、`ca-certificates` 和 `curl`。**镜像内不再安装 pnpm，也不含 tsx / vite / vitest / typescript**。
 - 进程模型：PID 1 为 `tini`，CMD 直接执行 `node apps/api/src/index.ts`（无 pnpm/sh/tsx 中转），SIGTERM 可秒级优雅退出。默认 `NODE_OPTIONS=--max-old-space-size=384`，默认 `PDF_WARMUP=false`（Chromium 按需启动、空闲 2 分钟回收，不常驻预热）。
 - 健康检查：容器内置 `HEALTHCHECK` 使用 `curl -fsS --max-time 3 "http://127.0.0.1:${PORT:-3101}/api/health"`（自动读取动态 `PORT`）。
 - 在宿主机检查服务：`curl -fsS http://127.0.0.1:3101/api/health`（返回 `{"ok":true}`）；也可在容器内执行 `docker exec easily-english curl -fsS "http://127.0.0.1:${PORT:-3101}/api/health"`（宿主机 shell 若已设置同名 PORT 变量注意会被提前展开，或直接写死容器端口 3101）。
 - 创建管理员（容器内直接运行原生脚本，无需 pnpm）：

```bash
docker exec -it easily-english node /app/apps/api/src/db/promote-admin.ts <用户名>
```

  然后访问 `/admin/login`。手动导入全部/指定词库同理：`docker exec -it easily-english node /app/apps/api/src/importer/cli.ts`。

### 资源受限部署（Docker Compose 示例）

下面示例将容器内存上限设为 768 MiB、进程数上限设为 512（Chromium 渲染时子进程较多，不建议把 `pids_limit` 调得过低）：

```yaml
services:
  easily-english:
    image: ghcr.io/yangziyuezy/easyenglishlearning:latest
    container_name: easily-english
    restart: unless-stopped
    ports:
      - "3101:3101"
    volumes:
      - easily-english-data:/app/data
    environment:
      APP_ORIGIN: "http://localhost:3101"
      PDF_WARMUP: "false"
      PDF_BROWSER_IDLE_MS: "300000"
      PDF_MAX_QUEUE: "8"
      # 注意：Dockerfile 默认 NODE_OPTIONS="--max-old-space-size=384"，这里会覆盖镜像默认值。
      # 若你的网络环境依赖 HTTP_PROXY/HTTPS_PROXY 代理出网，NODE_OPTIONS 必须合并保留 --use-env-proxy！
      NODE_OPTIONS: "--max-old-space-size=384 --use-env-proxy"
    mem_limit: 768m
    pids_limit: 512

volumes:
  easily-english-data:
```

> 提示：默认 ENTRYPOINT 已是 `tini -- /usr/local/bin/docker-entrypoint.sh`，CMD 为 `["node", "apps/api/src/index.ts"]`，一般无需在 compose 中覆盖 `command` 或额外设置 `init: true`。在 compose 下创建管理员可执行：
> `docker compose exec -it easily-english node /app/apps/api/src/db/promote-admin.ts <用户名>`。

### 自行构建与镜像冒烟测试

可在本仓库根目录执行 `docker build -t easily-english:local .` 自行构建镜像，并用仓库自带的冒烟脚本做部署验证：

```bash
scripts/docker-smoke.sh easily-english:local
# 可选：传入已存在的账号（或 cookie），额外验证 PDF 下载返回 200 且以 %PDF- 开头：
scripts/docker-smoke.sh --image easily-english:local --username <用户> --password <密码>
```

冒烟脚本只启动自己的临时容器（绑定 `127.0.0.1` 动态端口 + 独立临时命名卷，带 `trap` 自动清理，绝不触碰已有容器和卷），断言容器 healthy、首页与静态资源缓存头、进程无 tsx/vite/esbuild/pnpm watch、生产 `node_modules` ≤350 MiB、`PDF_WARMUP=false` 下无 Chromium 进程，以及 `docker stop` 在 10 秒内退出且无残留。

## 环境变量

配置示例见 [.env.example](.env.example)。常用变量：

| 变量 | 说明 |
|---|---|
| `HOST` / `PORT` | 监听地址与端口，默认 `127.0.0.1` / `3101`；`pnpm start:lan` 使用 `0.0.0.0` |
| `DATABASE_PATH` | SQLite 数据库路径，默认 `data/easily-english.db`；Docker 镜像内为 `/app/data/easily-english.db` |
| `FONTS_DIR` | 账号自定义字体文件目录，默认 `data/fonts`；Docker 内位于持久化 `/app/data/fonts` |
| `CHROMIUM_PATH` | Chromium 可执行文件路径；未设置时自动探测常见路径 |
| `ALLOW_REGISTRATION` / `INVITE_CODE` / `DEFAULT_TIMEZONE` | 首次初始化站点设置时的默认值 |
| `AUTO_SEED` | Docker 入口是否在数据库缺失时自动初始化，默认 `true` |
| `WORD_BOOK_MANIFEST_URL` / `WORD_BOOK_RAW_BASE` | 官方词库 manifest 与 zip 下载地址，可指向内网镜像 |
| `WORD_BOOK_MANIFEST_TTL_MS` / `WORD_BOOK_DOWNLOAD_TIMEOUT_MS` | manifest 缓存时间与下载超时 |
| `PDF_WORKER_ISOLATION` | PDF 是否在独立 worker 子进程中渲染，默认 `true`：空闲回收后整个 worker 连同 Chromium 退出，主服务进程无残留内存增长；设为 `false` 可切回单进程内复用浏览器 |
| `PDF_WARMUP` | 是否在服务启动时提前启动并预热 Chromium，默认 `false`（按需懒启动）。设为 `true` 且 `PDF_BROWSER_IDLE_MS=0` 可恢复旧的“常驻预热”行为（首份 PDF 更快，但 Chromium 常驻占用额外内存） |
| `PDF_BROWSER_IDLE_MS` | PDF 浏览器空闲自动关闭时间（毫秒），默认 `300000`（5 分钟）；设为 `0` 表示不自动关闭（常驻） |
| `PDF_MAX_QUEUE` | 同时排队等待渲染的 PDF 请求上限，默认 `8` |
| `WORDBOOK_MAX_ZIP_BYTES` / `WORDBOOK_MAX_UNCOMPRESSED_BYTES` | 词库 zip 最大字节数（默认 32 MiB = `33554432`）与解压后最大字节数（默认 96 MiB = `100663296`），防止超大压缩包拖垮内存 |
| `WORDBOOK_IMPORT_CONCURRENCY` | 词库并发导入上限，默认 `2` |
| `SQLITE_CACHE_KB` / `SQLITE_MMAP_BYTES` / `SQLITE_TEMP_STORE` | SQLite 缓存大小（默认 `16384` KiB = 16 MiB）、mmap 窗口字节数（默认 64 MiB = `67108864`）与临时表存储（默认 `MEMORY`） |
| `AUDIO_CACHE_DIR` / `WORDBOOK_CACHE_DIR` | 发音音频缓存与词库 zip 缓存目录，默认 `data/cache/audio`、`data/cache/wordbooks`（Docker 内位于持久化 `/app/data/cache/` 下） |
| `NODE_OPTIONS` | Docker 镜像默认 `--max-old-space-size=384`。若在 compose 中覆盖此变量且出网依赖 HTTP(S) 代理，请合并写成 `--max-old-space-size=384 --use-env-proxy`，避免丢失代理支持 |

普通用户的 AI 配置与 API Key 仅保存在浏览器本地；管理员可在 `/admin/ai` 配置站点默认 AI（保存在服务端 `ai_default_settings` 表，Key 只写不读）。所有服务端配置放在 `.env` 中，不要提交到 Git。

## 管理后台（仅 Admin 账号）

- 入口：**独立页面 `/admin/login`**，只接受 `role=admin` 且未被禁用的账号；普通账号在 `/login` 正常学习，访问 `/admin` 会看到无权访问页。
- 首次启用：注册普通账号后执行 `pnpm admin:promote <用户名>`（Docker 中使用 `docker exec`），再打开 `/admin/login`。
- 账号管理（`/admin/users`）：用户列表 / 搜索 / 分页 / 学习概览；创建账号、编辑用户名 / 时区 / 角色、重置密码、启用 / 禁用、强制下线、删除账号。保护：不能删除、禁用、降级或强制下线当前登录的自己；至少保留一个启用状态的管理员。
- 网站设置（`/admin/settings`）：站点名称 / 副标题、全站公告、开放注册、邀请码、维护模式、新用户默认主题、默认时区、自建词库功能开关、AI 识图功能开关。
  - 关闭自建词库后管理 API 返回 `403 FEATURE_DISABLED`；关闭 AI 识图后前端隐藏 / 禁用入口，服务端默认代理同步禁用。
  - 维护模式开启后：普通用户与未登录访客的 API 请求返回 `503 MAINTENANCE_MODE`，前端显示维护页；管理员仍可访问。
  - 关闭注册时已有账号仍可登录；邀请码非空时新注册必须填写。
- 默认 AI 配置（`/admin/ai`）：配置站点级默认 AI 提供商、Base URL、模型、API Key 与启用开关，用于固定用途的图片识词代理 `POST /api/ai/extract`，以及 AI 助学的服务端兜底生成。AI 助学兜底只受站点默认 AI 启用/配置影响。
- 学习进度管理（`/admin/users/:id/progress`）：查看某个用户的学习记录与统计；从可访问词库的未跟踪词中批量添加为“已认识”；将词移出用户进度并清除抗遗忘排期。目标用户在词库有进行中的学习会话时，相关写操作返回 `409 ACTIVE_SESSION_EXISTS`。
- 安全约定：Admin 登录与普通登录共用 HttpOnly session cookie，但独立登录接口只接受管理员；所有写操作带 CSRF 头；密码使用 scrypt 哈希；管理后台不提供查看密码。

## 功能

### 学习
1. **筛词**：拉取词库未学词；点卡片循环：播放读音 → 显示中文 → 隐藏中文 → 再播放；右侧「认识 / 不认识」。最多 45 个不认识；标「认识」的卡片保留在列表可改选，标「不认识」的词进入本轮待学。满 45 后仍可把「不认识」改回「认识」或撤销，未筛词的新选择和「认识→不认识」被锁定；撤销可恢复改选前状态。不足 45 也可开始。
2. **识词**：5 词一组（最多 9 组）；桌面 3 列、平板 2 列宽卡、手机 1 列，长单词按长度自适应字号并允许换行，不再挤在窄卡中。本组 5 个都听过才能下一组；每次进入一组重新随机组内顺序；上一组 / 随机顺序 / 下一组；右侧字典按钮看详细解释。同一时间只展开一张卡片的中文；听完读音后可点星标标记重点。
3. **学习测试**：本轮全部词，勾「会 / 忘了」；完成测试前可以随时改选。全部答完后若有错词，进入**最后复习**：只列首测错词并重新随机，逐轮重测仍忘记的词，直到全部答「会」；首测结果和抗遗忘排期不被改写。随后进入**学习测试报告**（保留首测统计与错词列表，附最后复习轮次）；确认后回到学习首页。所有词在首测提交时进入抗遗忘排期。
4. **最后复习**：首测全对时跳过；有错词时按服务端保存的随机顺序展示，当前轮完成后可续做；答对的词不再进入下一轮，未全对前不结束学习会话。
5. **重点单词**：识词页已听音、学习测试、复习、抗遗忘的卡片及已学词的词典/例句速查中可点星标；再点取消；按账号 + 单词持久化，不影响统计、掌握状态和排期。

### AI 助学
- 入口 `/ai-study`，导航位于「词库」与「个人主页」之间。
- 词单：当前词库中**今天筛词**标为「不认识」的词（`to_learn / learning / learned`，按筛词顺序去重）；今天没有筛词新词时提示先去学习，不调用 AI。
- 生成：一篇覆盖全部今日词的英文短文（目标词红色标注，保留原文标点与换行）+ 5 道 4 选 1 英文选择题（附中文解析）。先作答，全部作答后提交，显示得分、每题对错、正确答案和解析；可重新作答，不重新生成。
- AI 来源：优先使用浏览器本地 AI 配置（与 `/wordbooks/ai` 共用，Key 只存本地）；本地未配置或调用失败时，自动改用管理员站点默认 AI（服务端代理，Key 不下发）；两者都不可用时显示配置引导。
- 保存：按账号 + 词库 + 自然日保存在服务端，同日重新生成覆盖；跨设备可读。语音朗读本期暂未实现。

### 开始复习（学习首页按钮）
- 词单 = **今天首次听音且已完成首测的全部词**（必含）+ 更早的正在学习词按学习时间加权抽取；总数目标 **120**，可用词不足则全取。
- 作答在完成复习前可随时改选；完成后进入**复习报告**，不重学、不重测；完成后当天可再次开始；当天新学完的词会补入当天进行中的复习会话。
- 同词库有未完成学习流程时暂不可新建开始复习。

### 抗遗忘
- 每个词按首次听音日 D0 的第 **1 / 2 / 4 / 7 / 15 / 21** 天安排 6 次复习。
- 每天刷新到期队列；漏做累加到之后；同一词只出现一次；一次作答结清该词截至当天的所有到期任务。
- 作答在结束抗遗忘前可随时改选，并同步修正本场已结清的结果；全部答完后「结束抗遗忘」→ 报告；忘词只记录，不重置、不追加排期。
- 抗遗忘会话按自然日绑定；跨天未完成时已答生效、未答留到之后。

### 个人主页
- 当前词库统计：已背（已认识 + 正在学习）、已认识、正在学习、剩余未学、今日新学。
- 抗遗忘月历：计划 / 今日待复习 / 逾期 / 已完成 / 补做 / 无任务与真实数量。
- 打印设置 + A4 预览：按首次听音日取词，每 5 词一组、每行 2 组、每页 8 行（16 组 / 80 词）；本地直接生成下载 PDF（服务端回退兜底）或浏览器打印。
- 重点单词面板：查看当前词库全部重点词并直接「取消重点」；学习卡片/词典/例句速查也可切换星标并更新此列表。
- 打印可选题：音标口音（英音默认 / 美音）与是否显示音标；预览和导出的 PDF 只显示所选口音，不会同时输出英音与美音。
- 退出登录：个人主页账号卡、设置页及宽屏顶栏均可退出；退出后清除会话并回到登录页。
- 设置：发音源（自动 / 词书朗读 / 有道 / 百度 / 爱词霸）、释义源、口音（美 / 英）、主题（浅 / 深）、五套强调色（谷地黄 / 武陵青 / 重燃赤 / 浸蓝 / 基石蓝）、动效强度（关闭 / 柔和 / 标准 / 轻快）、等高线背景、单词字号（标准 / 大 / 特大 / 超大）、账号自定义字体。

### 界面与图标
- 站点图标：两张叠放的单词卡。源文件 [apps/web/public/icon.svg](apps/web/public/icon.svg)；已生成 favicon、PWA 图标与 site.webmanifest。
- 多端适配：360 / 390 / 430 / 768 / 1024 / 1440 宽度；重点优化 768 / 1024 平板布局；手机端底部导航栏、固定操作条、A4 预览自适应缩放。
- 词典释义弹窗：美国 / 英国音标旁各有播放按钮；英文例句拆为可点击单词，点击后显示主题化的速查浮层（音标、发音、简明释义、重点星标），可进入完整释义并返回原词。词典例句查询先精确匹配，无结果时保守回退常见词形。
- 字号与自定义字体：字号设置随账号同步；自定义字体上传到账号（`.ttf` / `.otf` / `.woff` / `.woff2`，≤10MB，每账号 1 个），跨设备加载，缺字回退系统字体；IPA 与中文保持原字体栈。
- 配色与动效：五套强调色、动效强度与等高线背景均保存在账号设置并在刷新/换设备后保持；动效关闭及系统「减少动态效果」时无位移动画。
- 表单控件自绘：下拉框、日期选择器、复选框、单选框均取消浏览器默认外观，支持键盘操作与浅 / 深主题。

## 词库中心、自建词库与 AI 识图

### 官方词库
- `main` 分支随附 85 本词书 zip 与 manifest v2（[data/source-books](data/source-books)）：81 本来自 kajweb/dict，4 本来自 lxznjy 词表（初中考纲 / 高中基础 / 高中考纲 / 高中超前，均 `preload: false`）。
- `pnpm db:seed` 只预置 `preload: true` 的 3 本；其余 82 本在「词库中心」选择时由服务端下载、校验、导入，并缓存到 `data/cache/wordbooks`。
- 服务端默认从 GitHub raw 读取 manifest，传输失败时回退系统 `curl` 或本地种子 zip；可用 `WORD_BOOK_MANIFEST_URL` / `WORD_BOOK_RAW_BASE` 覆盖。
- 词库接口：`GET /api/wordbooks`、`POST /api/wordbooks/refresh`、`POST /api/wordbooks/catalog/:slug/select`。

### 自建词库
- 独立页面 `/wordbooks` 与 `/wordbooks/:id`：新建、重命名 / 简介、删除、设为当前；文本加词、图片识词、导入 JSON / CSV / 文本、导出 JSON / CSV、编辑 / 删除 / 批量删除、释义补全状态与重试。
- 自建词库属于当前账号（`banks.kind='custom'` + `owner_user_id`），仅本人可见。
- 限制：每用户 50 个自建词库、单词库上限 20,000 词、单次添加 / 导入 2,000 词、导入内容 ≤2MB、原图 ≤25MB、单次识图最多提取 2,000 词。
- 释义：爱词霸 → 百度 → 有道 → 本地词库；用户提供的释义直接采用；补全失败可在管理页重试。
- 删除词条 / 词库会级联删除学习进度与历史；存在进行中的学习 / 复习 / 抗遗忘会话时拒绝删除。

### AI 识图（本地优先 / 站点默认代理）
- 独立页面 `/wordbooks/ai`：选择提供商、填写 API Key、可选 Base URL、自动 / 手动拉取模型列表、选择或手填模型、保存 / 清除。
- 用户自己的 AI 配置与 API Key 保存在浏览器 `localStorage`（key `ee.ai.config.v1`），不会上传到服务端；本地配置完整时，识图请求由浏览器直连提供商。
- 本地配置不完整时，若管理员在 `/admin/ai` 启用并配置站点默认 AI，前端只调用本站 `POST /api/ai/extract`，由服务端使用已保存 Key 调上游。普通用户只能读取 `{available, providerId, model}` 摘要。
- 服务端代理仅用于固定图片识词：不接受用户指定 URL / 模型 / prompt；鉴权、功能开关、MIME / 大小与超时由服务端校验，图片仅在单次请求内存中处理，不落盘。
- 图片在浏览器压缩为长边 ≤1600px 的 JPEG 后发送；识图结果展示勾选列表，确认后只把选中的单词文本提交到自建词库。
- 若提供商不允许浏览器跨域（CORS）：页面给出中文提示，可改用直连可用的提供商，或在自定义接口中填写本机代理 Base URL。

## 词库

| 应用词库 | 来源仓库 ID | 原始词数 | 实际入库 |
|---|---|---:|---:|
| 高考必备词汇（图片记忆） | GaoZhongluan_2 | 3,668 | 3,665 |
| 高中英语词汇（正序版） | GaoZhong_2 | 3,668 | 3,665 |
| 新东方高中词汇 | GaoZhong_3 | 2,340 | 2,340 |

来源：以上 3 本来自 <https://github.com/kajweb/dict>。两本 3,668 词的书各有 3 个重复词（may / march / miss 的大小写形式），按 normalized 去重后实际入库 3,665。以上 3 本为初始预置词库；完整目录包含 85 本词书（见 `data/source-books/manifest.json`），其中 81 本来自 kajweb/dict，另 4 本来自 lxznjy 提供的词表：初中考纲词库（lxznjy-13-chuzhong-kaogang，源 2,150 / 实际 2,149）、高中基础词库（lxznjy-15-gaozhong-jichu，2,912）、高中考纲词库（lxznjy-16-gaozhong-kaogang，4,000）、高中超前词库（lxznjy-17-gaozhong-chaoqian，4,952），均 `preload: false`。词库数据不纳入 AGPL，权利归原方，详见 [data/source-books/README.md](data/source-books/README.md) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 数据源

- 发音：lxznjy 词表配套 OSS 英文单词音频（美音，按单词拼直链；仅英文，无中文朗读）、有道 `dictvoice`、百度 `gettts`、爱词霸词条页音频（服务端代理 + 缓存）。自动顺序：词书朗读 → 有道 → 百度 → 爱词霸 → 浏览器 TTS；不可用时自动回退下一来源。
- 释义：爱词霸 / 百度 / 有道，后端适配器归一化；自动顺序：爱词霸 → 百度 → 有道 → 本地词库。失败自动回退并标注来源。
- 设置里可以分别固定选择发音源（自动 / 词书朗读 / 有道 / 百度 / 爱词霸）和释义源；固定某源时优先该源，失败仍回退其余在线源；词书朗读固定为美音；AI 释义本期不接入。
- 第三方站点接口可能变更或限流，失败时回退，不阻塞学习；不绕过登录 / 验证码。

## 目录

```
apps/web          React 前端
apps/api          Fastify + SQLite 后端
packages/shared   纯领域算法（21 天排期、120 抽样、日期、词表解析）与测试
scripts          版本发布辅助脚本
data/source-books 85 本词书 zip 与 manifest
data/cache       服务端词库缓存（gitignored）
e2e              Playwright 端到端测试
.github/workflows CI 与 Release 工作流
Dockerfile       多阶段 Docker 镜像
docker-entrypoint.sh  容器启动与首次自动初始化
```

## GitHub Actions 与版本发布

- **CI**：在 Pull Request 或手动触发时运行类型检查、测试、前端构建，并通过 `docker-smoke` job 构建 Docker 镜像后执行 `scripts/docker-smoke.sh` 做容器冒烟测试。
- **Release**：在推送 `v*` 标签，或在 Actions 中手动运行 `Release` 工作流并填写版本号（如 `v0.2.0`）时执行：
  1. 更新所有 workspace 的版本号并提交到 `main`（手动触发时）；
  2. 创建并推送版本标签；
  3. 运行测试并构建前端；
  4. 先通过 `docker-smoke` job 在 amd64 构建并冒烟验证镜像，通过后构建并推送 `linux/amd64` / `linux/arm64` Docker 镜像到 GHCR；
  5. 创建 GitHub Release，附上前端静态包、镜像信息与校验文件。

## 测试

- `pnpm test`：运行全部 workspace 测试（领域算法、API、前端单元）。
- `pnpm test:domain` / `pnpm test:api`：分别运行领域算法测试与 API 测试（API 测试较慢，约 2–3 分钟）。
- `pnpm typecheck`：全部 workspace 类型检查。
- `pnpm e2e`：Playwright 端到端（需 API 已启动并托管已构建前端，见 [e2e/README.md](e2e/README.md)）。

## 字体与素材

- UI：Saira（OFL）、Noto Sans SC、Noto Sans（OFL），通过 @fontsource 自托管。
- PDF：默认在用户浏览器本地将预览页高清渲染为 PDF（按需加载 `html-to-image` + `jspdf`，不影响首屏体积，服务端零 CPU/内存开销）；若本地导出异常则回退服务端 PDF（worker 隔离 + 空闲 2 分钟回收 Chromium），最后兜底浏览器打印。
- 界面遵循 endfield-ui 设计规则，不使用游戏官方素材。

## 开源许可证

Copyright (c) 2026 Easily English Learning contributors.

- 本项目代码与原创文档采用 **AGPL-3.0-only**（GNU Affero General Public License v3.0）；全文见 [LICENSE](LICENSE)。通过修改版本提供网络服务时，按 AGPL 要求需向用户提供对应源代码。
- 第三方内容（随仓库分发的词库数据、lxznjy 词表及其配套 OSS 音频、词典 / 发音站点数据、测试 fixture、字体、设计规则参考与依赖）不适用本项目许可，权利归各自权利人；详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 本项目与有道、百度、爱词霸、kajweb、lxznjy 等第三方无关联、未获其背书；对外部署前请自行确认数据源使用条款。
