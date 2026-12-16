# 词库来源与自备说明

**本仓库不包含三本词库的原始 zip**（见根目录 THIRD_PARTY_NOTICES.md）。请从 <https://github.com/kajweb/dict> 的 `book/` 目录自行获取，并按本目录 README.md 的文件名放入后运行导入。

来源仓库 README 说明数据抓取自“有道背单词”，且未附带独立 LICENSE。请在下载、导入与任何再分发前自行确认授权；本项目不授予你对这些第三方数据的任何权利。

| 应用词库 | 来源仓库词书 ID | 期望 zip 文件名 | 源词数 |
|---|---|---|---:|
| 高考必备词汇（图片记忆） | GaoZhongluan_2 | 1521164673602_GaoZhongluan_2.zip | 3,668 |
| 高中英语词汇（正序版） | GaoZhong_2 | 1521164675301_GaoZhong_2.zip | 3,668 |
| 新东方高中词汇 | GaoZhong_3 | 1521164679263_GaoZhong_3.zip | 2,340 |

manifest.json 保留 slug/title/sourceBookId/file/wordCount/sortOrder 映射；导入逻辑只读取 zip 内的 JSONL 数据，不执行其中的代码。
