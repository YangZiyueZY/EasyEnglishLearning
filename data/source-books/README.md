# 词库文件（随仓库 main 分发）

本目录包含 **85 本词书 zip**，随本项目仓库 `main` 分发：其中 81 本来自 <https://github.com/kajweb/dict>（维护者已确认可公开分发），另 4 本来自 lxznjy 提供的词表。项目代码使用 AGPL-3.0-only，但**词库数据本身不在 AGPL 授权范围内**，权利归原方；详见根目录 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) 与 [SOURCE.md](./SOURCE.md)。

## 当前官方目录

- `manifest.json`（schemaVersion 2）列出全部 85 本词书：slug、title、description、sourceBookId、sortOrder、version、zipUrl、sha256、fileSize、wordCount、preload。
- 其中 3 本带 `preload: true`（高考必备词汇（图片记忆）、高中英语词汇（正序版）、新东方高中词汇）：`pnpm db:seed` 只导入这 3 本，本地初始状态为已下载。
- 其余 82 本 `preload: false`（含新增 4 本 lxznjy 词表）：服务端清单同步后显示在「词库中心」官方列表，状态为「未下载」；用户点击「下载并使用」时，服务端从 GitHub raw 下载 zip、校验 SHA-256/大小、导入并缓存到 `data/cache/wordbooks/<slug>/<version>/`，之后变为「已下载」并共享给所有用户。

## 文件

- 85 个 zip：原有 81 本保持原始文件名（含 `reciteWord_` 等前缀），新增 4 本按 slug 命名（如 `lxznjy-13-chuzhong-kaogang.zip`）；导入逻辑只读取 zip 内的 JSONL 数据，不执行其中的代码。
- 初始预置三本（实际入库）：高考必备词汇（图片记忆）3,665、高中英语词汇（正序版）3,665、新东方高中词汇 2,340；其余词数见 manifest。
- 两本 3,668 词的书各有 3 个 normalized 重复词（may / march / miss 的大小写形式），实际入库 3,665。
- 新增 4 本 lxznjy 词表（均 `preload: false`，实际入库）：初中考纲词库 lxznjy-13-chuzhong-kaogang 2,149（源 2,150，含 Miss / miss 大小写重复）、高中基础词库 lxznjy-15-gaozhong-jichu 2,912、高中考纲词库 lxznjy-16-gaozhong-kaogang 4,000、高中超前词库 lxznjy-17-gaozhong-chaoqian 4,952。

## 词书朗读音频（lxznjy 配套 OSS）

- 4 本 lxznjy 词表配套阿里云 OSS 英文单词朗读音频（美音，按单词拼直链；不提供中文朗读），不随本目录分发，由服务端代理并缓存；不可用时回退有道 / 百度 / 爱词霸。
- 发音设为「自动」时优先使用词书朗读；音频数据不在 AGPL 授权范围内，权利归原方。

## 本地导入

```bash
pnpm db:seed          # 建表 + 仅导入 preload=true 的 3 本；幂等
# 或
pnpm import:wordbooks
```

## 服务端按需拉取（manifest v2）

- 默认远程地址：`https://raw.githubusercontent.com/YangZiyueZY/EasyEnglishLearning/main/data/source-books/manifest.json`。
- 服务端通过 `WORD_BOOK_MANIFEST_URL` / `WORD_BOOK_RAW_BASE` 覆盖来源；首次由用户选择词库时下载，下载后缓存在服务端，后续离线可用。
- 维护者更新词库：替换 zip、更新 manifest 中的 version/sha256/fileSize/wordCount/preload，提交并推送到 main。服务端会在缓存过期或用户点击刷新时发现更新。
- 新增词库时：把 zip 放入本目录、在 manifest 中增加条目（preload=true 仅用于希望随 seed 预置的词库）；其余条目会被自动同步为可下载。
