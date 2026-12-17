# 数据源 / API 契约

> 版本：v1（2026-12-16）。前后端以本文件为准；变更必须同步更新本文件与 apps/web/src/api/types.ts。所有路径以 /api 开头。

## 0. 通用约定

- 认证：登录后下发 ee_session Cookie（HttpOnly、SameSite=Lax、30 天）；前端所有请求带 credentials: 'include'。
- 所有非 GET 请求必须带请求头 X-Requested-With: easily-english（CSRF 防护），否则返回 403 CSRF_HEADER_MISSING。
- 错误统一返回：{ "error": { "code": "STRING_CODE", "message": "中文提示", "details"?: any } }，HTTP 状态为 4xx/5xx。
- 未登录返回 401 UNAUTHENTICATED。
- 日期：自然日一律为账号时区（默认 Asia/Shanghai）的 YYYY-MM-DD；时间戳为 ISO 字符串。
- JSON 字段 camelCase；数据库字段 snake_case。
- GET /api/sessions/:id 必须返回 Cache-Control: no-store。

## 1. 类型

```ts
type SourceChoice = 'auto' | 'iciba' | 'baidu' | 'youdao';
type Accent = 'us' | 'uk';
type Theme = 'light' | 'dark';
type ErrorCode = string;

interface User { id: number; username: string; timezone: string; }
interface Settings { currentBankId: number | null; audioSource: SourceChoice; explainSource: SourceChoice; accent: Accent; theme: Theme; }
interface Bank { id: number; slug: string; title: string; description: string; wordCount: number; }

interface Word { id: number; headword: string; phoneticUs: string | null; phoneticUk: string | null; meaningZh: string; pos: string | null; }
interface ScreeningItem extends Word { decision: 'known' | 'unknown' | null; }
interface ScreeningStats { known: number; unknown: number; limit: 45; remainingUnseen: number; canUndo: boolean; lastStepNo: number | null; }
interface SessionWord extends Word {
  heard: boolean; answer: 'known' | 'forgot' | null; answeredAt: string | null;
  source: 'screened_unknown' | 'today' | 'weighted' | 'due'; groupNo: number | null; position: number; weight: number | null;
}
interface SessionReport {
  kind: 'learn_test' | 'review' | 'anti';
  total: number; known: number; forgotten: number;
  accuracy: number | null;                 // 0..1，仅 anti；其他为 null
  forgottenWords: Array<{ id: number; headword: string; meaningZh: string }>;
  sessionTotal: number | null;             // anti 本场作答数
  sessionKnown: number | null;             // anti 本场答对数
  remainingDue: number | null;             // anti 完成后当天仍剩余的到期词数
  completedAt: string;
}
interface SessionSnapshot {
  id: number; bankId: number; bankTitle: string;
  kind: 'learn' | 'review' | 'anti';
  phase: 'screening' | 'recognizing' | 'testing' | 'reviewing' | 'anti_answering' | 'completed';
  status: 'active' | 'completed' | 'abandoned';
  localDate: string; revision: number; createdAt: string; updatedAt: string;
  screening: { items: ScreeningItem[]; stats: ScreeningStats } | null;
  words: SessionWord[];                     // 筛词阶段为 []；其余阶段为当前会话全部词
  groups: Array<{ groupNo: number; wordIds: number[] }>; // 仅 recognizing 非空
  stats: { total: number; answered: number; known: number; forgotten: number } | null;
  report: SessionReport | null;
}
interface ActiveSessionRef { id: number; phase: string; }
interface AntiToday { localDate: string; status: 'none' | 'available' | 'in_progress' | 'done'; dueCount: number; overdueCount: number; activeSessionId: number | null; todayReport: SessionReport | null; }
interface CalendarDay { date: string; dueCount: number; doneCount: number; pendingCount: number; answeredCount: number; lateCount: number; state: 'none' | 'planned' | 'done' | 'today' | 'overdue' | 'makeup'; }
interface HomeData {
  bank: Bank;
  stats: { total: number; known: number; toLearn: number; learning: number; learned: number; unseen: number; inLearning: number; learnedTotal: number; remaining: number; todayLearned: number; };
  activeSessions: { learn: ActiveSessionRef | null; review: ActiveSessionRef | null; anti: ActiveSessionRef | null; };
  reviewPool: { mCount: number; pCount: number; total: number; };
  anti: AntiToday; today: string;
}
```

