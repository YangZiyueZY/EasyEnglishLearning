# 词库文件（随仓库 main 分发）

本目录的三本词库 zip 随本项目仓库 `main` 分发（维护者已确认可公开分发）。项目代码使用 AGPL-3.0-only，但**词库数据本身不在 AGPL 授权范围内**，权利归原方；详见根目录 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) 与 [SOURCE.md](./SOURCE.md)。

## 文件

| 应用词库 | 来源仓库词书 | 文件名 | 实际入库 |
|---|---|---|---|
| 高考必备词汇（图片记忆） | GaoZhongluan_2 | 1521164673602_GaoZhongluan_2.zip | 3,665 |
| 高中英语词汇（正序版） | GaoZhong_2 | 1521164675301_GaoZhong_2.zip | 3,665 |
| 新东方高中词汇 | GaoZhong_3 | 1521164679263_GaoZhong_3.zip | 2,340 |

- 来源：<https://github.com/kajweb/dict> 的 book/ 目录；原仓库 README 说明数据抓取自“有道背单词”，未附独立 LICENSE。
- 本项目只读取 zip 内的 JSONL 数据，不执行其中的代码。
- 两个 3,668 词的书各有 3 个 normalized 重复词（may / march / miss 的大小写形式），实际入库 3,665。

## 本地导入

```bash
pnpm db:seed          # 建表 + 导入三本词库；幂等
# 或
pnpm import:wordbooks
```

## 服务端按需拉取（manifest v2）

- manifest.json 位于本目录，`schemaVersion: 2`；每本书包含 `version`、`zipUrl`、`sha256`、`fileSize`、`wordCount`。
- 默认远程地址：`https://raw.githubusercontent.com/YangZiyueZY/EasyEnglishLearning/main/data/source-books/manifest.json`。
- 服务端通过 `WORD_BOOK_MANIFEST_URL` / `WORD_BOOK_RAW_BASE` 覆盖来源；首次由用户选择词库时下载，下载后缓存在服务端，后续离线可用。
- 维护者更新词库：替换 zip、更新 manifest 中的 version/sha256/fileSize/wordCount，提交并推送到 main。服务端会在缓存过期或用户点击刷新时发现更新。
- 更多实现约定见 [长期记忆/词库与AI功能设计.md](../../长期记忆/词库与AI功能设计.md)。
