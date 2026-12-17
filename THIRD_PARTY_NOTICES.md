# Third-Party Notices / 第三方声明

本项目 **Easily English Learning（易学英语）** 的源代码和原创文档以 **AGPL-3.0-only** 发布（见 [LICENSE](./LICENSE)）。以下第三方内容不属于本项目许可证的授权范围，其权利归各自权利人所有。

## 1. 词库数据（随仓库 main 分发，但不纳入 AGPL）

- 三本词书来自 <https://github.com/kajweb/dict>（book/ 目录：GaoZhongluan_2、GaoZhong_2、GaoZhong_3）。
- 该仓库 README 说明数据抓取自“有道背单词”，未附独立 LICENSE 文件。
- 本仓库的 data/source-books/ 随 main 分发这些 zip；维护者已确认有权公开分发。**词库数据不适用本项目 AGPL 许可**，权利归原方；使用者仍需自行确认适用场景下的使用与再分发权利。
- 服务端按用户选择从 GitHub raw 下载并缓存词库；数据源与更新方式见 data/source-books/README.md。
- 本项目与有道、kajweb 或其他词库权利人无关联、未获其背书。

## 2. 词典与发音数据源

- 发音/释义数据源：爱词霸（iciba.com）、百度翻译（fanyi.baidu.com）、有道词典（youdao.com）。
- 运行时用户可配置从这些站点获取发音与释义；本项目不授予任何对这些站点内容、商标或接口的权利。使用者应遵守相应站点条款与法律。
- 离线测试 fixture（apps/api/tests/data/fixtures/ 中的 HTML/JSON/MP3 片段）是为测试解析与回退逻辑而保存的少量响应样本，权利归原站点所有，不包含在 AGPL 授权范围内。若你计划再分发本仓库，请评估这些测试样本并可视情况删除或替换为自造 fixture。

## 3. 字体

- **Saira**：Copyright 2020 The Saira Project Authors，SIL Open Font License 1.1；许可全文见 apps/api/src/pdf/fonts/Saira-OFL.txt。  
  通过 @fontsource-variable/saira 引入的网页字体同样受 SIL OFL 1.1 约束。
- **Noto Sans / Noto Sans SC**：Google / Adobe，SIL Open Font License 1.1；通过 @fontsource/noto-sans 与 @fontsource/noto-sans-sc 安装，许可随依赖包分发。
- 系统字体（如 Noto Sans CJK SC、DejaVu Sans）用于 PDF 渲染，不在本仓库内分发。

## 4. 设计规则参考

- apps/web/src/styles/vendor/endfield/ 下的 endfield.css、contours、fx.js、tokens.json 来自会话环境提供的 endfield-ui skill；该 skill 说明其代码、模板、token 与规则可自由使用。本项目只借用设计规则与样式基础，未使用任何游戏官方图片、标志、字体或文案。

## 5. 其他依赖

- Rust/Node/npm 依赖（React、Vite、Fastify、better-sqlite3、Playwright、Cheerio、AdmZip 等）各自遵循其包内许可证；完整列表见 pnpm-lock.yaml 与各包 LICENSE。
- 若你是再分发者，请一并遵守这些依赖的许可证要求。

## 6. 联系方式

- 仓库：<https://github.com/YangZiyueZY/EasyEnglishLearning>
- 如你是权利人并认为仓库中的某部分内容侵犯了你的权益，请通过仓库 Issues 联系维护者处理。