统计口径：inLearning = learning + learned；learnedTotal = known + inLearning；remaining = unseen + toLearn；total = known + toLearn + learning + learned + unseen。
unseen 为无 user_words 行的单词数；toLearn 为本轮筛出但尚未听音的词。
reviewPool.mCount = 今天首次听音且已首测（learned）的词数；pCount = 更早进入正在学习（learning 或 learned）的词数；total = mCount + pCount。

## 2. 认证与设置

| 方法 | 路径 | 请求 | 成功响应 |
|---|---|---|---|
| POST | /api/auth/register | {username, password, inviteCode?} | 200 {user, settings, banks}，同时 set-cookie |
| POST | /api/auth/login | {username, password} | 200 {user, settings, banks}，同时 set-cookie |
| POST | /api/auth/logout | — | 204 |
| GET | /api/auth/me | — | 200 {user, settings, banks}；未登录 401 |
| PATCH | /api/settings | Settings 的任意子集 | 200 {settings} |

- 用户名 3–32 个字符（字母/数字/下划线/中文），密码至少 8 位；密码用 scrypt 哈希（node:crypto，随机盐）。
- 关闭公开注册：ALLOW_REGISTRATION=false 时拒绝新注册；数据库中还没有任何用户时仍允许注册首个用户。INVITE_CODE 非空时注册必须带匹配的 inviteCode。
- 首个注册用户自动生成默认 user_settings（当前词库为排序第一的词库）。设置变更只允许合法枚举值，currentBankId 必须存在。
- Cookie 为 HttpOnly、SameSite=Lax、Path=/、30 天；登出删除会话记录并清 Cookie。

## 3. 首页与统计

### GET /api/banks/:bankId/home → HomeData
- 前缀 /api；只能读取已登录用户自己的数据；bankId 不存在 → 404。
- 读取前惰性清理：该用户该词库中 kind='anti' 且 status='active' 且 local_date != 今天的会话 → status='abandoned'（不出报告；已答记录保持）。
- activeSessions 只包含 status='active' 的会话（learn/review/anti；anti 为今天的活动会话）。
- todayLearned = 该词库 learned_on=今天 且状态为 learning 或 learned 的词数。
- anti.overdueCount = 当前去重到期池中 due_on < 今天 的词数（按词去重）。
- anti.status：有今天 active anti → in_progress；否则 dueCount>0 → available；否则当天有 anti_day_answers → done；否则 none。
- anti.todayReport：当天有作答时存在，按当天累计口径生成；否则 null。

### GET /api/anti/today?bankId= → AntiToday
- 与 HomeData.anti 同源；先执行惰性清理。

### GET /api/anti/calendar?bankId=&from=YYYY-MM-DD&to=YYYY-MM-DD → { today, from, to, days: CalendarDay[] }
- 范围最多 62 天；按日期升序返回范围内每一天（包含无任务的日期）。
- dueCount：该日到期的去重词数（按 word 去重）。doneCount：due_on 为该日的 occurrence 中 status='done' 的数量；pendingCount = dueCount - doneCount。
- answeredCount：当天 anti_day_answers 的去重词数（可能包含补做的旧到期任务）。lateCount：due_on 为该日、已 done 且 resolved_on > due_on 的数量。
- state：无到期无作答 → none；未来有到期 → planned；今天有未完成 → today；过去有未完成 → overdue；已全部完成且 lateCount>0 → makeup；已全部完成 → done。未来有到期但无待办仍为 planned。

## 4. 会话

### POST /api/sessions  body { kind: 'learn' | 'review' | 'anti', bankId: number } → { sessionId: number; created: boolean }

learn：
- 已有 active learn 会话 → 返回该会话（created:false）。
- 否则如果没有 unseen 词 → 409 NO_UNSEEN_WORDS；否则创建 phase='screening'、localDate=今天，created:true。

review：
- 同一词库存在 active learn 会话 → 409 LEARN_FLOW_INCOMPLETE（不管是否有 active review）。
- 已有 active review 会话 → 返回该会话（created:false），不做抽样。
- 计算 M（learned_on=今天且 learned）和 P（learned_on<今天且 learning/learned）。若 |M|+|P| = 0 → 409 EMPTY_REVIEW_POOL。
- 若 |M|+|P| <= 120：取全部 M+P。否则取全部 M；若 |M| >= 120 不再抽 P，否则从 P 中加权无放回抽 120-|M| 个；权重 min(max(1, 天数差), 120)。
- 创建 phase='reviewing' 会话；session_words 逐词写入 source（today / weighted）与 weight（无权重为 null）；created:true。

