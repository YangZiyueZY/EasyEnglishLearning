import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { useSite } from '../site/SiteContext';
import { api } from '../api/client';
import type { Bank, WordbookCatalogItem, WordbookListResponse } from '../api/types';
import { Glyph } from '../components/Glyph';
import { Modal } from '../components/Modal';
import { useToast } from '../components/Toast';
import { AiConfigCard } from '../components/wordbooks/AiConfigCard';
import { errorMessage, formatDateTime } from '../components/wordbooks/utils';

const SOURCE_LABEL: Record<string, string> = {
  remote: '远程清单',
  cache: '本地缓存',
  local: '本地清单',
  none: '无清单',
};

/** 按 catalog 实际状态显示；已有可用旧版本时，后台导入/失败不阻塞使用。 */
function statusLabel(item: WordbookCatalogItem): string {
  const available = item.bankId !== null;
  if (item.status === 'downloading') return available ? '后台更新中' : '后台导入中';
  if (item.status === 'failed') return available ? '更新失败' : '导入失败';
  if (item.status === 'idle') return available ? '已就绪' : '待导入';
  return '已就绪';
}

const STATUS_CLASS: Record<WordbookCatalogItem['status'], string> = {
  idle: 'wb-status wb-status--idle',
  downloading: 'wb-status wb-status--downloading',
  ready: 'wb-status wb-status--ready',
  failed: 'wb-status wb-status--failed',
};

function versionLabel(version: string | null): string {
  if (!version) return '—';
  return /^v/i.test(version) ? version : 'v' + version;
}

