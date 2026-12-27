import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../../api/client";
import type {
  AdminProgressBank,
  AdminProgressCandidatesResponse,
  AdminProgressWord,
  AdminUserProgressResponse,
  ProgressStatusFilter,
  ProgressWordStatus,
} from "../../api/types";
import { Glyph } from "../../components/Glyph";
import { Modal } from "../../components/Modal";
import { SelectMenu } from "../../components/SelectMenu";
import { useToast } from "../../components/Toast";
import { errorMessage, formatDateTime } from "../../components/wordbooks/utils";
import "../../styles/admin-progress.css";

const STATUS_FILTER_OPTIONS = [
  { value: "", label: "全部状态" },
  { value: "known", label: "已认识" },
  { value: "to_learn", label: "待学" },
  { value: "learning", label: "在学" },
  { value: "learned", label: "已学会" },
];
const STATUS_LABEL: Record<ProgressWordStatus, string> = {
  known: "已认识",
  to_learn: "待学",
  learning: "在学",
  learned: "已学会",
};
const LIMIT_OPTIONS = [
  { value: "10", label: "10 条 / 页" },
  { value: "20", label: "20 条 / 页" },
  { value: "50", label: "50 条 / 页" },
];
const CANDIDATE_LIMIT = 10;

function bankKindLabel(kind: AdminProgressBank["kind"]): string {
  return kind === "official" ? "官方" : "自建";
}

function phoneticLabel(us: string | null, uk: string | null): string {
  const parts: string[] = [];
  if (us) parts.push(`美 ${us}`);
  if (uk) parts.push(`英 ${uk}`);
  return parts.join(" · ");
}

function displayDate(value: string | null): string {
  if (!value) return "—";
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : formatDateTime(value);
}

function wordLearnedDate(word: AdminProgressWord): string {
  if (word.learnedOn) return displayDate(word.learnedOn);
  return formatDateTime(word.learnedAt);
}

export function AdminUserProgressPage() {
  const params = useParams();
  const rawUserId = params.userId ?? "";
  const numericUserId = Number(rawUserId);
  const validUserId = /^\d+$/.test(rawUserId) && Number.isSafeInteger(numericUserId) && numericUserId > 0;

  if (!validUserId) {
    return (
      <div className="admin-page ap-page">
        <nav className="ap-topbar" aria-label="返回导航">
          <Link to="/admin/users" className="btn btn--ghost btn--sm ap-back">
            <Glyph name="arrow-left" size={15} /> 返回账号管理
          </Link>
        </nav>
        <div className="admin-empty" role="alert">
          <Glyph name="x" size={22} />
          <strong>用户编号无效</strong>
          <p>无法识别地址中的用户编号，请返回账号管理后重新进入该用户的学习进度。</p>
          <Link to="/admin/users" className="btn btn--primary btn--sm"><Glyph name="users" size={15} /> 返回账号管理</Link>
        </div>
      </div>
    );
  }

  return <AdminUserProgressView key={numericUserId} userId={numericUserId} />;
}