anti：
- 先惰性清理该词库旧的 active anti 会话（local_date != 今天 → abandoned）。
- 已有今天 active anti → 返回（created:false）。
- 否则计算到期词：user_words.status='learned' 且存在 anti_occurrences.status='pending' AND due_on <= 今天 的词，按 word 去重。为空 → 409 NO_DUE_WORDS。
- 创建 phase='anti_answering'、localDate=今天；session_words 写入这些词（source='due'，weight=null）；队列在创建时冻结。

### GET /api/sessions/:id → SessionSnapshot
- 仅会话所有者可读；否则 404。
- 若为 active anti 且 localDate != 今天：标记 abandoned → 409 SESSION_EXPIRED（前端回到抗遗忘首页）。
- 若为 active review 且 localDate = 今天：先把今天 learned 且不在会话中的词补入（source='today'，position 递增，未作答）。已有作答与已抽词不变；若 revision 变化返回最新快照。
- screening 阶段：screening.items 包含（a）该词库当前没有 user_words 行的词（decision=null），以及（b）本会话有活跃筛词步骤的词（decision=known/unknown）；按 word.rank 排序。已认识但不在本会话的词不出现。screening.stats 见下。
- screening 阶段 words=[]；其余进行中阶段返回该会话的全部 session_words 与 groups（recognizing 以 groupNo 分组、组内按 position 排序）。stats 由 session_words 计算（筛词阶段为 null）。completed 阶段返回同一个会话的词与 report。

### 筛词

POST /api/sessions/:id/screen  body { wordId: number, decision: 'known' | 'unknown' } → { step: { stepNo, wordId, decision }, stats: ScreeningStats }
- 仅 active 且 phase='screening'；否则 409 INVALID_PHASE。
- 词必须属于该词库；该词必须没有 user_words 行；同一词已有活跃步骤 → 409 ALREADY_DECIDED。
- 本会话活跃 unknown 数 >= 45 时，拒绝任何新判定（包括 known）→ 422 SCREENING_FULL。
- 插入 session_filter_steps（step_no = 当前最大 + 1），同时写 user_words：known → status='known'；unknown → status='to_learn'，first_queued_at=now。
- 不返回完整词表；前端本地更新对应 item 的 decision 与该 step。

POST /api/sessions/:id/screen/undo → { undoneStep: { stepNo, wordId, decision }, stats: ScreeningStats }
- 仅 active screening；撤销当前 undone_at IS NULL 中 step_no 最大的一步；没有可撤销步骤 → 409 NOTHING_TO_UNDO。
- 更新 undone_at=now；删除该词对应的 user_words 行（回到 unseen）。撤销后 unknown<45 自动解锁。
- 仅能撤销最新活跃一步；并发请求后到者不可撤销旧步骤。

ScreeningStats：known=当前活跃 known 步骤数；unknown=当前活跃 unknown 步骤数；limit=45；remainingUnseen=词库中没有 user_words 行的词数（当前 to_learn 不计入，因为已有判定）；canUndo=存在活跃步骤；lastStepNo=最新活跃步骤号或 null。

### 识词 / 听音 / 测试

POST /api/sessions/:id/start-recognize → SessionSnapshot
- 仅 active screening；取当前活跃 unknown 步骤，按 step_no 升序；为空 → 409 NOTHING_TO_LEARN。
- 按 step 顺序每 5 词一组写入 session_words（source='screened_unknown'，group_no 从 0，position 在组内 0..4，heard_at=null）；组内显示顺序由前端每次随机，不落库。
- 更新 phase='recognizing'；返回快照。重复调用（已 recognizing）不重新分组，返回当前快照。

POST /api/sessions/:id/heard  body { wordId } → { wordId, heard: true, learnedOn: 'YYYY-MM-DD' | null }
- 仅 active recognizing；word 必须在会话中；否则 404/409。
- 若 heard_at 已有 → 幂等返回已有 learned_on。
- 否则设置 heard_at=now；user_words（应为 to_learn）→ status='learning'，first_heard_at=now，learned_on=账号时区今天，learned_at=NULL。
- 播放失败不得调用该接口；前端只在音频真正开始播放后调用。