export function WordbooksPage() {
  const { settings, banks, updateSettings, refresh } = useAuth();
  const { site } = useSite();
  const toast = useToast();
  const navigate = useNavigate();
  const customBanksEnabled = site?.features.customBanks !== false;
  const aiImageEnabled = site?.features.aiImageRecognition !== false;

  const [data, setData] = useState<WordbookListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [cardErrors, setCardErrors] = useState<Record<string, string>>({});
  const [busyBankId, setBusyBankId] = useState<number | null>(null);
  const [officialQuery, setOfficialQuery] = useState('');
  // 词库中心默认展示已就绪词库；待导入/全部可手动切换。
  const [officialScope, setOfficialScope] = useState<'all' | 'ready' | 'idle'>('ready');

  const [createOpen, setCreateOpen] = useState(false);
  const [createTitle, setCreateTitle] = useState('');
  const [createDesc, setCreateDesc] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const currentBankId = banks.some((b) => b.id === settings?.currentBankId)
    ? settings!.currentBankId
    : banks[0]?.id ?? null;

  const loadInFlightRef = useRef(false);
  const loadSeqRef = useRef(0);
  const pollFailuresRef = useRef(0);
  const lastPollAtRef = useRef(0);

  const load = useCallback(async (opts: { silent?: boolean } = {}) => {
    if (opts.silent && loadInFlightRef.current) return;
    loadInFlightRef.current = true;
    const seq = ++loadSeqRef.current;
    if (!opts.silent) setLoading(true);
    try {
      const res = await api.listWordbooks();
      if (seq !== loadSeqRef.current) return;
      setData(res);
      setLoadError(null);
      pollFailuresRef.current = 0;
    } catch (e) {
      if (seq !== loadSeqRef.current) return;
      if (opts.silent) {
        // 静默轮询失败不反复 toast，仅累计失败次数用于指数退避。
        pollFailuresRef.current += 1;
      } else {
        setLoadError(errorMessage(e, '加载词库列表失败'));
      }
    } finally {
      if (seq === loadSeqRef.current) loadInFlightRef.current = false;
      if (!opts.silent) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load, tick]);

  // 后台正在导入/更新时轮询状态；仅有待更新版本时用较长间隔等待 Cron 认领。
  const hasDownloading = !!data?.catalog.some((c) => c.status === 'downloading');
  const hasPendingUpdate = !!data?.catalog.some((c) => c.updateAvailable && c.status !== 'downloading');
  useEffect(() => {
    if (!hasDownloading && !hasPendingUpdate) return;
    const baseDelay = hasDownloading ? 3000 : 15000;
    let disposed = false;
    let timer: number | null = null;
    const isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

    const clearTimer = () => {
      if (timer !== null) { window.clearTimeout(timer); timer = null; }
    };
    const runPoll = async () => {
      timer = null;
      if (disposed || !isVisible()) return;
      lastPollAtRef.current = Date.now();
      await load({ silent: true });
      if (disposed || !isVisible()) return;
      const failures = pollFailuresRef.current;
      const nextDelay = failures > 0 ? Math.min(60_000, baseDelay * Math.pow(2, Math.min(failures, 5))) : baseDelay;
      schedule(nextDelay);
    };
    const schedule = (delay: number) => {
      clearTimer();
      if (disposed || !isVisible()) return;
      timer = window.setTimeout(() => { void runPoll(); }, delay);
    };
    const onVisibilityChange = () => {
      if (!isVisible()) {
        clearTimer();
        return;
      }
      // 回前台 1 秒内补查一次（距上次轮询很近时稍作避让，避免连续并发）。
      const elapsed = Date.now() - lastPollAtRef.current;
      schedule(elapsed >= 1000 ? 0 : Math.max(200, 1000 - elapsed));
    };

    schedule(baseDelay);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      disposed = true;
      clearTimer();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [hasDownloading, hasPendingUpdate, load]);

  function openCreate() {
    if (!customBanksEnabled) return;
    setCreateTitle('');
    setCreateDesc('');
    setCreateError(null);
    setCreateOpen(true);
  }

  async function handleRefresh() {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const res = await api.refreshWordbooks();
      setData(res);
      setLoadError(null);
      if (res.manifest.error) toast('已检查更新，但读取已发布清单失败，当前显示现有目录', 'warn');
      else toast('已检查更新，目录已校准；新版本将由后台按计划导入', 'ok');
    } catch (e) {
      const msg = errorMessage(e, '检查词库更新失败');
      setRefreshError(msg);
      toast(msg, 'warn');
    } finally {
      setRefreshing(false);
    }
  }

  async function handleSelect(item: WordbookCatalogItem) {
    if (busySlug) return;
    setBusySlug(item.slug);
    setRefreshError(null);
    setCardErrors((prev) => {
      if (!(item.slug in prev)) return prev;
      const next = { ...prev };
      delete next[item.slug];
      return next;
    });
    try {
      await api.selectCatalogBook(item.slug);
      await refresh();
      toast(
        item.updateAvailable || item.status === 'downloading'
          ? `已启用官方词库「${item.title}」；新版本将由后台继续导入`
          : `已启用官方词库「${item.title}」`,
        'ok',
      );
      await load({ silent: true });
    } catch (e) {
      const msg = errorMessage(e, '启用词库失败，请稍后重试');
      setCardErrors((prev) => ({ ...prev, [item.slug]: msg }));
      toast(msg, 'warn');
      await load({ silent: true });
    } finally {
      setBusySlug(null);
    }
  }

  async function handleSetCurrentCustom(bank: Bank) {
    if (!customBanksEnabled) return;
    if (busyBankId !== null) return;
    setBusyBankId(bank.id);
    try {
      await updateSettings({ currentBankId: bank.id });
      toast(`已切换到自建词库「${bank.title}」`, 'ok');
    } catch (e) {
      toast(errorMessage(e, '切换词库失败'), 'warn');
    } finally {
      setBusyBankId(null);
    }
  }

  async function handleCreate() {
    if (!customBanksEnabled) return;
    if (creating) return;
    const title = createTitle.trim();
    if (title.length < 1 || title.length > 80) { setCreateError('词库名称需为 1–80 个字符'); return; }
    if (createDesc.trim().length > 500) { setCreateError('简介不能超过 500 个字符'); return; }
    setCreating(true);
    setCreateError(null);
    try {
      const res = await api.createCustomBank({ title, description: createDesc.trim() || undefined });
      await refresh();
      setCreateOpen(false);
      toast(`自建词库「${res.bank.title}」已创建`, 'ok');
      navigate(`/wordbooks/${res.bank.id}`);
    } catch (e) {
      setCreateError(errorMessage(e, '创建词库失败，请稍后重试'));
    } finally {
      setCreating(false);
    }
  }

  const officialCount = data?.catalog.length ?? 0;
  const officialCatalog = data?.catalog ?? [];
  const officialKeyword = officialQuery.trim().toLowerCase();
  const filteredOfficial = officialCatalog.filter((item) => {
    // 只要已关联可用 bank（包括后台更新中的旧版本），就属于“已就绪”，不因更新被隐藏或阻塞。
    const available = item.bankId !== null;
    if (officialScope === 'ready' && !available) return false;
    if (officialScope === 'idle' && available) return false;
    if (!officialKeyword) return true;
    return `${item.title} ${item.description} ${item.slug} ${item.sourceBookId ?? ''}`.toLowerCase().includes(officialKeyword);
  });
  const customCount = data?.customBanks.length ?? 0;
  const manifest = data?.manifest;

  return (
    <div className="page page--wordbooks">
      <header className="page-heading">
        <div>
          <div className="eyebrow">// WORD LIBRARY</div>
          <h1 className="page-heading__title">词库中心</h1>
          <p className="page-heading__desc">选择官方词库，或创建自己的词库：文本加词、图片识图、导入导出与释义补全。</p>
        </div>
        <div className="page-heading__actions">
          {customBanksEnabled && (
            <button type="button" className="btn btn--primary" onClick={openCreate}><Glyph name="plus" size={17} /> 新建词库</button>
          )}
        </div>
      </header>

      {loading && !data && (
        <div className="page-loading" role="status">
          <span className="skeleton-line" />
          <span className="skeleton-line skeleton-line--short" />
          <p>正在读取词库清单…</p>
        </div>
      )}

      {loadError && !data && (
        <div className="panel empty-panel" role="alert">
          <div className="eyebrow">// ERROR</div>
          <h2>词库清单加载失败</h2>
          <p>{loadError}</p>
          <div className="empty-panel__actions">
            <button type="button" className="btn btn--primary" onClick={() => setTick((n) => n + 1)}><Glyph name="refresh" size={16} /> 重试</button>
          </div>
        </div>
      )}

      {data && (
        <>
          <section className="wb-section" aria-labelledby="wb-official-title">
            <div className="wb-section__head">
              <div>
                <div className="eyebrow">// OFFICIAL BOOKS</div>
                <h2 id="wb-official-title" className="wb-section__title">官方词库</h2>
                <p className="wb-section__desc">官方词库由后台统一导入和更新，词表所有用户共享、学习进度各自独立；已就绪的词库可直接设为当前。</p>
              </div>
              <button type="button" className="btn btn--secondary btn--sm" disabled={refreshing} aria-busy={refreshing || undefined} title="只检查已发布清单并校准目录，不下载词库、不启动后台导入" onClick={() => void handleRefresh()}>
                <Glyph name="refresh" size={16} /> {refreshing ? '检查中…' : '检查更新'}
              </button>
            </div>

            <div className="wb-manifest panel" aria-label="词库清单来源">
              <div className="wb-manifest__facts">
                <span><em>来源</em> <strong>{SOURCE_LABEL[manifest?.source ?? 'none'] ?? manifest?.source}</strong></span>
                <span><em>获取时间</em> <strong>{formatDateTime(manifest?.fetchedAt)}</strong></span>
                <span><em>官方词库</em> <strong>{officialCount} 本</strong></span>
                {manifest?.stale && <span className="badge badge--warn">缓存可能过期</span>}
              </div>
              <p className="field__hint">「检查更新」只核对已发布清单并校准目录；词库下载与版本导入由后台定时任务完成，不会阻塞选择词库。</p>
              {refreshError && <p className="form__error" role="alert">{refreshError}</p>}
              {manifest?.error && (
                <div className="callout callout--warn" role="status">
                  <div>
                    <div className="eyebrow">// MANIFEST WARNING</div>
                    <p>远程清单刷新失败，当前显示的是缓存内容：{manifest.error}</p>
                  </div>
                </div>
              )}
            </div>

            {data.catalog.length > 0 && (
              <div className="wb-filterbar">
                <label className="wb-search">
                  <Glyph name="search" size={17} />
                  <input
                    className="input"
                    type="search"
                    value={officialQuery}
                    onChange={(e) => setOfficialQuery(e.target.value)}
                    placeholder="搜索官方词库：四级、雅思、人教版…"
                    aria-label="搜索官方词库"
                  />
                </label>
                <div className="segmented wb-scope" role="group" aria-label="按可用状态筛选官方词库">
                  <button type="button" className={officialScope === 'all' ? 'is-active' : ''} onClick={() => setOfficialScope('all')}>全部</button>
                  <button type="button" className={officialScope === 'ready' ? 'is-active' : ''} onClick={() => setOfficialScope('ready')}>已就绪</button>
                  <button type="button" className={officialScope === 'idle' ? 'is-active' : ''} onClick={() => setOfficialScope('idle')}>待导入</button>
                </div>
                <span className="wb-filter-count" role="status">显示 {filteredOfficial.length} / {data.catalog.length} 本</span>
              </div>
            )}

            {data.catalog.length === 0 ? (
              <div className="wb-empty">
                <Glyph name="library" size={22} />
                <strong>清单里还没有官方词库</strong>
                <p>请稍后点击「检查更新」重试；如果仍然为空，请检查服务端已发布的词库清单。</p>
              </div>
            ) : filteredOfficial.length === 0 ? (
              <div className="wb-empty">
                <Glyph name={officialKeyword ? 'search' : 'library'} size={22} />
                <strong>{officialKeyword ? '没有匹配的官方词库' : officialScope === 'ready' ? '还没有已就绪的官方词库' : officialScope === 'idle' ? '所有官方词库都已就绪' : '清单里还没有官方词库'}</strong>
                <p>
                  {officialKeyword
                    ? '换一个关键词，或切换到「全部 / 已就绪 / 待导入」查看其他词库。'
                    : officialScope === 'ready'
                      ? '切换到「待导入」或「全部」查看其他词库；后台导入完成后会出现在这里。'
                      : '切换到「全部」或其他筛选条件查看词库。'}
                </p>
              </div>
            ) : (
              <div className="wb-books">
                {filteredOfficial.map((item) => {
                  const isCurrent = item.bankId !== null && currentBankId === item.bankId;
                  const busy = busySlug === item.slug;
                  // 只要已关联可用 bank（含后台更新中的旧版本），选择就不被后台任务阻塞。
                  const available = item.bankId !== null;
                  const updating = item.status === 'downloading';
                  const pendingUpdate = item.updateAvailable;
                  const actionDisabled = busy || !available || isCurrent;
                  let actionLabel: string;
                  if (busy) actionLabel = '启用中…';
                  else if (!available) {
                    if (updating) actionLabel = '后台导入中…';
                    else if (item.status === 'failed') actionLabel = '暂不可用';
                    else actionLabel = '等待后台导入';
                  } else if (isCurrent) actionLabel = '当前使用中';
                  else actionLabel = '设为当前';
                  const error = cardErrors[item.slug] || (item.status === 'failed' ? item.lastError : null);
                  const shownWords = item.bankWordCount ?? item.wordCount;
                  const buttonWorking = busy || (!available && updating);
                  return (
                    <article key={item.slug} className={`wb-book${isCurrent ? ' is-current' : ''}`} aria-busy={busy || updating || undefined}>
                      <div className="wb-book__head">
                        <h3 className="wb-book__title">{item.title}</h3>
                        <span className={STATUS_CLASS[item.status]}>{statusLabel(item)}</span>
                      </div>
                      {(isCurrent || pendingUpdate) && (
                        <div className="wb-book__badges">
                          {isCurrent && <span className="badge badge--ok">当前使用</span>}
                          {pendingUpdate && <span className="badge badge--warn">{updating ? '新版本导入中' : '有新版本'}</span>}
                        </div>
                      )}
                      {item.description && <p className="wb-book__desc">{item.description}</p>}
                      <dl className="wb-book__meta">
                        <div><dt>词数</dt><dd>{shownWords}</dd></div>
                        <div><dt>版本</dt><dd>{versionLabel(item.version)}</dd></div>
                        <div><dt>入库时间</dt><dd>{formatDateTime(item.downloadedAt)}</dd></div>
                      </dl>
                      {error && <p className="form__error wb-book__error" role="alert">{error}</p>}
                      <div className="wb-book__actions">
                        <button type="button" className="btn btn--primary btn--sm" disabled={actionDisabled} aria-busy={busy || undefined} onClick={() => void handleSelect(item)}>
                          {buttonWorking && <span className="wb-spinner" aria-hidden="true" />}
                          {actionLabel}
                        </button>
                        {available && updating && (
                          <span className="field__hint">后台正在导入新版本，旧版本仍可使用，不影响选择词库。</span>
                        )}
                        {available && !updating && item.status === 'failed' && (
                          <span className="field__hint">后台导入失败，当前仍可使用已有版本。</span>
                        )}
                        {available && !updating && pendingUpdate && item.status !== 'failed' && (
                          <span className="field__hint">新版本已发布，将由后台按计划导入；当前版本仍可使用。</span>
                        )}
                        {available && item.bankWordCount !== null && item.bankWordCount !== item.wordCount && (
                          <span className="field__hint">清单 {item.wordCount} 词 · 已入库 {item.bankWordCount} 词</span>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          <section className="wb-section" aria-labelledby="wb-custom-title">
            <div className="wb-section__head">
              <div>
                <div className="eyebrow">// MY WORDBANKS</div>
                <h2 id="wb-custom-title" className="wb-section__title">我的词库</h2>
                <p className="wb-section__desc">
                  {customBanksEnabled
                    ? `自建词库保存在你的账号下，只有你能看到。已创建 ${customCount} 个（上限 50）。`
                    : '自建词库功能已被站点管理员关闭；已有词库数据保留，重新开启后可继续使用。'}
                </p>
              </div>
              {customBanksEnabled && (
                <button type="button" className="btn btn--secondary btn--sm" onClick={openCreate}><Glyph name="plus" size={16} /> 新建词库</button>
              )}
            </div>
            {!customBanksEnabled ? (
              <div className="wb-empty" role="status">
                <Glyph name="book" size={22} />
                <strong>自建词库功能已关闭</strong>
                <p>站点管理员已在后台关闭“自建词库”功能。现在不能新建、管理或切换自建词库；官方词库仍可正常使用。如属误操作，请联系管理员在「网站设置 → 功能开关」中重新开启。</p>
              </div>
            ) : data.customBanks.length === 0 ? (
              <div className="wb-empty">
                <Glyph name="book" size={22} />
                <strong>还没有自建词库</strong>
                <p>新建一个词库，粘贴单词列表、导入 JSON / CSV，或用 AI 识图从图片里提取单词。</p>
                <button type="button" className="btn btn--primary btn--sm" onClick={openCreate}><Glyph name="plus" size={16} /> 新建词库</button>
              </div>
            ) : (
              <div className="wb-customs">
                {data.customBanks.map((bank) => {
                  const isCurrent = currentBankId === bank.id;
                  const busy = busyBankId === bank.id;
                  return (
                    <article key={bank.id} className={`wb-custom${isCurrent ? ' is-current' : ''}`}>
                      <div className="wb-custom__head">
                        <h3 className="wb-custom__title">{bank.title}</h3>
                        {isCurrent && <span className="badge badge--ok">当前使用</span>}
                      </div>
                      {bank.description && <p className="wb-custom__desc">{bank.description}</p>}
                      <div className="wb-custom__meta">
                        <span><em>词数</em> <strong>{bank.wordCount}</strong></span>
                        <span><em>类型</em> <strong>自建</strong></span>
                      </div>
                      <div className="wb-custom__actions">
                        <button type="button" className="btn btn--secondary btn--sm" onClick={() => navigate(`/wordbooks/${bank.id}`)}>管理词库</button>
                        {isCurrent ? (
                          <button type="button" className="btn btn--ghost btn--sm" disabled>当前使用中</button>
                        ) : (
                          <button type="button" className="btn btn--primary btn--sm" disabled={busyBankId !== null} aria-busy={busy || undefined} onClick={() => void handleSetCurrentCustom(bank)}>
                            {busy ? '切换中…' : '设为当前'}
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {aiImageEnabled ? (
            <AiConfigCard />
          ) : (
            <section className="panel wb-ai" aria-labelledby="wb-ai-off-title">
              <header className="panel__head">
                <div><div className="eyebrow">// AI IMAGE EXTRACTION</div><h2 id="wb-ai-off-title" className="panel__title">AI 识图设置</h2></div>
                <span className="badge badge--quiet">已关闭</span>
              </header>
              <p className="wb-ai__empty">站点管理员已关闭 AI 识图功能，相关入口暂不可用。浏览器本地已有的 AI 配置不会被删除，重新开启后即可继续使用。</p>
            </section>
          )}
        </>
      )}

      <Modal
        open={createOpen}
        title="新建自建词库"
        eyebrow="// NEW WORDBANK"
        size="sm"
        onClose={() => { if (!creating) setCreateOpen(false); }}
        footer={(
          <>
            <button type="button" className="btn btn--ghost" disabled={creating} onClick={() => setCreateOpen(false)}>取消</button>
            <button type="submit" form="wb-create-form" className="btn btn--primary" disabled={creating} aria-busy={creating || undefined}>{creating ? '创建中…' : '创建并管理'}</button>
          </>
        )}
      >
        <form id="wb-create-form" className="form" onSubmit={(e) => { e.preventDefault(); void handleCreate(); }}>
          <label className="field">
            <span className="field__label">词库名称 <em>TITLE</em></span>
            <input className="input" value={createTitle} onChange={(e) => setCreateTitle(e.target.value)} maxLength={80} placeholder="例如：我的高频词" autoComplete="off" required />
            <span className="field__hint">{createTitle.trim().length} / 80 个字符</span>
          </label>
          <label className="field">
            <span className="field__label">简介 <em>DESCRIPTION · 可选</em></span>
            <textarea className="input wb-textarea wb-textarea--short" value={createDesc} onChange={(e) => setCreateDesc(e.target.value)} maxLength={500} placeholder="这个词库准备装什么词？" />
            <span className="field__hint">{createDesc.length} / 500 个字符</span>
          </label>
          {createError && <p className="form__error" role="alert">{createError}</p>}
          <p className="field__hint">创建后会进入管理页，可粘贴单词、图片识图加词，或导入 JSON / CSV 词表。新词库不会自动切换为当前词库。</p>
        </form>
      </Modal>
    </div>
  );
}
