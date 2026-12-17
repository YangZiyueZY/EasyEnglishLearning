# 词库来源与授权说明

本目录的三本词库 zip 随本项目仓库 `main` 分发（维护者已确认有权公开分发）。来源：<https://github.com/kajweb/dict> 的 `book/` 目录；该仓库 README 说明数据抓取自“有道背单词”，未附独立 LICENSE。本项目与有道、kajweb 无关联，未获其背书。

**项目代码为 AGPL-3.0-only；词库数据不纳入 AGPL**，权利归原方。若你是权利人并认为此处分发不妥，请通过仓库 Issues 联系维护者处理。

| 应用词库 | 来源仓库词书 ID | 文件名 | 源词数 |
|---|---|---|---:|
| 高考必备词汇（图片记忆） | GaoZhongluan_2 | 1521164673602_GaoZhongluan_2.zip | 3,668 |
| 高中英语词汇（正序版） | GaoZhong_2 | 1521164675301_GaoZhong_2.zip | 3,668 |
| 新东方高中词汇 | GaoZhong_3 | 1521164679263_GaoZhong_3.zip | 2,340 |

manifest.json（schemaVersion 2）包含 slug/title/sourceBookId/version/zipUrl/sha256/fileSize/wordCount/sortOrder 映射；导入逻辑只读取 zip 内的 JSONL 数据，不执行其中的代码。
