# 自备词库文件（不随仓库分发）

本仓库的代码使用 AGPL-3.0，但**第三方词库数据不在开源许可范围内，也不随本仓库分发**。因此，克隆项目后需要你自行准备三本词书，再导入数据库。

## 需要的文件

把以下三个 zip 放入本目录（与 manifest.json 同级），文件名保持一致：

| 应用词库 | 需要下载的词书 | 文件名 |
|---|---|---|
| 高考必备词汇（图片记忆） | GaoZhongluan_2 | 1521164673602_GaoZhongluan_2.zip |
| 高中英语词汇（正序版） | GaoZhong_2 | 1521164675301_GaoZhong_2.zip |
| 新东方高中词汇 | GaoZhong_3 | 1521164679263_GaoZhong_3.zip |

下载来源：<https://github.com/kajweb/dict> 的 book/ 目录（对应目标文件）。数据抓取自“有道背单词”，原仓库未附独立 LICENSE；请自行确认你所在场景下的使用与再分发权利。本项目只读取 zip 内的 JSONL 数据，不执行其中的任何代码。

## 导入

```bash
pnpm db:seed          # 建表 + 导入；可重复运行（幂等）
# 或
pnpm import:wordbooks
```

导入后会得到 3 个词库、9,670 个唯一词条（两本 3,668 词的书各有 3 个 normalized 重复词会被跳过，实际 3,665 / 3,665 / 2,340）。详细字段映射与许可说明见 [SOURCE.md](./SOURCE.md) 和仓库根目录的 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)。

> 已有本地实例：项目目录里若已存在 zip 与 data/easily-english.db，可直接运行 pnpm dev/start，不需要重新导入。
