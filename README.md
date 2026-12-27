# 易学英语 · Easily English Learning

一个前后端分离的英语单词背诵网站：**学习**、**抗遗忘**、**词库**、**个人主页**四部分。界面采用终末地风格（单一黄色强调、切角可点击、细线分区、宽体英文 + 粗体中文、真实数字装饰）。

项目采用服务器部署：可以直接从源码运行，或使用 Docker 镜像运行。

- 前端：React 19 + TypeScript + Vite，生产构建由后端同源托管
- 后端：Node.js + Fastify + SQLite（better-sqlite3），服务端 PDF 直出使用 Chromium
- 词库：官方目录共 85 本词书，随仓库分发（81 本来自 kajweb/dict，4 本来自 lxznjy 词表）；支持自建词库（文本 / 图片识词 / 导入导出 / 释义补全）
- AI 识图：支持 OpenAI、Anthropic Claude、Google Gemini、DeepSeek、通义千问 / DashScope、智谱 GLM 及自定义 OpenAI 兼容接口；本地配置优先，管理员可配置站点默认 AI 由服务端代理
- 发音 / 释义：发音支持词书朗读（lxznjy 词表配套 OSS 英文音频，美音）、有道、百度、爱词霸，释义支持爱词霸、百度、有道；设置中可选，自动回退本地词库 / 浏览器 TTS
- PDF：A4，每行 3 组 × 每组 5 词（左英右中，可选音标），每页最多 24 组 / 120 词；服务端直出，失败回退浏览器打印

## 源码运行

环境要求：Node.js ≥ 22、pnpm 12、Linux / macOS。服务端 PDF 直出需要 Chromium，建议安装 `chromium` 与 Noto CJK 字体；也可通过 `CHROMIUM_PATH` 指定浏览器路径。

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

- 首次启动时，如果数据目录下没有数据库，容器会自动建表并导入 3 本预置词库；设置 `AUTO_SEED=false` 可关闭自动初始化。
- 数据（SQLite 数据库、词库缓存）保存在 `/app/data`，建议挂载命名卷或持久化目录；使用宿主机目录时请确保容器内 UID 1000 可写。
- 镜像包含 Node.js、pnpm、Chromium 与 Noto CJK 字体。
- 创建管理员：`docker exec -it easily-english pnpm admin:promote <用户名>`，然后访问 `/admin/login`。
- 也可在本仓库根目录执行 `docker build -t easily-english:local .` 自行构建镜像。

## 环境变量

配置示例见 [.env.example](.env.example)。常用变量：

| 变量 | 说明 |
|---|---|
| `HOST` / `PORT` | 监听地址与端口，默认 `127.0.0.1` / `3101`；`pnpm start:lan` 使用 `0.0.0.0` |
| `DATABASE_PATH` | SQLite 数据库路径，默认 `data/easily-english.db`；Docker 镜像内为 `/app/data/easily-english.db` |
| `CHROMIUM_PATH` | Chromium 可执行文件路径；未设置时自动探测常见路径 |
| `ALLOW_REGISTRATION` / `INVITE_CODE` / `DEFAULT_TIMEZONE` | 首次初始化站点设置时的默认值 |
| `AUTO_SEED` | Docker 入口是否在数据库缺失时自动初始化，默认 `true` |
| `WORD_BOOK_MANIFEST_URL` / `WORD_BOOK_RAW_BASE` | 官方词库 manifest 与 zip 下载地址，可指向内网镜像 |
| `WORD_BOOK_MANIFEST_TTL_MS` / `WORD_BOOK_DOWNLOAD_TIMEOUT_MS` | manifest 缓存时间与下载超时 |

普通用户的 AI 配置与 API Key 仅保存在浏览器本地；管理员可在 `/admin/ai` 配置站点默认 AI（保存在服务端 `ai_default_settings` 表，Key 只写不读）。所有服务端配置放在 `.env` 中，不要提交到 Git。

## 管理后台（仅 Admin 账号）

- 入口：**独立页面 `/admin/login`**，只接受 `role=admin` 且未被禁用的账号；普通账号在 `/login` 正常学习，访问 `/admin` 会看到无权访问页。
- 首次启用：注册普通账号后执行 `pnpm admin:promote <用户名>`（Docker 中使用 `docker exec`），再打开 `/admin/login`。
- 账号管理（`/admin/users`）：用户列表 / 搜索 / 分页 / 学习概览；创建账号、编辑用户名 / 时区 / 角色、重置密码、启用 / 禁用、强制下线、删除账号。保护：不能删除、禁用、降级或强制下线当前登录的自己；至少保留一个启用状态的管理员。
- 网站设置（`/admin/settings`）：站点名称 / 副标题、全站公告、开放注册、邀请码、维护模式、新用户默认主题、默认时区、自建词库功能开关、AI 识图功能开关。
  - 关闭自建词库后管理 API 返回 `403 FEATURE_DISABLED`；关闭 AI 识图后前端隐藏 / 禁用入口，服务端默认代理同步禁用。
  - 维护模式开启后：普通用户与未登录访客的 API 请求返回 `503 MAINTENANCE_MODE`，前端显示维护页；管理员仍可访问。
  - 关闭注册时已有账号仍可登录；邀请码非空时新注册必须填写。