function AdminUserProgressView({ userId }: { userId: number }) {
  const toast = useToast();

  const [data, setData] = useState<AdminUserProgressResponse | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  const [bankId, setBankId] = useState("");
  const [status, setStatus] = useState<ProgressStatusFilter>("");
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(20);

  // 添加单词 Modal
  const [addOpen, setAddOpen] = useState(false);
  const [addBankId, setAddBankId] = useState("");
  const [addQInput, setAddQInput] = useState("");
  const [addQ, setAddQ] = useState("");
  const [addPage, setAddPage] = useState(1);
  const [addSelected, setAddSelected] = useState<number[]>([]);
  const [addCandidates, setAddCandidates] = useState<AdminProgressCandidatesResponse | null>(null);
  const [addCandidatesLoading, setAddCandidatesLoading] = useState(false);
  const [addCandidatesError, setAddCandidatesError] = useState<string | null>(null);
  const [addTick, setAddTick] = useState(0);
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);

  // 移出进度确认 Modal
  const [removeTarget, setRemoveTarget] = useState<AdminProgressWord | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setListLoading(true);
    api.adminGetUserProgress(userId, {
      bankId: bankId ? Number(bankId) : undefined,
      status: status || undefined,
      q: q || undefined,
      page,
      limit,
    }).then((res) => {
      if (cancelled) return;
      const last = Math.max(1, res.totalPages);
      if (res.page > last) {
        setPage(last);
        return;
      }
      setData(res);
      setError(null);
    }).catch((err) => {
      if (cancelled) return;
      setError(errorMessage(err, "加载学习进度失败"));
    }).finally(() => {
      if (!cancelled) setListLoading(false);
    });
    return () => { cancelled = true; };
  }, [userId, bankId, status, q, page, limit, tick]);

  useEffect(() => {
    if (!addOpen || !addBankId) return;
    let cancelled = false;
    setAddCandidates(null);
    setAddCandidatesLoading(true);
    setAddCandidatesError(null);
    api.adminGetProgressCandidates(userId, {
      bankId: Number(addBankId),
      q: addQ || undefined,
      page: addPage,
      limit: CANDIDATE_LIMIT,
    }).then((res) => {
      if (cancelled) return;
      const last = Math.max(1, res.totalPages);
      if (res.page > last) {
        setAddPage(last);
        return;
      }
      setAddCandidates(res);
    }).catch((err) => {
      if (cancelled) return;
      setAddCandidatesError(errorMessage(err, "加载候选词失败"));
    }).finally(() => {
      if (!cancelled) setAddCandidatesLoading(false);
    });
    return () => { cancelled = true; };
  }, [userId, addOpen, addBankId, addQ, addPage, addTick]);

  const bankOptions = useMemo(
    () => [
      { value: "", label: "全部词库" },
      ...(data?.banks ?? []).map((bank) => ({
        value: String(bank.id),
        label: `${bank.title} · ${bankKindLabel(bank.kind)} · 已记录 ${bank.tracked}/${bank.wordCount}`,
      })),
    ],
    [data?.banks],
  );
  const addBankOptions = useMemo(
    () => (data?.banks ?? []).map((bank) => ({
      value: String(bank.id),
      label: `${bank.title} · ${bankKindLabel(bank.kind)} · 共 ${bank.wordCount} 词`,
    })),
    [data?.banks],
  );
  const candidateWords = addCandidates?.words ?? [];
  const allPageSelected = candidateWords.length > 0 && candidateWords.every((word) => addSelected.includes(word.id));
  const somePageSelected = candidateWords.some((word) => addSelected.includes(word.id));

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = somePageSelected && !allPageSelected;
  }, [somePageSelected, allPageSelected]);

  function submitSearch(e: FormEvent) {
    e.preventDefault();
    const next = qInput.trim();
    setQInput(next);
    setQ(next);
    setPage(1);
    setTick((n) => n + 1);
  }

  function clearSearch() {
    setQInput("");
    setQ("");
    setPage(1);
  }

  function resetFilters() {
    setBankId("");
    setStatus("");
    setQInput("");
    setQ("");
    setPage(1);
  }

  function openAdd() {
    if (!data) return;
    const filteredBank = bankId ? data.banks.find((bank) => String(bank.id) === bankId) : undefined;
    const fallbackBank = data.banks.find((bank) => bank.kind === "official") ?? data.banks[0];
    const initialBank = filteredBank ?? fallbackBank;
    setAddBankId(initialBank ? String(initialBank.id) : "");
    setAddQInput("");
    setAddQ("");
    setAddPage(1);
    setAddSelected([]);
    setAddError(null);
    setAddCandidates(null);
    setAddCandidatesError(null);
    setAddCandidatesLoading(false);
    setAddBusy(false);
    setAddOpen(true);
  }

  function resetAddState() {
    setAddOpen(false);
    setAddBankId("");
    setAddQInput("");
    setAddQ("");
    setAddPage(1);
    setAddSelected([]);
    setAddError(null);
    setAddCandidates(null);
    setAddCandidatesError(null);
    setAddCandidatesLoading(false);
    setAddBusy(false);
  }

  function closeAdd() {
    if (addBusy) return;
    resetAddState();
  }

  function changeAddBank(value: string) {
    if (addBusy || value === addBankId) return;
    setAddBankId(value);
    setAddQInput("");
    setAddQ("");
    setAddPage(1);
    setAddSelected([]);
    setAddError(null);
    setAddCandidates(null);
    setAddCandidatesError(null);
  }

  function submitCandidateSearch(e: FormEvent) {
    e.preventDefault();
    const next = addQInput.trim();
    setAddQInput(next);
    setAddQ(next);
    setAddPage(1);
    setAddTick((n) => n + 1);
  }

  function clearCandidateSearch() {
    if (addBusy) return;
    setAddQInput("");
    setAddQ("");
    setAddPage(1);
  }

  function toggleCandidate(wordId: number, checked: boolean) {
    setAddSelected((prev) => {
      if (checked) return prev.includes(wordId) ? prev : [...prev, wordId];
      return prev.filter((id) => id !== wordId);
    });
  }

  function toggleAllPage(checked: boolean) {
    const ids = candidateWords.map((word) => word.id);
    setAddSelected((prev) => {
      if (checked) return Array.from(new Set([...prev, ...ids]));
      return prev.filter((id) => !ids.includes(id));
    });
  }

  async function handleAdd() {
    if (addBusy) return;
    if (!addBankId) { setAddError("请选择要添加到的词库"); return; }
    if (addSelected.length === 0) { setAddError("请至少选择一个候选单词"); return; }
    setAddBusy(true);
    setAddError(null);
    try {
      const res = await api.adminAddProgressWords(userId, {
        bankId: Number(addBankId),
        wordIds: addSelected,
        status: "known",
      });
      toast(`已添加 ${res.added} 个单词为“已认识”并计入进度，跳过 ${res.skipped} 个已存在词`, "ok");
      resetAddState();
      reload();
    } catch (err) {
      const msg = errorMessage(err, "添加单词失败，请稍后重试");
      setAddError(msg);
      toast(msg, "warn");
      reload();
    } finally {
      setAddBusy(false);
    }
  }

  function openRemove(word: AdminProgressWord) {
    setRemoveTarget(word);
    setRemoveError(null);
    setRemoveBusy(false);
  }

  function closeRemove() {
    if (removeBusy) return;
    setRemoveTarget(null);
    setRemoveError(null);
  }

  async function handleRemove() {
    const target = removeTarget;
    if (!target || removeBusy) return;
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      const res = await api.adminRemoveProgressWord(userId, target.wordId);
      if (res.removed > 0) {
        toast(`已将「${target.headword}」移出该用户进度，并清除其抗遗忘排期`, "ok");
      } else {
        toast(`「${target.headword}」已不在该用户进度中，列表已刷新`, "info");
      }
      setRemoveTarget(null);
      setRemoveError(null);
      reload();
    } catch (err) {
      const msg = errorMessage(err, "移出进度失败，请稍后重试");
      setRemoveError(msg);
      toast(msg, "warn");
      reload();
    } finally {
      setRemoveBusy(false);
    }
  }

  if (!data) {
    return (
      <div className="admin-page ap-page">
        <nav className="ap-topbar" aria-label="返回账号管理">
          <Link to="/admin/users" className="btn btn--ghost btn--sm ap-back">
            <Glyph name="arrow-left" size={15} /> 返回账号管理
          </Link>
        </nav>
        <header className="admin-heading">
          <div>
            <div className="eyebrow">// USER PROGRESS</div>
            <h1 className="admin-heading__title">学习进度管理</h1>
            <p className="admin-heading__desc">查看并管理单个用户的 user_words 学习进度。这里不会修改词库词条本身，也不会影响其他用户。</p>
          </div>
        </header>
        {listLoading ? (
          <div className="page-loading" role="status">
            <span className="skeleton-line" />
            <span className="skeleton-line skeleton-line--short" />
            <p>正在读取该用户的学习进度…</p>
          </div>
        ) : error ? (
          <div className="admin-empty" role="alert">
            <Glyph name="x" size={22} />
            <strong>学习进度加载失败</strong>
            <p>{error}</p>
            <div className="ap-empty__actions">
              <button type="button" className="btn btn--primary btn--sm" onClick={reload}><Glyph name="refresh" size={15} /> 重试</button>
              <Link to="/admin/users" className="btn btn--secondary btn--sm"><Glyph name="arrow-left" size={15} /> 返回账号管理</Link>
            </div>
          </div>
        ) : (
          <div className="admin-empty" role="status">
            <Glyph name="book" size={22} />
            <strong>暂无学习进度数据</strong>
            <p>请点击刷新重试。</p>
            <button type="button" className="btn btn--primary btn--sm" onClick={reload}><Glyph name="refresh" size={15} /> 刷新</button>
          </div>
        )}
      </div>
    );
  }

  const user = data.user;
  const summary = data.summary;
  const activeSessions = summary.activeSessions;
  const totalPages = Math.max(1, data.totalPages);
  const currentPage = Math.max(1, data.page);
  const hasFilter = Boolean(bankId || status || q);
  const emptyAll = !hasFilter && summary.totalTracked === 0;
  const selectedBank = data.banks.find((bank) => String(bank.id) === bankId) ?? null;
  const addBank = data.banks.find((bank) => String(bank.id) === addBankId) ?? null;
  const candidatePending = addOpen && addBankId !== "" && (addCandidatesLoading || (!addCandidates && !addCandidatesError));

  return (
    <div className="admin-page ap-page">
      <nav className="ap-topbar" aria-label="返回导航">
        <Link to="/admin/users" className="btn btn--ghost btn--sm ap-back">
          <Glyph name="arrow-left" size={15} /> 返回账号管理
        </Link>
      </nav>

      <header className="admin-heading ap-heading">
        <div>
          <div className="eyebrow">// USER PROGRESS</div>
          <h1 className="admin-heading__title">学习进度管理</h1>
          <div className="ap-user">
            <strong className="ap-user__name">{user.username}</strong>
            <span className="admin-user__id">#{user.id}</span>
            <span className={`badge ${user.role === "admin" ? "badge--ok" : "badge--quiet"}`}>
              {user.role === "admin" ? "管理员" : "普通用户"}
            </span>
            <span className={`badge ${user.disabled ? "badge--warn" : "badge--quiet"}`}>
              {user.disabled ? "已禁用" : "正常"}
            </span>
          </div>
          <dl className="admin-user__facts ap-user-facts">
            <div><dt>时区</dt><dd>{user.timezone}</dd></div>
            <div><dt>注册</dt><dd>{formatDateTime(user.createdAt)}</dd></div>
            <div><dt>最近登录</dt><dd>{user.lastLoginAt ? formatDateTime(user.lastLoginAt) : "从未登录"}</dd></div>
          </dl>
        </div>
        <div className="admin-heading__actions">
          <button type="button" className="btn btn--primary btn--sm" onClick={openAdd}>
            <Glyph name="plus" size={15} /> 添加单词
          </button>
        </div>
      </header>

      <div className="callout callout--info ap-scope" role="note">
        <Glyph name="book" size={18} />
        <div>
          <div className="eyebrow">// 管理范围 · USER_WORDS</div>
          <p>本页管理的是 <strong>{user.username}</strong> 的 <strong>user_words 学习进度</strong>，不是词库词条本身。这里的添加与移出只影响这个账号，不会改动词库内容或其他用户的进度。</p>
        </div>
      </div>

      {activeSessions > 0 && (
        <div className="callout callout--warn admin-callout ap-session-warning" role="alert">
          <Glyph name="clock" size={18} />
          <div>
            <div className="eyebrow">// ACTIVE SESSIONS</div>
            <p><strong>该用户有 {activeSessions} 个进行中的学习会话；同一词库内增删进度会被后端拒绝，请先让用户完成会话。</strong></p>
            <p className="ap-session-warning__hint">仍可查看、筛选和打开操作对话框；涉及进行中会话所在词库的增删会由后端拒绝，并如实显示返回的错误消息。</p>
          </div>
        </div>
      )}

      {error && (
        <div className="callout callout--warn admin-inline-error" role="alert">
          <div>
            <div className="eyebrow">// LOAD ERROR</div>
            <p>{error}。当前可能仍显示上次成功加载的数据；可点击刷新或重试。</p>
          </div>
        </div>
      )}

      <div className="ap-overview">
        <section className="admin-summary ap-summary" aria-label="学习进度统计">
          <div><span className="eyebrow">// TRACKED</span><strong>{summary.totalTracked}</strong><span>学习记录总数</span></div>
          <div><span className="eyebrow">// KNOWN</span><strong>{summary.known}</strong><span>已认识</span></div>
          <div><span className="eyebrow">// TO LEARN</span><strong>{summary.toLearn}</strong><span>待学</span></div>
          <div><span className="eyebrow">// LEARNING</span><strong>{summary.learning}</strong><span>在学</span></div>
          <div><span className="eyebrow">// LEARNED</span><strong>{summary.learned}</strong><span>已学会</span></div>
          <div className={activeSessions > 0 ? "is-warn" : undefined}><span className="eyebrow">// ACTIVE SESSIONS</span><strong>{activeSessions}</strong><span>活跃会话</span></div>
        </section>
        <p className="ap-summary-note">统计覆盖该用户可访问的全部官方与自建词库（共 {data.banks.length} 个，其中 {summary.banksWithProgress} 个已有进度）；下方列表按当前筛选条件显示。</p>
      </div>

      <section className="panel admin-panel ap-records" aria-labelledby="ap-records-title" aria-busy={listLoading || undefined}>
        <header className="panel__head admin-panel__head ap-records__head">
          <div>
            <div className="eyebrow">// PROGRESS RECORDS</div>
            <h2 id="ap-records-title" className="panel__title">学习进度记录</h2>
          </div>
          <span className="ap-records__count">筛选结果 <strong>{data.total}</strong> 条</span>
        </header>

        <form className="admin-toolbar" onSubmit={submitSearch}>
          <label className="admin-search">
            <Glyph name="search" size={17} />
            <span className="sr-only">搜索单词或中文释义</span>
            <input className="input" type="search" value={qInput} onChange={(e) => setQInput(e.target.value)} placeholder="搜索单词或中文释义，提交后查询" maxLength={80} />
          </label>
          <button type="submit" className="btn btn--primary btn--sm"><Glyph name="search" size={15} /> 搜索</button>
          {q && <button type="button" className="btn btn--ghost btn--sm" onClick={clearSearch}>清除搜索</button>}
        </form>

        <div className="admin-filters ap-filters">
          <div className="admin-filter ap-filter-bank">
            <span id="ap-filter-bank-label" className="eyebrow">// 词库</span>
            <SelectMenu value={bankId} options={bankOptions} onChange={(value) => { setBankId(value); setPage(1); }} ariaLabelledBy="ap-filter-bank-label" />
          </div>
          <div className="admin-filter">
            <span id="ap-filter-status-label" className="eyebrow">// 状态</span>
            <SelectMenu value={status} options={STATUS_FILTER_OPTIONS} onChange={(value) => { setStatus(value as ProgressStatusFilter); setPage(1); }} ariaLabelledBy="ap-filter-status-label" />
          </div>
          <div className="admin-filter admin-filter--limit">
            <span id="ap-filter-limit-label" className="eyebrow">// 每页</span>
            <SelectMenu value={String(limit)} options={LIMIT_OPTIONS} onChange={(value) => { setLimit(Number(value)); setPage(1); }} ariaLabelledBy="ap-filter-limit-label" />
          </div>
          <button type="button" className="btn btn--secondary btn--sm" disabled={listLoading} aria-busy={listLoading || undefined} onClick={reload}>
            <Glyph name="refresh" size={15} /> {listLoading ? "刷新中…" : "刷新"}
          </button>
          {hasFilter && <button type="button" className="btn btn--ghost btn--sm" onClick={resetFilters}>重置筛选</button>}
        </div>

        <div className="ap-bank-summary">
          {selectedBank ? (
            <>
              <span className="eyebrow">// 当前词库</span>
              <span><strong>{selectedBank.title}</strong>（{bankKindLabel(selectedBank.kind)}）· 共 {selectedBank.wordCount} 词 · 已记录 {selectedBank.tracked} · 已认识 {selectedBank.known} · 待学 {selectedBank.toLearn} · 在学 {selectedBank.learning} · 已学会 {selectedBank.learned}</span>
            </>
          ) : (
            <>
              <span className="eyebrow">// 全部词库</span>
              <span>已记录 {summary.totalTracked} 条，覆盖 {summary.banksWithProgress} 个词库；选择具体词库可查看该词库的分项统计。</span>
            </>
          )}
        </div>

        {listLoading && data.words.length === 0 ? (
          <div className="ap-list-loading" role="status">
            <span className="skeleton-line" />
            <span className="skeleton-line skeleton-line--short" />
            <p>正在加载该用户的进度记录…</p>
          </div>
        ) : data.words.length === 0 ? (
          <div className="admin-empty ap-empty" role="status">
            <Glyph name={emptyAll ? "book" : "search"} size={22} />
            <strong>{emptyAll ? "该用户还没有学习进度" : "没有符合条件的进度记录"}</strong>
            <p>{emptyAll ? "可以把词库里的词添加为“已认识”并计入该用户进度；添加不会改动词库词条或其他用户。" : "换一个词库、状态或关键字，或重置筛选后再查看。"}</p>
            <div className="ap-empty__actions">
              {!emptyAll && hasFilter && <button type="button" className="btn btn--secondary btn--sm" onClick={resetFilters}>重置筛选</button>}
              <button type="button" className="btn btn--primary btn--sm" onClick={openAdd}><Glyph name="plus" size={15} /> 添加单词</button>
            </div>
          </div>
        ) : (
          <ul className="ap-words" aria-busy={listLoading || undefined}>
            {data.words.map((word) => {
              const phonetic = phoneticLabel(word.phoneticUs, word.phoneticUk);
              return (
                <li key={word.id} className="ap-word">
                  <div className="ap-word__main">
                    <div className="ap-word__head">
                      <strong className="ap-word__headword">{word.headword}</strong>
                      {word.pos && <span className="ap-word__pos">{word.pos}</span>}
                      <span className={`badge ap-status ap-status--${word.status}`}>{STATUS_LABEL[word.status]}</span>
                    </div>
                    {phonetic && <span className="ap-word__phon">{phonetic}</span>}
                    <p className="ap-word__meaning">{word.meaningZh || "—"}</p>
                    <div className="ap-word__meta">
                      <span className="ap-word__bank">
                        <Glyph name="library" size={13} /> {word.bankTitle || "未命名词库"}
                        <span className="ap-word__bank-id">#{word.bankId}</span>
                      </span>
                    </div>
                  </div>
                  <div className="ap-word__side">
                    <dl className="ap-word__dates">
                      <div><dt>首次听音</dt><dd>{formatDateTime(word.firstHeardAt)}</dd></div>
                      <div><dt>学会日期</dt><dd>{wordLearnedDate(word)}</dd></div>
                      <div><dt>更新时间</dt><dd>{formatDateTime(word.updatedAt)}</dd></div>
                    </dl>
                    <button type="button" className="btn btn--secondary btn--sm ap-remove-btn" disabled={listLoading} aria-label={`移出进度：${word.headword}`} onClick={() => openRemove(word)}>
                      <Glyph name="trash" size={14} /> 移出进度
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        <div className="admin-pager ap-pager">
          <span className="admin-pager__info" aria-live="polite">第 {currentPage} / {totalPages} 页 · 共 {data.total} 条进度{listLoading ? " · 刷新中…" : ""}</span>
          <div className="admin-pager__actions">
            <button type="button" className="btn btn--secondary btn--sm" disabled={currentPage <= 1 || listLoading} onClick={() => setPage(Math.max(1, currentPage - 1))}>
              <Glyph name="chevron-left" size={15} /> 上一页
            </button>
            <button type="button" className="btn btn--secondary btn--sm" disabled={currentPage >= totalPages || listLoading} onClick={() => setPage(Math.min(totalPages, currentPage + 1))}>
              下一页 <Glyph name="chevron-right" size={15} />
            </button>
          </div>
        </div>
      </section>

      <Modal
        open={addOpen}
        title="添加单词"
        eyebrow="// ADD TO PROGRESS"
        size="lg"
        onClose={closeAdd}
        footer={(
          <>
            <button type="button" className="btn btn--ghost" disabled={addBusy} onClick={closeAdd}>取消</button>
            <button type="button" className="btn btn--primary" disabled={addBusy || !addBankId || addSelected.length === 0} aria-busy={addBusy || undefined} onClick={() => void handleAdd()}>
              {addBusy ? "添加中…" : `确认添加${addSelected.length > 0 ? `（${addSelected.length}）` : ""}`}
            </button>
          </>
        )}
      >
        <div className="form ap-add">
          <div className="callout callout--info ap-add-note" role="note">
            <div>
              <div className="eyebrow">// 添加规则 · KNOWN</div>
              <p>添加后这些词会以“已认识”状态写入该用户的 <strong>user_words 学习进度</strong>，并计入统计；不会新增或修改词库词条本身。已在进度中的词会被后端跳过（skipped）。</p>
            </div>
          </div>

          {activeSessions > 0 && (
            <p className="ap-add-warning" role="note">该用户有 {activeSessions} 个进行中的学习会话；如果要添加的词库内有进行中的会话，后端会拒绝本次添加。请先让用户完成会话。</p>
          )}

          {addError && <p className="form__error ap-submit-error" role="alert">{addError}</p>}

          {data.banks.length === 0 ? (
            <div className="admin-empty ap-candidate-empty">
              <Glyph name="library" size={22} />
              <strong>没有可添加的词库</strong>
              <p>该用户当前没有可访问的官方或自建词库，无法添加单词。请先在词库管理中确认词库可用性。</p>
            </div>
          ) : (
            <>
              <div className="field">
                <span id="ap-add-bank-label" className="field__label">词库 <em>BANK · 必填</em></span>
                <SelectMenu value={addBankId} options={addBankOptions} onChange={changeAddBank} disabled={addBusy} ariaLabelledBy="ap-add-bank-label" />
                <span className="field__hint">{addBank ? `「${addBank.title}」共 ${addBank.wordCount} 个词条，其中 ${addBank.tracked} 个已在该用户进度中。候选词只包含尚未有学习记录的词条。` : "请选择要添加到的词库。"}</span>
              </div>

              <form className="ap-candidate-search" onSubmit={submitCandidateSearch}>
                <label className="admin-search">
                  <Glyph name="search" size={17} />
                  <span className="sr-only">搜索候选词</span>
                  <input className="input" type="search" value={addQInput} onChange={(e) => setAddQInput(e.target.value)} placeholder="在候选词中搜索英文或中文释义" maxLength={80} disabled={addBusy} />
                </label>
                <button type="submit" className="btn btn--primary btn--sm" disabled={addBusy}><Glyph name="search" size={15} /> 搜索候选</button>
                {addQ && <button type="button" className="btn btn--ghost btn--sm" disabled={addBusy} onClick={clearCandidateSearch}>清除搜索</button>}
              </form>

              <div className="ap-candidate-bar">
                <label className="checkbox ap-select-all">
                  <input ref={selectAllRef} type="checkbox" checked={allPageSelected} onChange={(e) => toggleAllPage(e.target.checked)} disabled={addBusy || candidateWords.length === 0} />
                  全选本页
                </label>
                <span className="ap-selected-count">
                  已选 <strong>{addSelected.length}</strong> 个
                  {addSelected.length > 0 && (
                    <button type="button" className="btn btn--ghost btn--sm ap-clear-selection" disabled={addBusy} onClick={() => setAddSelected([])}>清空选择</button>
                  )}
                </span>
              </div>

              {candidatePending ? (
                <div className="ap-candidate-state" role="status">
                  <span className="skeleton-line" />
                  <span className="skeleton-line skeleton-line--short" />
                  <p>正在加载候选词…</p>
                </div>
              ) : addCandidatesError ? (
                <div className="form__error ap-candidate-error" role="alert">
                  <Glyph name="x" size={16} />
                  <div>
                    <p>{addCandidatesError}</p>
                    <button type="button" className="btn btn--secondary btn--sm" onClick={() => setAddTick((n) => n + 1)}><Glyph name="refresh" size={14} /> 重试加载候选词</button>
                  </div>
                </div>
              ) : addCandidates && addCandidates.words.length === 0 ? (
                addCandidates.bank.wordCount === 0 ? (
                  <div className="admin-empty ap-candidate-empty">
                    <Glyph name="library" size={22} />
                    <strong>所选词库暂无词条</strong>
                    <p>该词库目前没有可添加的单词，请换一个词库；或先在词库管理中补充词条。</p>
                  </div>
                ) : addQ ? (
                  <div className="admin-empty ap-candidate-empty">
                    <Glyph name="search" size={22} />
                    <strong>没有找到匹配的候选词</strong>
                    <p>没有与“{addQ}”匹配且尚未在该用户进度中的词。换一个关键词，或清空搜索查看全部候选词。</p>
                    <button type="button" className="btn btn--secondary btn--sm" onClick={clearCandidateSearch}>清空搜索</button>
                  </div>
                ) : (
                  <div className="admin-empty ap-candidate-empty">
                    <Glyph name="check" size={22} />
                    <strong>该词库的词条已全部在进度中</strong>
                    <p>该词库共 {addCandidates.bank.wordCount} 个词条，均已有该用户的学习记录，因此没有可添加的候选词。如需调整，请先在进度列表中移出，再回来添加。</p>
                  </div>
                )
              ) : addCandidates ? (
                <>
                  <ul className="ap-candidates" aria-label="候选单词">
                    {addCandidates.words.map((word) => {
                      const selected = addSelected.includes(word.id);
                      const phonetic = phoneticLabel(word.phoneticUs, word.phoneticUk);
                      return (
                        <li key={word.id}>
                          <label className={`ap-candidate${selected ? " is-selected" : ""}`}>
                            <input type="checkbox" checked={selected} onChange={(e) => toggleCandidate(word.id, e.target.checked)} disabled={addBusy} />
                            <span className="ap-candidate__main">
                              <span className="ap-candidate__head">
                                <strong className="ap-candidate__hw">{word.headword}</strong>
                                {word.pos && <span className="ap-candidate__pos">{word.pos}</span>}
                                {phonetic && <span className="ap-candidate__phon">{phonetic}</span>}
                              </span>
                              <span className="ap-candidate__meaning">{word.meaningZh || "—"}</span>
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                  <div className="admin-pager ap-candidate-pager">
                    <span className="admin-pager__info">候选 {addCandidates.total} 个 · 第 {Math.max(1, addCandidates.page)} / {Math.max(1, addCandidates.totalPages)} 页</span>
                    <div className="admin-pager__actions">
                      <button type="button" className="btn btn--secondary btn--sm" disabled={addBusy || addCandidates.page <= 1} onClick={() => setAddPage(Math.max(1, addCandidates.page - 1))}>
                        <Glyph name="chevron-left" size={15} /> 上一页
                      </button>
                      <button type="button" className="btn btn--secondary btn--sm" disabled={addBusy || addCandidates.page >= addCandidates.totalPages} onClick={() => setAddPage(addCandidates.page + 1)}>
                        下一页 <Glyph name="chevron-right" size={15} />
                      </button>
                    </div>
                  </div>
                </>
              ) : null}

              {addCandidates && addCandidates.words.length > 0 && addSelected.length === 0 && (
                <p className="field__hint">请至少勾选一个候选词；确认添加后状态为“已认识”，并计入该用户的学习进度。</p>
              )}
            </>
          )}
        </div>
      </Modal>

      <Modal
        open={removeTarget !== null}
        title="移出学习进度"
        eyebrow="// REMOVE FROM PROGRESS"
        size="sm"
        onClose={closeRemove}
        footer={(
          <>
            <button type="button" className="btn btn--ghost" disabled={removeBusy} onClick={closeRemove}>取消</button>
            <button type="button" className="btn btn--primary wb-btn-danger" disabled={removeBusy} aria-busy={removeBusy || undefined} onClick={() => void handleRemove()}>
              {removeBusy ? "移出中…" : "确认移出"}
            </button>
          </>
        )}
      >
        {removeTarget && (
          <div className="form ap-remove-dialog">
            <p>确定将 <strong>{removeTarget.headword}</strong> 从「<strong>{user.username}</strong>」的学习进度中移出吗？</p>
            <div className="callout callout--warn admin-callout ap-remove-note" role="note">
              <div>
                <div className="eyebrow">// IRREVERSIBLE</div>
                <p>会移除该用户在该词的进度并清除其抗遗忘排期，词库词条和其他用户不受影响，完成后该词对该用户恢复为未学；<strong>此操作不可撤销</strong>。</p>
              </div>
            </div>
            <dl className="ap-remove-meta">
              <div><dt>所属词库</dt><dd>{removeTarget.bankTitle || "未命名词库"} <span className="ap-word__bank-id">#{removeTarget.bankId}</span></dd></div>
              <div><dt>当前状态</dt><dd>{STATUS_LABEL[removeTarget.status]}</dd></div>
              <div><dt>中文释义</dt><dd>{removeTarget.meaningZh || "—"}</dd></div>
            </dl>
            {activeSessions > 0 && (
              <p className="field__hint">该用户当前有 {activeSessions} 个进行中的学习会话；若该词库内仍有会话，后端会拒绝移出并返回原因。</p>
            )}
            {removeError && <p className="form__error" role="alert">{removeError}</p>}
          </div>
        )}
      </Modal>
    </div>
  );
}
