# 词库来源与授权说明

本目录的 **81 本词库 zip** 随本项目仓库 `main` 分发（维护者已确认有权公开分发）。来源：<https://github.com/kajweb/dict> 的 `book/` 目录；该仓库 README 说明数据抓取自“有道背单词”，未附独立 LICENSE。本项目与有道、kajweb 无关联，未获其背书。

**项目代码为 AGPL-3.0-only；词库数据不纳入 AGPL**，权利归原方。若你是权利人并认为此处分发不妥，请通过仓库 Issues 联系维护者处理。

- 官方目录共 81 本；完整列表与校验值见 [manifest.json](./manifest.json)。
- 初始预置 3 本（`preload: true`）：高考必备词汇（图片记忆）GaoZhongluan_2（源 3,668，实际 3,665）、高中英语词汇（正序版）GaoZhong_2（源 3,668，实际 3,665）、新东方高中词汇 GaoZhong_3（2,340）。
- 其余 78 本在词库中心按需下载到服务器；manifest 包含 slug/title/sourceBookId/version/zipUrl/sha256/fileSize/wordCount/preload 映射。
- 导入逻辑只读取 zip 内的 JSONL 数据，不执行其中的代码。