- 默认 AI 配置（`/admin/ai`）：配置站点级默认 AI 提供商、Base URL、模型、API Key 与启用开关，仅用于固定用途的图片识词代理 `POST /api/ai/extract`。
- 学习进度管理（`/admin/users/:id/progress`）：查看某个用户的学习记录与统计；从可访问词库的未跟踪词中批量添加为“已认识”；将词移出用户进度并清除抗遗忘排期。目标用户在词库有进行中的学习会话时，相关写操作返回 `409 ACTIVE_SESSION_EXISTS`。
- 安全约定：Admin 登录与普通登录共用 HttpOnly session cookie，但独立登录接口只接受管理员；所有写操作带 CSRF 头；密码使用 scrypt 哈希；管理后台不提供查看密码。

## 功能

### 学习
1. **筛词**：拉取词库未学词；点卡片循环：播放读音 → 显示中文 → 隐藏中文 → 再播放；右侧「认识 / 不认识」。最多 45 个不认识；满 45 后勾叉锁定，只能撤销最新一步或开始识词；不足 45 也可开始。
2. **识词**：5 词一组（最多 9 组）；本组 5 个都听过才能下一组；每次进入一组重新随机组内顺序；上一组 / 随机顺序 / 下一组；右侧字典按钮看详细解释。
3. **学习测试**：本轮全部词，勾「会 / 忘了」，首次提交后不可改；全部答完后进入**学习测试报告**；确认后回到学习首页。所有词进入抗遗忘排期。

### 开始复习（学习首页按钮）
- 词单 = **今天首次听音且已完成首测的全部词**（必含）+ 更早的正在学习词按学习时间加权抽取；总数目标 **120**，可用词不足则全取。
- 完成后进入**复习报告**，不重学、不重测；完成后当天可再次开始；当天新学完的词会补入当天进行中的复习会话。
- 同词库有未完成学习流程时暂不可新建开始复习。

### 抗遗忘
- 每个词按首次听音日 D0 的第 **1 / 2 / 4 / 7 / 15 / 21** 天安排 6 次复习。
- 每天刷新到期队列；漏做累加到之后；同一词只出现一次；一次作答结清该词截至当天的所有到期任务。
- 全部答完后「结束抗遗忘」→ 报告；忘词只记录，不重置、不追加排期。
- 抗遗忘会话按自然日绑定；跨天未完成时已答生效、未答留到之后。

### 个人主页
- 当前词库统计：已背（已认识 + 正在学习）、已认识、正在学习、剩余未学、今日新学。
- 抗遗忘月历：计划 / 今日待复习 / 逾期 / 已完成 / 补做 / 无任务与真实数量。
- 打印设置 + A4 预览：按首次听音日取词；直接下载 PDF 或浏览器打印。
- 设置：发音源（自动 / 词书朗读 / 有道 / 百度 / 爱词霸）、释义源、口音（美 / 英）、主题（浅 / 深）；账号退出。

### 界面与图标
- 站点图标：两张叠放的单词卡。源文件 [apps/web/public/icon.svg](apps/web/public/icon.svg)；已生成 favicon、PWA 图标与 site.webmanifest。
- 多端适配：360 / 390 / 430 / 768 / 1024 / 1440 宽度；手机端底部导航栏、固定操作条、A4 预览自适应缩放。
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

- **CI**：在 Pull Request 或手动触发时运行类型检查、测试与前端构建。
- **Release**：在推送 `v*` 标签，或在 Actions 中手动运行 `Release` 工作流并填写版本号（如 `v0.2.0`）时执行：
  1. 更新所有 workspace 的版本号并提交到 `main`（手动触发时）；
  2. 创建并推送版本标签；
  3. 运行测试并构建前端；
  4. 构建并推送 `linux/amd64` / `linux/arm64` Docker 镜像到 GHCR；
  5. 创建 GitHub Release，附上前端静态包、镜像信息与校验文件。

## 测试

- `pnpm test`：运行全部 workspace 测试（领域算法、API、前端单元）。
- `pnpm test:domain` / `pnpm test:api`：分别运行领域算法测试与 API 测试（API 测试较慢，约 2–3 分钟）。
- `pnpm typecheck`：全部 workspace 类型检查。
- `pnpm e2e`：Playwright 端到端（需 API 已启动并托管已构建前端，见 [e2e/README.md](e2e/README.md)）。

## 字体与素材

- UI：Saira（OFL）、Noto Sans SC、Noto Sans（OFL），通过 @fontsource 自托管。
- PDF：服务端使用 `apps/api/src/pdf/fonts/Saira.ttf` 与系统 Noto Sans CJK / DejaVu Sans 字体；Docker 镜像已包含 Chromium 与 Noto CJK 字体。
- 界面遵循 endfield-ui 设计规则，不使用游戏官方素材。

## 开源许可证

Copyright (c) 2026 Easily English Learning contributors.

- 本项目代码与原创文档采用 **AGPL-3.0-only**（GNU Affero General Public License v3.0）；全文见 [LICENSE](LICENSE)。通过修改版本提供网络服务时，按 AGPL 要求需向用户提供对应源代码。
- 第三方内容（随仓库分发的词库数据、lxznjy 词表及其配套 OSS 音频、词典 / 发音站点数据、测试 fixture、字体、设计规则参考与依赖）不适用本项目许可，权利归各自权利人；详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 本项目与有道、百度、爱词霸、kajweb、lxznjy 等第三方无关联、未获其背书；对外部署前请自行确认数据源使用条款。