POST /api/sessions/:id/start-test → SessionSnapshot
- 仅 active recognizing；如果存在 heard_at IS NULL 的会话词 → 422 NOT_ALL_HEARD，details.missingWordIds。
- 更新 phase='testing'，返回快照；重复调用幂等返回当前状态。

POST /api/sessions/:id/answer  body { wordId: number, result: 'known' | 'forgot' } → { accepted: boolean, item: { wordId, result, answeredAt }, stats }
- 仅 active 且 phase ∈ {testing, reviewing, anti_answering}；否则 409 INVALID_PHASE。word 必须属于该会话，否则 404 WORD_NOT_IN_SESSION。
- 若该词已有答案：不改写；返回 accepted:false 与已有 item（另一设备权威结果）。
- 若作答成功：写 result / answered_at=now / answered_on=今天；accepted:true。
- anti_answering：若会话 localDate != 今天 → 409 SESSION_EXPIRED。成功时在同一事务中：关闭该词所有 pending 且 due_on <= 会话.localDate 的 occurrences（status='done'、result=本次结果、resolved_at=now、resolved_on=会话.localDate、resolved_session_id=会话 id）；未来 occurrence 不变；upsert anti_day_answers；若 cycle 的 6 条 occurrence 全部 done，写 cycle.completed_at=now（若之前为 null）。
- stats：total / answered / known / forgotten。
- 首次写入生效；同一词重复请求不覆盖答案，不重复关闭 occurrence。

POST /api/sessions/:id/complete → { report: SessionReport }
- 仅 active 会话；completed 重复调用可返回 summary 中冻结的 report（幂等）。
- testing：全部 session_words 已作答，否则 422 NOT_ALL_ANSWERED（details.missingWordIds）。对每个词（同一事务）：user_words → status='learned'，learned_at=now（learned_on 为空则补今天）；若无 anti_cycle 则建 anti_cycle(base_on=learned_on) 和 6 条 occurrences（due_on=base_on+[1,2,4,7,15,21] 天，pending）；会话 → completed、completed_at=now、phase='completed'，summary_json 存 report（kind='learn_test'；accuracy/sessionTotal/sessionKnown/remainingDue 为 null）。测试中答错的词也进入 learned 并生成排期。
- reviewing：若 localDate = 今天，先执行当日补题（把 status='learned' AND learned_on=今天 且不在会话中的词追加进 session_words，source='today'，未作答）；仍有未作答 → 422 NOT_ALL_ANSWERED；全部作答 → 会话 completed，summary_json 存 report（kind='review'）。不生成新排期、不修改 occurrences。
- anti_answering：若 localDate != 今天 → 409 SESSION_EXPIRED；未全部作答 → 422 NOT_ALL_ANSWERED。D=anti_day_answers 当天该词库去重词数；correct=当天 result='known' 去重词数；forgotten=D-correct；accuracy=D>0?correct/D:0；forgottenWords=当天 result='forgot' 的词（按词去重）；remainingDue=当前 pending 且 due_on<=今天 的去重词数。会话 completed；summary_json 存 report（kind='anti'；total=D，known=correct，forgotten，accuracy，forgottenWords，sessionTotal=本场总数，sessionKnown=本场 known 数，remainingDue）。
- 任何 complete 失败不得产生部分写入（SQLite 事务）。

## 5. 字典与发音（数据模块提供，路由由后端调用）

### GET /api/dictionary/lookup?word=apple&source=auto&accent=us
- source 省略时使用用户 explainSource；accent 省略时使用用户设置。
- 返回 DictionaryResult：{ word, phonetic, phoneticUs, phoneticUk, definitions:[{pos?,zh,en?}], examples:[{en,zh?}], source:'iciba'|'baidu'|'youdao'|'local', requestedSource, fallback:boolean, fetchedAt }。
- 失败时不要 5xx：始终至少返回本地词库数据（source='local'）；连本地也没有 → 404 WORD_NOT_FOUND。
- 所选源优先；失败依次尝试其它在线源；最终本地词库。auto 的释义顺序：iciba → baidu → youdao → local。结果写 dictionary_cache，TTL 24h；异常不缓存；外部请求超时 ≤6 秒。

### GET /api/dictionary/audio?word=apple&source=auto&accent=us
- 成功：返回音频字节流与 Content-Type（如 audio/mpeg），可设置短缓存头，不返回 JSON 包装。
- 失败：404 { error: { code: 'AUDIO_UNAVAILABLE', message } }；前端回退浏览器 speechSynthesis。
- 顺序：所选源优先；失败依次其它在线源；最终 404。已实测：有道 dictvoice、百度 gettts；爱词霸从词条页提取音频 URL。
- 服务端抓取与缓存（data/cache/audio），不允许浏览器直连第三方；单次超时 ≤6 秒。

