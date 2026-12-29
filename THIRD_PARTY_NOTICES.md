# Third-Party Notices / 第三方声明

本项目 **Easily English Learning（易学英语）** 的源代码和原创文档以 **AGPL-3.0-only** 发布（见 [LICENSE](./LICENSE)）。以下第三方内容不属于本项目许可证的授权范围，其权利归各自权利人所有。

## 1. 词库数据（随仓库 main 分发，但不纳入 AGPL）

- 85 本词书中有 81 本来自 <https://github.com/kajweb/dict>（book/ 目录）；另 4 本（初中考纲、高中基础、高中考纲、高中超前，slug 以 lxznjy- 开头）来自 lxznjy 提供的词表。完整 slug/sourceBookId 对应见 data/source-books/manifest.json。
- 该仓库 README 说明数据抓取自“有道背单词”，未附独立 LICENSE 文件；lxznjy 词表的权利归原方。
- 本仓库的 data/source-books/ 随 main 分发这 85 本 zip 及 manifest；前 81 本维护者已确认有权公开分发。**词库数据不适用本项目 AGPL 许可**，权利归原方；使用者仍需自行确认适用场景下的使用与再分发权利。
- 初始预置 3 本，其余 82 本在词库中心由用户点击后由服务端从 GitHub raw 下载并缓存；数据源与更新方式见 data/source-books/README.md。
- 本项目与有道、kajweb、lxznjy 或其他词库权利人无关联、未获其背书。

## 2. 词典与发音数据源

- 发音/释义数据源：爱词霸（iciba.com）、百度翻译（fanyi.baidu.com）、有道词典（youdao.com）；英文单词朗读还使用 lxznjy 词表配套的阿里云 OSS 音频（仅英文美音单词音频，无中文朗读）。
- 运行时用户可配置从这些站点与音频资源获取发音和释义；本项目不授予任何对这些站点内容、音频、商标或接口的权利。使用者应遵守相应站点条款与法律。
- lxznjy 配套音频不随仓库分发，由服务端按单词请求 OSS 并缓存；音频数据不适用本项目 AGPL 许可，不在 AGPL 授权范围内，权利归原方。
- 离线测试 fixture（apps/api/tests/data/fixtures/ 中的 HTML/JSON/MP3 片段）是为测试解析与回退逻辑而保存的少量响应样本，权利归原站点所有，不包含在 AGPL 授权范围内。若你计划再分发本仓库，请评估这些测试样本并可视情况删除或替换为自造 fixture。

## 3. 字体

- **Saira**：Copyright 2020 The Saira Project Authors，SIL Open Font License 1.1；许可全文见 apps/api/src/pdf/fonts/Saira-OFL.txt。  
  通过 @fontsource-variable/saira 引入的网页字体同样受 SIL OFL 1.1 约束。
- **Noto Sans / Noto Sans SC**：Google / Adobe，SIL Open Font License 1.1；通过 @fontsource/noto-sans 与 @fontsource/noto-sans-sc 安装，许可随依赖包分发。
- 系统字体（如 Noto Sans CJK SC、DejaVu Sans）用于 PDF 渲染，不在本仓库内分发。

## 4. 设计规则参考

- apps/web/src/styles/vendor/endfield/ 下的 endfield.css、contours、fx.js、tokens.json 来自会话环境提供的 endfield-ui skill；该 skill 说明其代码、模板、token 与规则可自由使用。本项目只借用设计规则与样式基础，未使用任何游戏官方图片、标志、字体或文案。
- 五套强调色（谷地黄 / 武陵青 / 重燃赤 / 浸蓝 / 基石蓝）、动效分层与等高线氛围参考了 [ymh0000123/dsh-theme-endfield](https://github.com/ymh0000123/dsh-theme-endfield) 的配色与设计说明（该仓库原创代码为 MIT；未复制其 client.js/index.js、萨卡兹字体、图片、音频或其它第三方素材）。本项目使用自己的实现与既有 endfield-ui 素材。

## 5. 其他依赖

- Rust/Node/npm 依赖（React、Vite、Fastify、better-sqlite3、Playwright、Cheerio、AdmZip、html-to-image、jsPDF（及其依赖）等）各自遵循其包内许可证；完整列表见 pnpm-lock.yaml 与各包 LICENSE。
- 若你是再分发者，请一并遵守这些依赖的许可证要求。

## 6. 联系方式

- 仓库：<https://github.com/YangZiyueZY/EasyEnglishLearning>
- 如你是权利人并认为仓库中的某部分内容侵犯了你的权益，请通过仓库 Issues 联系维护者处理。
