# 长期记忆 · Easily English Learning

> 这是项目的长期记忆目录。后续运维、加功能、交接给其他 harness，先读这里。所有内容尽量记录“事实、决策、怎么验证”，不写密钥。

## 项目一句话

一个前后端分离的英语单词背诵网站：静态前端（React + TypeScript + Vite）与动态后端（Node + Fastify + SQLite），包含「学习」「抗遗忘」「词库」「个人主页」四部分；支持官方词库按需下载、自建词库、AI 本地识图、筛词、5 词一组识词、学习测试、120 目标开始复习、21 天抗遗忘、A4 5×5 PDF 与多端同步。

## 先读顺序

1. [项目目标与范围](./项目目标与范围.md)
2. [已确认规则](./已确认规则.md) — 产品口径，改功能前必读
3. [架构与目录](./架构与目录.md) — 代码在哪、数据表、状态机、如何启动
4. [数据源与API](./数据源与API.md) — 前后端契约、错误码、数据模块接口
5. [词库与发音配置](./词库与发音配置.md) — 词库、manifest v2、导入字段、发音/释义数据源
6. [词库与AI功能设计](./词库与AI功能设计.md) — 官方词库拉取、自建词库、本地 AI 识图的实现契约
7. [UI设计规范](./UI设计规范.md) — 品牌图标、响应式断点、固定操作条、各页面 UI 约定
8. [开发进度](./开发进度.md) / [已知问题](./已知问题.md) / [待办事项](./待办事项.md) / [变更记录](./变更记录.md)

## 维护约定（重要）

- **规则变化**：先改 [已确认规则](./已确认规则.md) 和 [数据源与API](./数据源与API.md)，再改代码；接口字段变化必须同步前端 `apps/web/src/api/types.ts` 与后端实现。
- **数据源/AI/词库变化**：更新 [词库与发音配置](./词库与发音配置.md) 和 [变更记录](./变更记录.md)。
- **每次里程碑**：在 [开发进度](./开发进度.md) 写入完成内容、验证命令与结果；发现问题写入 [已知问题](./已知问题.md) 或 [待办事项](./待办事项.md)。
- **不要写入**：密码、Cookie、API Key、Token。AI 提供商/API Key 只由用户在浏览器本地配置（localStorage `ee.ai.config.v1`），服务端不存；服务端密钥类只放根目录 `.env`（已 gitignore），示例见 `.env.example`。
- **日期口径**：所有 YYYY-MM-DD 自然日按用户时区（默认 Asia/Shanghai）；时间戳用 ISO 字符串。

## 当前状态（2026-12-17）

- 词库中心、自建词库与本地 AI 识图已实现并完成本地验收；证据见 [开发进度](./开发进度.md)。
- 测试：shared 56、web 63、API 141（Chromium PDF 测试在高负载下偶发，单独重跑通过）、Playwright 3 条 e2e 通过；typecheck/build 通过。
- 官方词库：manifest v2 共 81 本（来自 kajweb/dict），全部 zip 已随 main 分发；3 本 preload 词库预置，其余 78 本在官方目录列出、点击后由服务端从 GitHub raw 下载/校验/缓存；旧三本词库用户数据保留。
- 自建词库：服务端账号下，完整 CRUD、文本/图片加词、导入导出、释义异步补全；AI 配置/Key/图片只存在浏览器。
- 开源：AGPL-3.0-only；公开仓库 https://github.com/YangZiyueZY/EasyEnglishLearning 。第三方词库 zip 随仓库分发但不纳入 AGPL（维护者已确认有权公开分发）。
- 局域网：`pnpm start:lan` 绑定 0.0.0.0:3101；其他设备通过 http://<本机局域网 IP>:3101 访问（用 hostname -I 查看）。
- 当前本机数据库只保留用户自己的账号；测试账号在验收后清理。

## 一分钟启动（详见 架构与目录）

```bash
pnpm install
pnpm db:seed          # 建表并导入 3 本 preload 词库（幂等）；其余 78 本在词库中心点击下载
pnpm dev              # API 3101 + Web 5173（Vite 代理 /api）
# 打开 http://localhost:5173 ，注册第一个账号即可使用
# 生产：pnpm build && pnpm start（默认 http://127.0.0.1:3101 ，API 托管 web/dist）
```

环境要求：Node ≥ 22、pnpm 12、Linux/macOS（Windows 走 WSL 亦可）；PDF 直出需要 Chromium（默认 /usr/bin/chromium，可用 CHROMIUM_PATH 覆盖；不可用时前端回退浏览器打印）；服务端远程下载词库若遇到 Node TLS 重置会回退系统 curl，请确保 PATH 中有 curl 或配置可达镜像。

## 当前词库（用户指定）

官方目录共 **81 本**（manifest v2），其中初始预置 3 本（`preload: true`）：

- 高考必备词汇（图片记忆）— 3,665 词（源 3,668，按 normalized 去重 3 个）
- 高中英语词汇（正序版）— 3,665 词（同上）
- 新东方高中词汇 — 2,340 词

其余 78 本（四级/六级/考研/专四/专八/雅思/托福/GRE/GMAT/SAT/BEC、小学/初中/高中各版本等）在词库中心列出，点击「下载并使用」后由服务端下载入库并缓存。

来源、授权与 manifest v2 见 [词库与发音配置](./词库与发音配置.md)、[data/source-books/README.md](../data/source-books/README.md)。