## 6. 打印与 PDF

### GET /api/print/daily?bankId=&date=YYYY-MM-DD → { bank: Bank, date, count, words: Array<{ id, headword, phoneticUs, phoneticUk, meaningZh, pos }> }
- 取 user_words.learned_on = date 且状态为 learning 或 learned 的词；按 first_heard_at 升序、word id 升序。只返回当前用户数据。

### GET /api/print/pdf?bankId=&date=&ipa=1|0 → PDF 二进制
- 成功：Content-Type application/pdf，Content-Disposition attachment; filename="words-YYYY-MM-DD.pdf"。
- 无词 409 NO_WORDS_TO_PRINT；Chromium 不可用或渲染失败 503 PDF_UNAVAILABLE（前端降级为打印预览 + 浏览器打印）。
- 页面：A4 纵向；每行 3 组、每组 5 行双列表格（英文 | 中文），每页最多 8 行 = 24 组 = 120 词；可选音标内联英文；组不拆页；纯黑白/墨线；页眉词库/日期/页码 + 页脚页码。字体嵌入：英文 Saira 或 Noto Sans，中文 Noto Sans CJK SC，音标 Noto Sans/DejaVu Sans（覆盖 IPA）。

## 7. 服务接口（后端调用 / 数据模块实现）

```ts
// apps/api/src/providers/dictionary.ts
export async function lookupDictionary(db: DB, word: string, source: SourceChoice, accent: Accent): Promise<DictionaryResult>;
export async function fetchAudio(db: DB, word: string, source: SourceChoice, accent: Accent): Promise<{ data: Buffer; contentType: string; source: 'youdao'|'baidu'|'iciba' } | null>;

// apps/api/src/pdf/render.ts
export async function renderDailyPdf(input: { bankTitle: string; date: string; includeIpa: boolean; words: Array<{ headword: string; phoneticUs: string | null; phoneticUk: string | null; meaningZh: string; pos: string | null }>; }): Promise<Buffer>;

// apps/api/src/importer/wordbooks.ts
export function importWordbooks(db: DB): { banks: number; words: number; perBank: Array<{ slug: string; inserted: number; skipped: number }> };
```

## 8. 错误码清单

UNAUTHENTICATED(401), FORBIDDEN(403), CSRF_HEADER_MISSING(403), REGISTRATION_CLOSED(403), INVITE_CODE_INVALID(403), INVALID_CREDENTIALS(401), VALIDATION_ERROR(400), NOT_FOUND(404), NO_UNSEEN_WORDS(409), LEARN_FLOW_INCOMPLETE(409), EMPTY_REVIEW_POOL(409), NO_DUE_WORDS(409), SESSION_EXPIRED(409), INVALID_PHASE(409), ALREADY_DECIDED(409), NOTHING_TO_UNDO(409), NOTHING_TO_LEARN(409), NOT_ALL_ANSWERED(422), NOT_ALL_HEARD(422), SCREENING_FULL(422), WORD_NOT_IN_SESSION(404), WORD_NOT_FOUND(404), AUDIO_UNAVAILABLE(404), NO_WORDS_TO_PRINT(409), PDF_UNAVAILABLE(503), INTERNAL_ERROR(500).

## 9. 实现位置

