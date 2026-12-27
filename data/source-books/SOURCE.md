# 词库来源与授权说明

本目录的 **85 本词库 zip** 随本项目仓库 `main` 分发。其中 81 本来源：<https://github.com/kajweb/dict> 的 `book/` 目录（维护者已确认有权公开分发）；该仓库 README 说明数据抓取自“有道背单词”，未附独立 LICENSE。另 4 本来自 lxznjy 提供的词表。本项目与有道、kajweb、lxznjy 无关联，未获其背书。

**项目代码为 AGPL-3.0-only；词库数据与 lxznjy 配套朗读音频均不纳入 AGPL**，权利归原方。若你是权利人并认为此处分发不妥，请通过仓库 Issues 联系维护者处理。

- 官方目录共 85 本；完整列表与校验值见 [manifest.json](./manifest.json)。
- 初始预置 3 本（`preload: true`）：高考必备词汇（图片记忆）GaoZhongluan_2（源 3,668，实际 3,665）、高中英语词汇（正序版）GaoZhong_2（源 3,668，实际 3,665）、新东方高中词汇 GaoZhong_3（2,340）。
- 新增 4 本 lxznjy 词表（均 `preload: false`，实际入库）：初中考纲词库 lxznjy-13-chuzhong-kaogang（源 2,150，含 Miss / miss 大小写重复，实际 2,149）、高中基础词库 lxznjy-15-gaozhong-jichu（2,912）、高中考纲词库 lxznjy-16-gaozhong-kaogang（4,000）、高中超前词库 lxznjy-17-gaozhong-chaoqian（4,952）。
- 其余 82 本在词库中心按需下载到服务器；manifest 包含 slug/title/sourceBookId/version/zipUrl/sha256/fileSize/wordCount/preload 映射。
- 导入逻辑只读取 zip 内的 JSONL 数据，不执行其中的代码。

## 词书朗读音频（lxznjy 配套 OSS）

- 4 本 lxznjy 词表配套阿里云 OSS 英文单词朗读音频（美音，按单词拼直链；不含中文朗读），由服务端代理并缓存，不随仓库分发。
- 发音「自动」优先使用词书朗读，失败时回退有道 / 百度 / 爱词霸，最终回退浏览器 TTS。
- **音频数据不纳入 AGPL**，权利归原方；本项目不授予任何对该音频、商标或接口的权利，使用者应自行确认使用条款。
