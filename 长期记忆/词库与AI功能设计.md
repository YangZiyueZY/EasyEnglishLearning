# 词库拉取、自建词库与 AI 识图 — 实现契约

> 2026-12-17。所有新功能实现以此为准；用户已确认：词库 zip 进本项目 main；自建词库存服务端；AI 配置仅浏览器本地；支持 7 类提供商与自定义 OpenAI 兼容接口；自建词库完整管理。

## 1. 目标与范围

- 官方词库由服务端按用户选择从 GitHub 项目仓库 main 拉取并在服务端缓存；下载后所有用户共享词库数据。
- 自建词库存服务端账号下，完整 CRUD、导入/导出、释义异步补全；复用现有学习/复习/抗遗忘/PDF 流程。
- AI 配置、API Key、图片与模型请求只存在/发生在浏览器；后端不提供 AI 代理，不保存 Key，不记录 Key。
- 本轮还包含 AI 配置页、模型列表拉取、图片识图并勾选加入自建词库。

## 2. Manifest v2（data-engineer 负责）

- 路径：data/source-books/manifest.json；三本 zip 放在同目录并进入 main 分支（移除 .gitignore 中 data/source-books/*.zip 的排除，由 lead 处理）。
- 结构：
  - schemaVersion: 2
  - updatedAt: ISO
  - books: [{ slug, title, description, sourceBookId, sortOrder, version, zipUrl, sha256, fileSize, wordCount }]
- zipUrl 使用相对路径（如 data/source-books/xxx.zip）；服务端解析规则：绝对 http(s) 直接使用；否则若配置 WORD_BOOK_RAW_BASE 则拼接；否则相对 manifest URL 解析。
- manifest 默认地址见 config.wordbookManifestUrl；本地种子依然可读同目录 zip。
- importer 导出：readManifest() → v2 对象；readWordbookZip(path) → { words, skipped }；importWordbooks(db) 保持对 seed 的幂等导入，并把三本官方词库登记为 wordbook_catalog 的 ready 记录（status=ready、bank_id、version、sha256、file_size、word_count、downloaded_at、manifest_fetched_at）。现有导入测试需适配 v2。

## 3. 数据库（lead 已写入 schema.sql 与迁移）

- banks 新增：kind ('official'|'custom'，默认 official)、owner_user_id (REFERENCES users NULL)、version TEXT。
- words 新增：enrichment_status ('pending'|'done'|'failed'，默认 done)、enriched_at。
- 新表 wordbook_catalog：slug PK、title、description、source_book_id、sort_order、version、zip_url、sha256、file_size、word_count、status ('idle'|'downloading'|'ready'|'failed')、bank_id、last_error、downloaded_at、manifest_fetched_at、updated_at。
- 新表 app_meta(key PK,value)：缓存 manifest ETag / fetchedAt 等。
- 现有官方词库 slug 不变；现有 banks 迁移后 kind='official'，用户进度/当前词库不变。
- 官方词库访问：所有已登录用户可访问已下载（banks 中存在）的官方词库；未下载的通过 catalog 下载。
- 自建词库访问：只有 owner_user_id = 当前用户才能看到/使用；非 owner 返回 404。
- 自建词库 slug 使用 custom-<uuid>；不参与 manifest/catalog 的覆盖；kind='custom'；version=NULL。
- 删除用户/词库/词条时按现有 FK 级联；必须在事务中。
- 需要新建 services/bankAccess.ts 或等价 helper：assertAccessibleBank(db,userId,bankId) → bank 行；现有 /api/banks/:bankId/home、/api/sessions、/api/anti、/api/print、/api/settings 等都应使用。

## 4. 官方词库 API（backend-architect 负责）

- GET /api/wordbooks（需登录）
  返回 { manifest: { source:'remote'|'cache'|'local'|'none', fetchedAt, stale:boolean, error?:string|null }, catalog: CatalogBook[], customBanks: Bank[] }。
  CatalogBook：slug,title,description,sourceBookId,sortOrder,version,zipUrl,sha256,fileSize,wordCount,status,bankId,downloadedAt,lastError,updateAvailable(boolean),bankWordCount(actual|null)。
  catalog 按 sortOrder, slug 排序；customBanks 按 id 倒序（或 created_at 倒序）。
  manifest 缓存：优先使用缓存（TTL 见 config.wordbookManifestTtlMs）；超过 TTL 或 ?refresh=1 时拉取；带 ETag/If-None-Match；失败时降级为缓存（stale=true）并返回 error；没有任何缓存时返回 503 MANIFEST_UNAVAILABLE（或 source='none' 空目录，按实现约定）。
- POST /api/wordbooks/refresh：强制刷新 manifest（同样返回上方结构；失败时回退缓存）。
- POST /api/wordbooks/catalog/:slug/select：确保该官方词库已下载并导入；成功后把 currentBankId 设为对应 bank，返回 { bank, catalog }。不存在 slug → 404 WORD_BOOK_NOT_FOUND。
  下载流程：下载到临时文件 → 校验 fileSize/SHA-256 → 解压校验/读取 JSONL → 事务导入/更新 banks+words → 原子重命名到缓存路径 → catalog ready；失败时 catalog status=failed, last_error 设置，旧版本保持可用，返回 502 WORD_BOOK_DOWNLOAD_FAILED / WORD_BOOK_INVALID；manfest 不可用返回 503。
  并发：同一 slug 下载加进程内 single-flight 锁（第二个请求等待同一 Promise/或 409，但优先等待复用）；启动/失败时清理 stale downloading。
  缓存路径：config.wordbookCacheDir/<slug>/<version>/<zip 文件名>；临时文件 .part；成功后删除旧版本可选。
  版本变化：catalog.version != bank.version 时 updateAvailable=true；允许更新时在同一个 bank 内按 normalized upsert（保留 word id、保留进度；新词追加；源中删除的词不自动删）。不自动覆盖，只有 select 或后续显式更新才执行。
- 下载器应复用 importer 的 readWordbookZip / map 结果；下载 URL 解析见第 2 节。
- 其他：GET /api/auth/me 的 banks 改为可访问 banks（官方已下载 + 当前用户自建）；Bank 增加 kind、ownerUserId?、version?；PATCH /api/settings 的 currentBankId 只能设为可访问 bank；现有 banks/session/anti/print 路由统一做访问校验。

## 5. 自建词库 API（backend-architect 负责）

所有接口需登录；:id 为 banks.id 且 kind='custom' 且 owner 为当前用户，否则 404 CUSTOM_BANK_NOT_FOUND。

- POST /api/custom-banks { title, description? } → { bank }
  title 去空白后 1–80 字符；description ≤ 500；每用户最多 50 个；slug=custom-<uuid>；新增 bank + 空词表；不自动切换 currentBankId。
- GET /api/custom-banks/:id?q=&limit=&offset= → { bank, words: CustomWord[], total, filteredTotal, pendingEnrichment }
  q 可选（按 headword/normalized/meaningZh LIKE）；limit 默认 100，最大 500；words 按 rank,id；CustomWord 包含 id,headword,normalized,phoneticUs,phoneticUk,meaningZh,pos,enrichmentStatus,createdAt；pendingEnrichment 是该词库 pending 数。
- PATCH /api/custom-banks/:id { title?, description? } → { bank }
- DELETE /api/custom-banks/:id → { ok:true, currentBankId }
  若该 bank 有 active 的 study_sessions（learn/review/anti）→ 409 BANK_HAS_ACTIVE_SESSION；若它是 currentBankId，切换到第一个可访问的其他 bank（官方优先，其次自建）或 null；级联删除。
- POST /api/custom-banks/:id/words { words: Array<string | WordInput> } → { added, skipped, invalid: Array<{value,reason}>, pendingEnrichment }
  WordInput: { headword, meaningZh?, phoneticUs?, phoneticUk?, pos?, definitions?, examples? }；批量最多 2000；用 @easily/shared 的 normalizeHeadword / isValidHeadword；批量内与库内 normalized 去重；单词库上限 20000 → 422 CUSTOM_BANK_WORD_LIMIT；用户提供 meaningZh 时 enrichment_status='done' 且写 definitions_json（若未提供则可由 meaningZh 构造基础定义），否则 'pending' 并加入补全队列；rank 递增；invalid 不计入 added/skipped；返回后前端刷新。
- PATCH /api/custom-banks/:id/words/:wordId { headword?, meaningZh?, phoneticUs?, phoneticUk?, pos? } → { word }
  校验归属；headword 改拼写时重算 normalized 并检查本库唯一（冲突 409 DUPLICATE_WORD）；提供 meaningZh 时 enrichment_status='done'；保留 word id/进度。
- DELETE /api/custom-banks/:id/words/:wordId → { ok:true }（所属 bank 有 active session → 409 BANK_HAS_ACTIVE_SESSION）
- POST /api/custom-banks/:id/words/batch-delete { wordIds: number[] } → { deleted }（最多 2000；同上 active session 限制）
- POST /api/custom-banks/:id/import { format:'json'|'csv'|'text', content:string } → 同 add 结果 + { total }
  限制 content ≤ 2MB、解析后最多 2000 词；JSON 支持 {title?,description?,words:[...]} 或数组（字符串/对象）；CSV 表头 headword,phoneticUs,phoneticUk,pos,meaningZh（支持带引号/换行）；text 用 parseWordInputText。导入只合并进该自建词库；重复跳过。
- GET /api/custom-banks/:id/export?format=json|csv → 文件下载
  JSON: { schemaVersion:1,title,description,exportedAt,words:[{headword,phoneticUs,phoneticUk,pos,meaningZh}] }；CSV: UTF-8 BOM，列 headword,phoneticUs,phoneticUk,pos,meaningZh；Content-Disposition attachment；文件名为 wordbook-<id>.json/csv。
- POST /api/custom-banks/:id/enrich → { queued }：把 pending/failed 重新入队。
- 错误码新增：WORD_BOOK_NOT_FOUND(404)、WORD_BOOK_DOWNLOAD_FAILED(502)、WORD_BOOK_INVALID(502)、MANIFEST_UNAVAILABLE(503)、CUSTOM_BANK_NOT_FOUND(404)、CUSTOM_BANK_LIMIT(422)、CUSTOM_BANK_WORD_LIMIT(422)、BANK_HAS_ACTIVE_SESSION(409)、DUPLICATE_WORD(409)、IMPORT_INVALID(400)、IMPORT_TOO_LARGE(413 或 422)。沿用 AppError/errorBody。
- 注意 Fastify bodyLimit：/custom-banks/:id/import 与 words 批量请求需要允许至少 4MB（在路由级或全局设置，注意不要破坏现有测试）。

### 5.1 释义补全
- services/enrichment.ts：新增词/导入后后台队列补全（不阻塞响应）；并发 ≤3；每个词 lookupDictionary（现有服务，auto/us）→ 写 phonetic_us/uk、meaning_zh（definitions zh 用「；」连接或首条）、pos、definitions_json、examples_json；成功 enrichment_status='done'、enriched_at=now；全部失败/无定义 → 'failed'。已有 meaningZh 的跳过。
- 服务启动时重新入队 pending 词；提供重试接口。测试可注入/替换 lookup 或使用本地词库词条，避免真实外网依赖。
- 队列异常不得使服务崩溃。

## 6. 前端（frontend-wordbooks 负责基础页面，frontend-ai 负责 ai 模块）

路由新增：/wordbooks（词库中心）、/wordbooks/:id（自建词库管理）、/wordbooks/ai（AI 配置）。导航第 4 项"词库"。
- Bank 类型增加 kind；Bootstrap.banks 仅可访问词库；API 客户端新增 wordbook/custom bank 方法。
- /wordbooks：官方目录（manifest 来源/错误/刷新；每本状态、词数、版本、下载/重试/设为当前）；我的自建词库（新建/导入/管理）；AI 设置入口与本地配置摘要。
- /wordbooks/:id：信息编辑、删除、设为当前、文本加词（parseWordInputText 预览）、图片识别加词（ImageExtractDialog）、词表搜索/分页/编辑/删除/批量删除、导入、导出 JSON/CSV；显示释义补全状态与重试。
- /wordbooks/ai：见第 7 节。
- 右上角词库切换继续只列已可用 banks（已下载官方 + 自建）。
- 移动端底部 4 列导航；样式遵守 UI设计规范；新页面加入 refine.css 或独立 CSS（由 frontend-wordbooks 负责，避免与 frontend-ai 的 ai.css 冲突）。
- 所有错误展示中文；下载/生成中要有 loading/disabled 状态。

## 7. AI 模块（frontend-ai 负责）

- 仅前端：apps/web/src/ai/**、apps/web/src/pages/AiSettingsPage.tsx、apps/web/src/components/ImageExtractDialog.tsx（或等价组件）、apps/web/src/styles/ai.css。不得调用本项目 AI 相关 API；不得把 Key/图片发送到本项目后端。
- localStorage key：ee.ai.config.v1；结构 { activeProvider, profiles: { [providerId]: { apiKey, baseUrl?, model?, models?, modelsFetchedAt? } } }。读取时容错/迁移；提供清除按钮；Key 密码框显示/隐藏。
- 支持提供商：openai、anthropic、gemini、deepseek、qwen（DashScope）、zhipu、custom（OpenAI 兼容）。每个 provider 定义名称、默认 baseUrl、模型列表端点/请求、视觉请求、认证与 headers、候选模型（对模型列表不可用的 provider）。
- 模型拉取：选择 provider 且已有 API key 时自动拉取；支持刷新按钮；加载/失败/空状态；失败时允许手动输入模型并展示内置候选（DashScope/GLM 等）；自定义接口请求 {baseURL}/models。模型选择/手动输入都可保存。不要显示 API key 到任何错误/日志。
- 识图：文件/拍照（accept=image/*、capture=environment）→ 浏览器压缩（长边 ≤1600，JPEG）→ 直接调用所选 provider 的视觉接口 → 解析 JSON 单词数组 → 去重/过滤（复用 @easily/shared 的校验或同等规则）→ 弹窗展示可勾选列表（已存在词库的词置灰/跳过）→ 返回选中词给父组件；图片仅在内存，不持久化。
- CORS：官方直连；custom base URL 允许 localhost 等本机代理；遇到 fetch TypeError/CORS 时给出明确中文提示和"在 AI 配置中使用自定义 Base URL 指向本机代理"的建议；不回落本项目后端。
- 导出可在自定义词库页面使用的 ImageExtractDialog：props 至少 { open, bankId?, existingWords?: string[], onClose, onAddWords: (words:string[])=>Promise<void>|void }，内部读取本地 AI 配置、完成识图与勾选；父组件负责调用服务端加入词库并刷新。
- AiSettingsPage 支持 7 个 provider、API Key、Base URL（自定义必填，其他可选高级覆盖）、模型列表、保存/清除、连接错误展示。

## 8. 约束与验收

- 不破坏现有学习/抗遗忘/PDF 功能与现有用户数据；现有 3 本词库的用户进度保持。
- 后端测试：manifest 解析、校验/下载失败、缓存回退、事务、并发、catalog select、访问控制、自建 CRUD、权限、限制、导入导出、补全；不得依赖真实外网（本地 HTTP fixture 或注入 fetch）。 
- 前端测试：wordInput/csv 解析、AI config 存储、provider 请求与响应解析（mock fetch）、CORS 提示；e2e 覆盖词库中心、自建词库文本加词、导出、AI 配置保存在 localStorage 且不发送到本项目 API、图片识图用自定义 mock base URL。
- 构建：web typecheck/build、api typecheck/tests、shared tests；check plain formatting.
- 不要提交/推送；不要编辑用户数据或删除现有 bank。Lead 负责最终集成、迁移验证、README/长期记忆/推送。

## 9. 实现结果与偏差（2026-12-17）

- 已按本契约实现；三本 zip 进入 main；官方 catalog 与自建词库接口、前端页面、AI 本地模块与测试均已落地。
- 偏差/实现取舍：
  - 文本解析按换行/逗号/分号/空白拆成单个英文词；整句会被拆成单词，不保留多词短语；UI 文案已按此调整。
  - 官方 manifest 的 `zipUrl` 使用仓库根相对路径（data/source-books/…）；解析器同时兼容 manifest 目录相对路径（测试/其他 manifest），避免重复目录。
  - 当前网络 Node fetch 访问 raw.githubusercontent.com 会 TLS 重置；已加 curl 传输层回退（仅网络错误时），失败测试语义保持缓存/本地回退。
  - 自建词库接口采用路由级 bodyLimit 8MB（全局仍 1MB）；导入仍限制 2MB/2000 词。
  - AI 提供商最终未包含 Moonshot Kimi / OpenRouter；支持 OpenAI、Anthropic、Gemini、DeepSeek、DashScope、智谱 GLM、自定义 OpenAI 兼容。
  - 自建词库删除采用硬删除并阻止 active session；当前词库被删自动切到第一个可访问词库或 null。
  - 图片识图弹窗支持 bankId 可选 prop；与 CustomWordbankPage 的 `existingWords` 集成。
- 验证：typecheck/build 通过；shared 56、web 63、API 141（PDF 偶发）、e2e 3；真实远端下载（全新 DB、无本地 zip）与 mock AI 图片识图验收通过。


## 10. 官方目录扩充（2026-12-18）

- 官方目录不再仅 3 本：纳入 kajweb/dict 全部 81 本，zip 全部随 main 分发；仅 3 本 `preload: true` 由 seed 预置，其余 78 本初始不下载、列在词库中心。
- manifest v2 新增可选 `preload?: boolean`；若任一 book 带 preload 字段，importWordbooks 只导入 preload=true（否则保持旧行为导入全部）。数据库 catalog 不存 preload，仅同步全部清单用于列表。
- 搜索/筛选在前端本地过滤（标题/简介/slug/sourceBookId + 已下载/未下载），服务端接口不变。

