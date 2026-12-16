# 易学英语 · Easily English Learning

一个前后端分离的英语单词背诵网站：**学习**、**抗遗忘**、**个人主页**三部分。界面采用终末地风格（单一黄色强调、切角可点击、细线分区、宽体英文 + 粗体中文、真实数字装饰）。

开源仓库：<https://github.com/YangZiyueZY/EasyEnglishLearning> · 许可证：[AGPL-3.0-only](LICENSE)

- 静态前端：React 19 + TypeScript + Vite（可独立部署到任意静态托管）
- 动态后端：Node.js + Fastify + SQLite（better-sqlite3）
- 词库：三本指定高中词书（来源见下）
- 发音/释义：爱词霸、百度、有道，设置中可选，自动回退本地词库 / 浏览器 TTS
- PDF：A4 5 组 × 5 词，左英右中，可选音标；直接下载；不可用时回退浏览器打印

## 快速开始

环境要求：Node ≥ 22、pnpm 12、Linux/macOS；PDF 直出需要 Chromium（默认 `/usr/bin/chromium`，可用 `CHROMIUM_PATH` 覆盖）。

本仓库**不包含**第三方词库 zip。克隆后请先按 [data/source-books/README.md](data/source-books/README.md) 把三本词书 zip 放入 data/source-books/（或使用你本地已有的数据），再导入：

```bash
pnpm install
pnpm db:seed       # 建表 + 导入三本词库（幂等，约 10 秒；缺少 zip 时按提示自备）
pnpm dev           # API: 3101 + Web: 5173（Vite 代理 /api）
```

打开 <http://localhost:5173>，注册第一个账号即可使用。第一个注册用户始终可注册；`ALLOW_REGISTRATION=false` 时关闭公开注册，`INVITE_CODE` 非空时注册需邀请码。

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
- 默认允许注册（同一局域网内拿到地址的人都能注册账号）；自己注册完成后，可以用 `ALLOW_REGISTRATION=false pnpm start:lan` 关闭公开注册（已有账号仍可登录）。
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
| `pnpm test` | 运行 shared + api 测试（API 测试较慢，约 2–3 分钟） |
| `pnpm test:domain` / `pnpm test:api` | 分开运行 |
| `pnpm typecheck` | 三个 workspace 的类型检查 |
| `pnpm e2e` | Playwright 端到端（需 API 已启动 + 已构建前端；见 e2e/README.md） |

环境变量见 `.env.example`：`PORT`、`HOST`、`DATABASE_PATH`、`APP_ORIGIN`、`ALLOW_REGISTRATION`、`INVITE_CODE`、`DEFAULT_TIMEZONE`、`CHROMIUM_PATH` 等。所有密钥/配置只放 `.env`，不要提交。

## 界面与图标

- 终末地风格：纸面 + 墨色 + 单一黄色强调、切角按钮、细线分区、宽体英文与粗体中文、真实数字。
- 站点图标：两张叠放的单词卡（黄色前卡 + 墨色后卡 + 黑色 E）。源文件 [apps/web/public/icon.svg](apps/web/public/icon.svg)；已生成 favicon.ico、favicon.svg、16/32/48 PNG、apple-touch-icon、192/512 PWA 图标与 site.webmanifest。
- 多端适配：360 / 390 / 430 / 768 / 1024 / 1440 宽度；手机端底部标签栏、固定操作条（学习首页 CTA 与会话操作条）、A4 预览自适应缩放、词卡/报告/日历/设置独立移动版式。
- 详细约定与断点见 [长期记忆/UI设计规范.md](长期记忆/UI设计规范.md)。

## 功能

### 学习
1. **筛词**：拉取词库未学词；点卡片先读音、再点显示中文；右侧「认识 / 不认识」。最多 45 个不认识；满 45 后勾叉锁定，只能撤销最新一步或开始识词；不足 45 也可开始。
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
- 打印设置 + A4 预览：按首次听音日取词，5 组 × 5 词/页，左英右中，可选音标；直接下载 PDF 或浏览器打印。
- 设置：发音源、释义源、口音（美/英）、主题（浅/深）；账号退出。

## 词库

| 应用词库 | 来源仓库 ID | 原始词数 | 实际入库 |
|---|---|---:|---:|
| 高考必备词汇（图片记忆） | GaoZhongluan_2 | 3,668 | 3,665 |
| 高中英语词汇（正序版） | GaoZhong_2 | 3,668 | 3,665 |
| 新东方高中词汇 | GaoZhong_3 | 2,340 | 2,340 |

来源：<https://github.com/kajweb/dict>（用户指定）。两本 3668 词的书各有 3 个重复词（may / march / miss 的不同大小写形式），按 normalized 去重后实际入库 3665。仓库未附 LICENSE，README 说明数据抓自有道背单词。

> **本仓库不包含**三本词库 zip；使用者需从来源仓库自备并自行确认使用/再分发权利。详见 [data/source-books/README.md](data/source-books/README.md) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 数据源

- 发音：有道 `dictvoice`、百度 `gettts`、爱词霸词条页音频（服务端代理 + 缓存）。自动顺序：有道 → 百度 → 爱词霸 → 浏览器 TTS。
- 释义：爱词霸 / 百度 / 有道，后端适配器归一化；自动顺序：爱词霸 → 百度 → 有道 → 本地词库。失败自动回退并标注来源。
- 设置里可以分别固定选择发音源和释义源；AI 释义本期不接入。
- 第三方站点接口可能变更或限流，失败时回退，不阻塞学习；不绕过登录/验证码。

## 目录

```
apps/web       React 静态前端
apps/api       Fastify + SQLite 动态后端
packages/shared  纯领域算法（21 天排期、120 抽样、日期）与测试
data/source-books  三本词书 zip + manifest
e2e            Playwright 端到端测试
长期记忆/       项目记忆与交接文档（先读这里）
```

完整架构、数据表、状态机、接口契约、进度与风险见 [长期记忆/README.md](长期记忆/README.md)。

## 测试

- 领域：52 个 Vitest 测试（`packages/shared/tests`）。
- 后端：86 个 Vitest 测试（API、状态机、数据源解析、导入、PDF、静态托管），使用 Fastify inject + 临时 SQLite。
- 端到端：Playwright 2 条真实浏览器流程（注册→学习→测试报告→复习报告；个人主页 + PDF 下载），需先启动 API 并构建前端。
- 手动验收记录见 [长期记忆/开发进度.md](长期记忆/开发进度.md)。

## 字体与素材

- UI：Saira（OFL）、Noto Sans SC、Noto Sans（OFL），通过 @fontsource 自托管。
- PDF：Saira（随附 OFL 许可，位于 `apps/api/src/pdf/fonts/`）+ 系统 Noto Sans CJK SC / DejaVu Sans。
- 界面遵循 endfield-ui skill 的设计规则，不使用游戏官方素材。

## 开源许可证

Copyright (c) 2026 YangZiyueZY and contributors.

- 本项目代码与原创文档采用 **AGPL-3.0-only**（GNU Affero General Public License v3.0）；全文见 [LICENSE](LICENSE)。通过修改版本提供网络服务时，按 AGPL 要求需向用户提供对应源代码。
- 第三方内容（未随仓库分发的词库、词典/发音站点数据、测试 fixture、字体、设计规则参考与依赖）不适用本项目许可，权利归各自权利人；详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 本项目与有道、百度、爱词霸、kajweb 等第三方无关联、未获其背书；对外部署前请自行确认数据源使用条款。