- 前端 API 客户端：apps/web/src/api/client.ts；类型：apps/web/src/api/types.ts（lead 维护，与本节一致）。
- 后端入口：apps/api/src/index.ts / app.ts（backend-architect 实现）。
- 数据库 schema：apps/api/src/db/schema.sql（lead 维护）；连接：src/db/client.ts。
- 数据模块：src/providers/dictionary.ts、src/pdf/render.ts、src/importer/{wordbooks,cli}.ts、src/db/seed.ts（data-engineer 实现）。
- 领域纯函数：packages/shared/src/domain/*（flow-analyst 实现）。
- 静态前端：apps/web/src（lead 实现；ui-lead 提供视觉/样式支持）。
- 生产模式下如果 apps/web/dist 存在，API 应托管它（SPA fallback）；开发模式由 Vite proxy /api → http://127.0.0.1:3101。

## 10. 实现与验证状态（2026-12-16）

- 后端实现与契约一致，验收通过：pnpm --filter @easily/api typecheck；pnpm --filter @easily/api test（12 files / 86 tests）。
- 前端 API 客户端（apps/web/src/api/client.ts）已按契约实现；真实浏览器验收通过（学习/复习/抗遗忘/个人主页/PDF）。
- 补充实现细节（不改变契约）：
  - GET /api/auth/me 未登录返回 401（前端登录页首屏会探测一次，属预期）。
  - 会话读取接口返回 Cache-Control: no-store；前端 6 秒轮询 + 窗口聚焦/可见性变化刷新。
  - PDF 路由调用 apps/api/src/pdf/render.ts 的 renderDailyPdf；服务端启动后后台预热 Chromium，并复用同一个浏览器页面（warmUpPdf/closePdfBrowser）。冷启动较慢，预热后首次约 7s、后续约 1-2s。
  - 字典适配器自动顺序：lookup = iciba → baidu → youdao → local；audio = youdao → baidu → iciba。显式源优先，失败回退其它在线源；最终兜底本地词库 / 浏览器 TTS。
  - 撤销接口不接受 expectedStepNo；服务端原子撤销当时最新活跃步（前端串行操作，无影响）。
  - 数据模块：词库实际入库 3665 / 3665 / 2340（源 3668 / 3668 / 2340，按 normalized 去重），详见 词库与发音配置。
- 测试：packages/shared 52 测试；apps/api 86 测试；Playwright e2e 2 条（e2e/learning.spec.ts、e2e/print.spec.ts）。

## 11. 词库、自建词库与 AI（2026-12-17 新增）

- 官方词库（需登录）：`GET /api/wordbooks` → `{ manifest, catalog, customBanks }`；`POST /api/wordbooks/refresh`；`POST /api/wordbooks/catalog/:slug/select`（下载/校验/导入/缓存后设为当前词库）。详见 [词库与AI功能设计](./词库与AI功能设计.md)。
- `Bank` 增加 `kind: 'official'|'custom'`、`ownerUserId`、`version`；`/api/auth/me`、bootstrap 只返回可访问词库（官方已下载 + 当前用户自建）；`PATCH /api/settings` 的 currentBankId 必须是可访问 bank（否则 404 BANK_NOT_FOUND）；home/anti/print/session 路由统一访问校验。
- 自建词库：`POST /api/custom-banks`；`GET/PATCH/DELETE /api/custom-banks/:id`；`POST /api/custom-banks/:id/words`；`PATCH/DELETE /api/custom-banks/:id/words/:wordId`；`POST /api/custom-banks/:id/words/batch-delete`；`POST /api/custom-banks/:id/import`；`GET /api/custom-banks/:id/export?format=json|csv`；`POST /api/custom-banks/:id/enrich`。仅 owner 可访问，非 owner 返回 404 CUSTOM_BANK_NOT_FOUND。
- 新错误码：BANK_NOT_FOUND(404)、WORD_BOOK_NOT_FOUND(404)、WORD_BOOK_DOWNLOAD_FAILED(502)、WORD_BOOK_INVALID(502)、MANIFEST_UNAVAILABLE(503)、WORD_BOOK_IN_PROGRESS(409，保留)、CUSTOM_BANK_NOT_FOUND(404)、CUSTOM_BANK_LIMIT(422)、CUSTOM_BANK_WORD_LIMIT(422)、BANK_HAS_ACTIVE_SESSION(409)、DUPLICATE_WORD(409)、IMPORT_INVALID(400)、IMPORT_TOO_LARGE(413)。
- AI：**没有后端接口**。前端 `apps/web/src/ai/**` 直接请求 7 类提供商（OpenAI/Anthropic/Gemini/DeepSeek/DashScope/智谱/自定义 OpenAI 兼容）；配置在 localStorage `ee.ai.config.v1`，Key 不进服务端。
- 验证状态：API 141 测试（PDF 偶发需单独重跑）、web 63 测试、shared 56、e2e 3；真实远端下载与 mock AI 图片识图验收见开发进度。


### 2026-12-18 官方目录扩充
- GET /api/wordbooks 的 catalog 从 3 本扩为 81 本（仍为 manifest 全部条目）；3 本初始状态 ready，其余 78 本 idle。接口字段不变。
- manifest 条目新增可选 `preload` 字段（布尔，仅本地 seed 使用；API 不返回该字段）。

