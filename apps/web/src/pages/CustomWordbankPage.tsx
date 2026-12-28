import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { parseWordInputText } from '@easily/shared';
import { useAuth } from '../auth/AuthContext';
import { useSite } from '../site/SiteContext';
import { api, ApiError } from '../api/client';
import type { AddCustomWordsResult, CustomBankDetail, CustomBankImportFormat, CustomWord, CustomWordPatch, ImportCustomBankResult } from '../api/types';
import { Glyph } from '../components/Glyph';
import { SelectMenu } from '../components/SelectMenu';
import { Modal } from '../components/Modal';
import { useToast } from '../components/Toast';
import { WordResultSummary } from '../components/wordbooks/WordResultSummary';
import { errorMessage, saveBlob } from '../components/wordbooks/utils';

const LazyImageExtractDialog = lazy(() => import('../components/ImageExtractDialog').then((m) => ({ default: m.ImageExtractDialog })));

const ENRICH_LABEL: Record<string, string> = { pending: '待补全', done: '已补全', failed: '补全失败' };
const ENRICH_CLASS: Record<string, string> = { pending: 'wb-chip wb-chip--pending', done: 'wb-chip wb-chip--done', failed: 'wb-chip wb-chip--failed' };
const MAX_ADD_WORDS = 2000;
const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const LIMIT_OPTIONS = [50, 100] as const;

const FORMAT_LABEL: Record<CustomBankImportFormat, string> = { json: 'JSON', csv: 'CSV', text: '文本' };
const IMPORT_PLACEHOLDER: Record<CustomBankImportFormat, string> = {
  json: '{\n  "title": "我的词库",\n  "words": ["apple", { "headword": "banana", "meaningZh": "香蕉" }]\n}',
  csv: 'headword,phoneticUs,phoneticUk,pos,meaningZh\napple,/ˈæpl/,/ˈæpl/,n.,苹果\nbanana,,,n.,香蕉',
  text: 'apple\nbanana\norange',
};

type ConfirmTarget = { kind: 'word'; word: CustomWord } | { kind: 'batch' };

export function CustomWordbankPage() {
  const params = useParams();
  const rawId = params.bankId ?? '';
  const parsedId = /^\d+$/.test(rawId) ? Number(rawId) : NaN;
  const validId = Number.isSafeInteger(parsedId) && parsedId > 0;
  const bankId = validId ? parsedId : 0;

  const { settings, banks, updateSettings, refresh } = useAuth();
  const { site } = useSite();
  const toast = useToast();
  const navigate = useNavigate();
  const customBanksEnabled = site?.features.customBanks !== false;
  const aiImageEnabled = site?.features.aiImageRecognition !== false;

  const [detail, setDetail] = useState<CustomBankDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [listLoading, setListLoading] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [limit, setLimit] = useState<number>(50);
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<Set<number>>(new Set());

  const [text, setText] = useState('');
  const [adding, setAdding] = useState(false);
  const [addResult, setAddResult] = useState<AddCustomWordsResult | null>(null);
  const [addError, setAddError] = useState<string | null>(null);
  const [imageOpen, setImageOpen] = useState(false);

  const [settingCurrent, setSettingCurrent] = useState(false);

  const [editBankOpen, setEditBankOpen] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editBankError, setEditBankError] = useState<string | null>(null);
  const [savingBank, setSavingBank] = useState(false);

  const [deleteBankOpen, setDeleteBankOpen] = useState(false);
  const [deleteBankError, setDeleteBankError] = useState<string | null>(null);
  const [deletingBank, setDeletingBank] = useState(false);

  const [editing, setEditing] = useState<CustomWord | null>(null);
  const [editHeadword, setEditHeadword] = useState('');
  const [editPhoneticUs, setEditPhoneticUs] = useState('');
  const [editPhoneticUk, setEditPhoneticUk] = useState('');
  const [editPos, setEditPos] = useState('');
  const [editMeaning, setEditMeaning] = useState('');
  const [editWordError, setEditWordError] = useState<string | null>(null);
  const [savingWord, setSavingWord] = useState(false);

  const [confirm, setConfirm] = useState<ConfirmTarget | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const [importFormat, setImportFormat] = useState<CustomBankImportFormat>('text');
  const [importText, setImportText] = useState('');
  const [importFileName, setImportFileName] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<ImportCustomBankResult | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<'json' | 'csv' | null>(null);

  const [enriching, setEnriching] = useState(false);
  const [enrichError, setEnrichError] = useState<string | null>(null);

  const selectAllRef = useRef<HTMLInputElement>(null);

  const currentBankId = settings?.currentBankId ?? banks[0]?.id ?? null;
  const isCurrent = currentBankId === bankId;

  const [debouncedText, setDebouncedText] = useState(text);
  useEffect(() => {
    if (text === '') { setDebouncedText(''); return; }
    const timer = window.setTimeout(() => setDebouncedText(text), 200);
    return () => window.clearTimeout(timer);
  }, [text]);
  const parsed = useMemo(() => parseWordInputText(debouncedText), [debouncedText]);
  const [importBytes, setImportBytes] = useState(() => new Blob([importText]).size);
  useEffect(() => {
    const timer = window.setTimeout(() => setImportBytes(new Blob([importText]).size), 200);
    return () => window.clearTimeout(timer);
  }, [importText]);
  const importTooLarge = importBytes > MAX_IMPORT_BYTES;
  const listSeqRef = useRef(0);
  const pollInFlightRef = useRef(false);
  const words = detail?.words ?? [];
  const existingWords = useMemo(
    () => Array.from(new Set((detail?.words ?? []).map((w) => w.normalized || w.headword.toLowerCase()))),
    [detail?.words],
  );
  const allSelected = words.length > 0 && words.every((w) => selected.has(w.id));
  const someSelected = selected.size > 0 && !allSelected;

  // 切换词库时重置列表状态。
  useEffect(() => {
    setDetail(null);
    setQInput(''); setQ(''); setOffset(0);
    setSelected(new Set());
    setNotFound(false); setLoadError(null);
  }, [bankId]);

  // 搜索输入防抖：300ms 后应用关键词并回到第一页。
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const next = qInput.trim();
      if (next !== q) { setQ(next); setOffset(0); }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [qInput, q]);

  // 拉取词库详情（q / limit / offset / 刷新）。
  useEffect(() => {
    if (!customBanksEnabled) { setLoading(false); return; }
    if (!validId) { setLoading(false); setNotFound(true); return; }
    let cancelled = false;
    const seq = ++listSeqRef.current;
    setListLoading(true);
    api.getCustomBank(bankId, { q: q || undefined, limit, offset })
      .then((res) => {
        if (cancelled || seq !== listSeqRef.current) return;
        setDetail(res);
        setNotFound(false);
        setLoadError(null);
      })
      .catch((e) => {
        if (cancelled || seq !== listSeqRef.current) return;
        if (e instanceof ApiError && (e.code === 'CUSTOM_BANK_NOT_FOUND' || e.status === 404)) {
          setNotFound(true);
          setDetail(null);
        } else {
          setLoadError(errorMessage(e, '加载自建词库失败'));
        }
      })
      .finally(() => {
        if (cancelled || seq !== listSeqRef.current) return;
        setLoading(false);
        setListLoading(false);
      });
    return () => { cancelled = true; };
  }, [validId, bankId, q, limit, offset, tick, customBanksEnabled]);

  // 搜索 / 翻页后清空选择；数据刷新后剔除已不存在的选中项。
  useEffect(() => { setSelected(new Set()); }, [q, limit, offset]);
  useEffect(() => {
    if (!detail) return;
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      const ids = new Set(detail.words.map((w) => w.id));
      let changed = false;
      const next = new Set<number>();
      for (const id of prev) {
        if (ids.has(id)) next.add(id); else changed = true;
      }
      return changed ? next : prev;
    });
  }, [detail]);

  // 删除后当前页可能越界：回退到最后一页。
  useEffect(() => {
    if (!detail) return;
    if (offset > 0 && detail.words.length === 0) {
      const lastStart = detail.filteredTotal > 0 ? Math.max(0, Math.floor((detail.filteredTotal - 1) / limit) * limit) : 0;
      setOffset(lastStart);
    }
  }, [detail, offset, limit]);

  // 有 pending 词时轮询补全状态：可见才调度、上一轮完成后才 setTimeout、单在途防重叠、回前台补查。
  const pendingEnrichment = detail?.pendingEnrichment ?? 0;
  useEffect(() => {
    if (!customBanksEnabled || pendingEnrichment <= 0) return;
    let disposed = false;
    let timer: number | null = null;
    const isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
    const clearTimer = () => {
      if (timer !== null) { window.clearTimeout(timer); timer = null; }
    };
    const runPoll = async () => {
      timer = null;
      if (disposed || !isVisible() || pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      const seq = ++listSeqRef.current;
      try {
        const res = await api.getCustomBank(bankId, { q: q || undefined, limit, offset });
        if (!disposed && seq === listSeqRef.current) {
          setDetail(res);
          setNotFound(false);
        }
      } catch {
        // 后台补全静默刷新失败不弹提示，下一轮重试
      } finally {
        pollInFlightRef.current = false;
      }
      if (!disposed && isVisible()) schedule(5000);
    };
    const schedule = (delay: number) => {
      clearTimer();
      if (!disposed && isVisible()) timer = window.setTimeout(() => { void runPoll(); }, delay);
    };
    const onVisibilityChange = () => {
      if (!isVisible()) clearTimer();
      else schedule(0);
    };
    schedule(5000);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      disposed = true;
      clearTimer();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [pendingEnrichment, customBanksEnabled, bankId, q, limit, offset]);

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected;
  }, [someSelected]);

  /* ---------- 词库级操作 ---------- */

  function openEditBank() {
    if (!detail) return;
    setEditTitle(detail.bank.title);
    setEditDesc(detail.bank.description ?? '');
    setEditBankError(null);
    setEditBankOpen(true);
  }

  async function handleSaveBank() {
    if (savingBank) return;
    const title = editTitle.trim();
    if (title.length < 1 || title.length > 80) { setEditBankError('词库名称需为 1–80 个字符'); return; }
    if (editDesc.trim().length > 500) { setEditBankError('简介不能超过 500 个字符'); return; }
    setSavingBank(true);
    setEditBankError(null);
    try {
      const res = await api.updateCustomBank(bankId, { title, description: editDesc.trim() });
      setDetail((prev) => (prev ? { ...prev, bank: res.bank } : prev));
      setEditBankOpen(false);
      toast('词库信息已更新', 'ok');
      void refresh();
    } catch (e) {
      setEditBankError(errorMessage(e, '保存词库信息失败'));
    } finally {
      setSavingBank(false);
    }
  }

  async function handleSetCurrent() {
    if (settingCurrent) return;
    setSettingCurrent(true);
    try {
      await updateSettings({ currentBankId: bankId });
      toast(`已把「${detail?.bank.title ?? '自建词库'}」设为当前词库`, 'ok');
    } catch (e) {
      toast(errorMessage(e, '设为当前词库失败'), 'warn');
    } finally {
      setSettingCurrent(false);
    }
  }

  async function handleDeleteBank() {
    if (deletingBank) return;
    setDeletingBank(true);
    setDeleteBankError(null);
    try {
      await api.deleteCustomBank(bankId);
      toast('词库已删除', 'ok');
      await refresh();
      navigate('/wordbooks', { replace: true });
    } catch (e) {
      const msg = e instanceof ApiError && e.code === 'BANK_HAS_ACTIVE_SESSION'
        ? '该词库有进行中的学习、复习或抗遗忘会话，请先完成或结束会话后再删除。'
        : errorMessage(e, '删除词库失败，请稍后重试');
      setDeleteBankError(msg);
    } finally {
      setDeletingBank(false);
    }
  }

  /* ---------- 添加单词 ---------- */

  async function handleAddText() {
    if (adding) return;
    const input = parseWordInputText(text);
    if (input.words.length === 0) return;
    if (input.words.length > MAX_ADD_WORDS) { setAddError(`单次最多添加 ${MAX_ADD_WORDS} 个单词，请分批添加。`); return; }
    setAdding(true);
    setAddError(null);
    setAddResult(null);
    try {
      const res = await api.addCustomWords(bankId, input.words);
      setAddResult(res);
      setText('');
      toast(res.added > 0 ? `已添加 ${res.added} 个单词` : '没有新增单词（可能都已存在）', res.added > 0 ? 'ok' : 'warn');
      reload();
      void refresh();
    } catch (e) {
      const msg = errorMessage(e, '添加单词失败，请稍后重试');
      setAddError(msg);
      toast(msg, 'warn');
    } finally {
      setAdding(false);
    }
  }

  async function handleAddFromImage(imageWords: string[]) {
    try {
      const res = await api.addCustomWords(bankId, imageWords);
      setAddResult(res);
      setAddError(null);
      toast(res.added > 0 ? `已从图片添加 ${res.added} 个单词` : '没有新增单词（可能都已存在）', res.added > 0 ? 'ok' : 'warn');
      reload();
      void refresh();
    } catch (e) {
      const msg = errorMessage(e, '添加图片中的单词失败，请稍后重试');
      toast(msg, 'warn');
      throw e;
    }
  }

  /* ---------- 词表操作 ---------- */

  function toggleSelect(id: number, checked: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id); else next.delete(id);
      return next;
    });
  }

  function toggleAll(checked: boolean) {
    setSelected(checked ? new Set(words.map((w) => w.id)) : new Set());
  }

  function openEditWord(word: CustomWord) {
    setEditing(word);
    setEditHeadword(word.headword);
    setEditPhoneticUs(word.phoneticUs ?? '');
    setEditPhoneticUk(word.phoneticUk ?? '');
    setEditPos(word.pos ?? '');
    setEditMeaning(word.meaningZh ?? '');
    setEditWordError(null);
  }

  async function handleSaveWord() {
    if (!editing || savingWord) return;
    const headword = editHeadword.trim();
    if (!headword) { setEditWordError('请输入单词'); return; }
    const patch: CustomWordPatch = {
      headword,
      phoneticUs: editPhoneticUs.trim(),
      phoneticUk: editPhoneticUk.trim(),
      pos: editPos.trim(),
    };
    const meaning = editMeaning.trim();
    if (meaning) patch.meaningZh = meaning;
    setSavingWord(true);
    setEditWordError(null);
    try {
      await api.updateCustomWord(bankId, editing.id, patch);
      setEditing(null);
      toast('单词已更新', 'ok');
      reload();
    } catch (e) {
      const msg = e instanceof ApiError && e.code === 'DUPLICATE_WORD'
        ? '词库中已存在同名单词，请修改拼写。'
        : errorMessage(e, '保存单词失败，请稍后重试');
      setEditWordError(msg);
    } finally {
      setSavingWord(false);
    }
  }

  async function handleConfirmDelete() {
    const target = confirm;
    if (!target || confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      if (target.kind === 'word') {
        const wordId = target.word.id;
        await api.deleteCustomWord(bankId, wordId);
        setSelected((prev) => {
          if (!prev.has(wordId)) return prev;
          const next = new Set(prev); next.delete(wordId); return next;
        });
        toast('单词已删除', 'ok');
      } else {
        const res = await api.batchDeleteCustomWords(bankId, Array.from(selected));
        setSelected(new Set());
        toast(`已删除 ${res.deleted} 个单词`, 'ok');
      }
      setConfirm(null);
      reload();
      void refresh();
    } catch (e) {
      const msg = e instanceof ApiError && e.code === 'BANK_HAS_ACTIVE_SESSION'
        ? '该词库有进行中的学习、复习或抗遗忘会话，请先完成或结束会话后再删除单词。'
        : errorMessage(e, '删除失败，请稍后重试');
      setConfirmError(msg);
    } finally {
      setConfirmBusy(false);
    }
  }

  async function handleEnrich() {
    if (enriching) return;
    setEnriching(true);
    setEnrichError(null);
    try {
      const res = await api.enrichCustomBank(bankId);
      toast(res.queued > 0 ? `已重新加入补全队列：${res.queued} 个单词` : '没有需要补全的单词', res.queued > 0 ? 'ok' : 'info');
      reload();
    } catch (e) {
      const msg = errorMessage(e, '重试补全失败，请稍后重试');
      setEnrichError(msg);
      toast(msg, 'warn');
    } finally {
      setEnriching(false);
    }
  }

  /* ---------- 导入 / 导出 ---------- */

  async function handleImportFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImportError(null);
    setImportResult(null);
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.json')) setImportFormat('json');
    else if (lower.endsWith('.csv')) setImportFormat('csv');
    else if (lower.endsWith('.txt') || lower.endsWith('.text')) setImportFormat('text');
    setImportFileName(file.name);
    if (file.size > MAX_IMPORT_BYTES) {
      setImportText('');
      setImportError(`文件「${file.name}」超过 2MB 限制，请拆分后导入。`);
      return;
    }
    try {
      const content = await file.text();
      setImportText(content);
      setImportFileName(file.name);
    } catch {
      setImportError('读取文件失败，请重试或直接粘贴文本内容。');
    }
  }

  async function handleImport() {
    if (importing) return;
    if (!importText.trim()) { setImportError('请先选择文件或粘贴要导入的内容。'); return; }
    if (new Blob([importText]).size > MAX_IMPORT_BYTES) { setImportError('导入内容超过 2MB 限制，请拆分后导入。'); return; }
    setImporting(true);
    setImportError(null);
    setImportResult(null);
    try {
      const res = await api.importCustomBank(bankId, importFormat, importText);
      setImportResult(res);
      setImportText('');
      setImportFileName(null);
      toast(res.added > 0 ? `导入完成：新增 ${res.added} 个单词` : '导入完成，没有新增单词', res.added > 0 ? 'ok' : 'warn');
      reload();
      void refresh();
    } catch (e) {
      let msg: string;
      if (e instanceof ApiError && e.code === 'IMPORT_TOO_LARGE') msg = '导入内容过大，请控制在 2MB / 2000 词以内。';
      else if (e instanceof ApiError && e.code === 'IMPORT_INVALID') msg = e.message || '导入内容格式不正确，请检查后重试。';
      else msg = errorMessage(e, '导入失败，请检查文件格式后重试');
      setImportError(msg);
    } finally {
      setImporting(false);
    }
  }

  async function handleExport(format: 'json' | 'csv') {
    if (exporting) return;
    setExporting(format);
    try {
      const { blob, filename } = await api.exportCustomBank(bankId, format);
      saveBlob(blob, filename || `wordbook-${bankId}.${format}`);
      toast(`已导出 ${format.toUpperCase()} 文件`, 'ok');
    } catch (e) {
      toast(errorMessage(e, '导出失败，请稍后重试'), 'warn');
    } finally {
      setExporting(null);
    }
  }

  /* ---------- 渲染 ---------- */

  if (!customBanksEnabled) {
    return (
      <div className="page page--wordbooks">
        <Link to="/wordbooks" className="wb-back"><Glyph name="arrow-left" size={16} /> 词库中心</Link>
        <div className="panel empty-panel" role="status">
          <div className="eyebrow">// FEATURE DISABLED</div>
          <h2>自建词库功能已关闭</h2>
          <p>站点管理员已在后台关闭“自建词库”功能，暂时不能查看或管理自建词库。官方词库与学习功能不受影响。</p>
          <div className="empty-panel__actions"><Link to="/wordbooks" className="btn btn--primary">返回词库中心</Link></div>
        </div>
      </div>
    );
  }

  if (!validId) {
    return (
      <div className="page page--wordbooks">
        <div className="panel empty-panel" role="alert">
          <div className="eyebrow">// NOT FOUND</div>
          <h2>自建词库不存在</h2>
          <p>链接里的词库编号无效。请回到词库中心重新选择。</p>
          <div className="empty-panel__actions"><Link to="/wordbooks" className="btn btn--primary">返回词库中心</Link></div>
        </div>
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="page page--wordbooks">
        <div className="panel empty-panel" role="alert">
          <div className="eyebrow">// NOT FOUND</div>
          <h2>自建词库不存在</h2>
          <p>这个词库可能已被删除，或者不属于当前账号。</p>
          <div className="empty-panel__actions"><Link to="/wordbooks" className="btn btn--primary">返回词库中心</Link></div>
        </div>
      </div>
    );
  }

  if (loading && !detail) {
    return (
      <div className="page page--wordbooks">
        <Link to="/wordbooks" className="wb-back"><Glyph name="arrow-left" size={16} /> 词库中心</Link>
        <div className="page-loading" role="status">
          <span className="skeleton-line" />
          <span className="skeleton-line skeleton-line--short" />
          <p>正在载入词库…</p>
        </div>
      </div>
    );
  }

  if (loadError && !detail) {
    return (
      <div className="page page--wordbooks">
        <Link to="/wordbooks" className="wb-back"><Glyph name="arrow-left" size={16} /> 词库中心</Link>
        <div className="panel empty-panel" role="alert">
          <div className="eyebrow">// ERROR</div>
          <h2>词库加载失败</h2>
          <p>{loadError}</p>
          <div className="empty-panel__actions">
            <button type="button" className="btn btn--primary" onClick={reload}><Glyph name="refresh" size={16} /> 重试</button>
            <Link to="/wordbooks" className="btn btn--secondary">返回词库中心</Link>
          </div>
        </div>
      </div>
    );
  }

  if (!detail) return null;

  const bank = detail.bank;
  const rangeStart = detail.words.length === 0 ? 0 : offset + 1;
  const rangeEnd = offset + detail.words.length;
  const batchCount = selected.size;
  const hasFailedOnPage = detail.words.some((w) => w.enrichmentStatus === 'failed');

  return (
    <div className="page page--wordbooks wb-detail">
      <header className="page-heading">
        <div className="wb-detail__heading">
          <Link to="/wordbooks" className="wb-back"><Glyph name="arrow-left" size={16} /> 词库中心</Link>
          <div className="eyebrow">// CUSTOM WORDBANK</div>
          <h1 className="page-heading__title">{bank.title}</h1>
          <p className="page-heading__desc">{bank.description || '这个词库还没有简介。'}</p>
          <div className="wb-detail__badges">
            <span className="badge badge--quiet">自建词库</span>
            {isCurrent && <span className="badge badge--ok">当前使用</span>}
          </div>
        </div>
        <div className="page-heading__actions">
          {!isCurrent && (
            <button type="button" className="btn btn--primary" disabled={settingCurrent} aria-busy={settingCurrent || undefined} onClick={() => void handleSetCurrent()}>
              <Glyph name="check" size={16} /> {settingCurrent ? '切换中…' : '设为当前'}
            </button>
          )}
          <button type="button" className="btn btn--secondary" onClick={openEditBank}><Glyph name="edit" size={16} /> 编辑信息</button>
          <button type="button" className="btn btn--ghost wb-danger" onClick={() => { setDeleteBankError(null); setDeleteBankOpen(true); }}><Glyph name="trash" size={16} /> 删除词库</button>
        </div>
      </header>

      <section className="wb-stats" aria-label="词库概况">
        <div><span className="eyebrow">// TOTAL</span><strong>{detail.total}</strong><span>词数</span></div>
        <div><span className="eyebrow">// FILTERED</span><strong>{detail.filteredTotal}</strong><span>{q ? '筛选结果' : '可显示'}</span></div>
        <div><span className="eyebrow">// PENDING</span><strong>{detail.pendingEnrichment}</strong><span>待补全</span></div>
        <div><span className="eyebrow">// PAGE</span><strong>{detail.words.length}</strong><span>本页显示</span></div>
      </section>

      {loadError && <div className="callout callout--warn wb-inline-error" role="alert"><div><div className="eyebrow">// LOAD ERROR</div><p>{loadError}</p></div></div>}
      {(detail.pendingEnrichment > 0 || hasFailedOnPage) && (
        <p className="wb-enrich-note">
          <Glyph name="sparkles" size={15} />
          {detail.pendingEnrichment > 0
            ? `还有 ${detail.pendingEnrichment} 个单词待补全音标与释义：新词会在后台自动补全，失败的词可点击「重试补全」。`
            : '当前页有补全失败的单词，可点击「重试补全」重新加入补全队列。'}
        </p>
      )}

      <section className="panel wb-panel" aria-labelledby="wb-add-title">
        <header className="panel__head">
          <div><div className="eyebrow">// ADD WORDS</div><h2 id="wb-add-title" className="panel__title">添加单词</h2></div>
          {aiImageEnabled ? (
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setImageOpen(true)}><Glyph name="image" size={16} /> 图片识图加词</button>
          ) : (
            <span className="badge badge--quiet">AI 识图已关闭</span>
          )}
        </header>
        <div className="wb-add__body">
          <label className="field">
            <span className="field__label">粘贴或输入单词 <em>ONE PER LINE</em></span>
            <textarea
              className="input wb-textarea"
              value={text}
              onChange={(e) => { setText(e.target.value); if (addError) setAddError(null); }}
              placeholder={'apple\nbanana, orange\nwell-known'}
              spellCheck={false}
              aria-label="要添加的单词"
            />
            <span className="field__hint">每行一个单词，也可用逗号、分号或空格分隔；多个词会分别识别，只接受英文单词（可含连字符或撇号），数字等非英文内容会被忽略。单次最多 {MAX_ADD_WORDS} 个，库中已存在的词自动跳过。</span>
          </label>
          {!aiImageEnabled && (
            <p className="field__hint">图片识图功能已被站点管理员关闭；可改用文本添加、导入或导出。浏览器本地已有的 AI 配置不会被删除。</p>
          )}
          {text.trim() !== '' && (
            <div className="wb-preview" aria-live="polite">
              <div className="wb-preview__stats">
                <span>有效 <strong>{parsed.words.length}</strong></span>
                <span>重复 <strong>{parsed.duplicates.length}</strong></span>
                <span>无效 <strong>{parsed.invalid.length}</strong></span>
              </div>
              {parsed.words.length > 0 && (
                <div className="wb-chips">
                  {parsed.words.slice(0, 80).map((w) => <span key={w} className="wb-chip">{w}</span>)}
                  {parsed.words.length > 80 && <span className="wb-chip wb-chip--more">… 还有 {parsed.words.length - 80} 个</span>}
                </div>
              )}
              {parsed.invalid.length > 0 && (
                <div className="wb-chips">
                  {parsed.invalid.slice(0, 20).map((w, i) => <span key={i} className="wb-chip wb-chip--invalid" title="不是单个英文单词，已忽略">{w}</span>)}
                  {parsed.invalid.length > 20 && <span className="wb-chip wb-chip--more">… 还有 {parsed.invalid.length - 20} 个</span>}
                </div>
              )}
              {parsed.words.length === 0 && <p className="field__hint">没有可添加的有效单词：只接受英文单词（可含连字符或撇号），数字等非英文内容会被忽略。</p>}
              {parsed.words.length > MAX_ADD_WORDS && <p className="form__error" role="alert">单次最多添加 {MAX_ADD_WORDS} 个单词，当前 {parsed.words.length} 个，请分批添加。</p>}
            </div>
          )}
          {addError && <p className="form__error" role="alert">{addError}</p>}
          <div className="wb-add__actions">
            <button type="button" className="btn btn--primary" disabled={adding || parsed.words.length === 0 || parsed.words.length > MAX_ADD_WORDS} aria-busy={adding || undefined} onClick={() => void handleAddText()}>
              {adding ? '添加中…' : `确认添加${parsed.words.length > 0 ? ` ${parsed.words.length} 词` : ''}`}
            </button>
            {text !== '' && <button type="button" className="btn btn--ghost" disabled={adding} onClick={() => { setText(''); setAddError(null); }}>清空</button>}
          </div>
          {addResult && <WordResultSummary title="ADD RESULT" result={addResult} />}
        </div>
      </section>

      <div className="wb-two">
        <section className="panel wb-panel" aria-labelledby="wb-import-title">
          <header className="panel__head">
            <div><div className="eyebrow">// IMPORT</div><h2 id="wb-import-title" className="panel__title">导入词表</h2></div>
          </header>
          <div className="wb-import">
            <div className="segmented" role="tablist" aria-label="导入格式">
              {(['json', 'csv', 'text'] as const).map((f) => (
                <button key={f} type="button" role="tab" aria-selected={importFormat === f} className={importFormat === f ? 'is-active' : ''} onClick={() => { setImportFormat(f); setImportError(null); }}>{FORMAT_LABEL[f]}</button>
              ))}
            </div>
            <div className="wb-file">
              <label className="btn btn--secondary btn--sm wb-file__btn">
                <Glyph name="upload" size={16} /> 选择文件
                <input type="file" accept=".json,.csv,.txt,text/plain,application/json,text/csv" className="sr-only" onChange={(e) => void handleImportFile(e)} />
              </label>
              <span className="field__hint">{importFileName ? `已读取：${importFileName}` : '选择 .json / .csv / .txt 文件，或在下方直接粘贴内容'}</span>
            </div>
            <label className="field">
              <span className="sr-only">导入内容（{FORMAT_LABEL[importFormat]}）</span>
              <textarea
                className="input wb-textarea"
                value={importText}
                onChange={(e) => { setImportText(e.target.value); if (importError) setImportError(null); }}
                placeholder={IMPORT_PLACEHOLDER[importFormat]}
                spellCheck={false}
              />
            </label>
            {importText !== '' && (
              <span className={`field__hint${importTooLarge ? ' wb-text-danger' : ''}`}>当前内容 {(importBytes / 1024).toFixed(1)} KB / 2 MB 上限</span>
            )}
            {importError && <p className="form__error" role="alert">{importError}</p>}
            <div className="wb-add__actions">
              <button type="button" className="btn btn--primary" disabled={importing || !importText.trim() || importTooLarge} aria-busy={importing || undefined} onClick={() => void handleImport()}>
                {importing ? '导入中…' : '开始导入'}
              </button>
              {(importText !== '' || importFileName) && (
                <button type="button" className="btn btn--ghost" disabled={importing} onClick={() => { setImportText(''); setImportFileName(null); setImportError(null); }}>清空</button>
              )}
            </div>
            {importResult && <WordResultSummary title="IMPORT RESULT" result={importResult} />}
            <ul className="wb-limits">
              <li><strong>JSON</strong>：<code>{'{ "words": [...] }'}</code> 或数组，元素可以是字符串或带 headword / meaningZh / phoneticUs / phoneticUk / pos 的对象。</li>
              <li><strong>CSV</strong>：表头 <code>headword,phoneticUs,phoneticUk,pos,meaningZh</code>，支持带引号与换行。</li>
              <li><strong>文本</strong>：与上方文本加词相同的规则。</li>
              <li>单次最多 <strong>2000</strong> 词、内容不超过 <strong>2 MB</strong>；重复词自动跳过，只合并进当前词库。</li>
            </ul>
          </div>
        </section>

        <section className="panel wb-panel" aria-labelledby="wb-export-title">
          <header className="panel__head">
            <div><div className="eyebrow">// EXPORT</div><h2 id="wb-export-title" className="panel__title">导出词表</h2></div>
          </header>
          <p className="wb-panel-desc">把当前词库导出为文件，可用于备份，或导入到其他自建词库。</p>
          <dl className="kv wb-export__kv">
            <div><dt>JSON</dt><dd>标题、简介、导出时间与单词列表</dd></div>
            <div><dt>CSV</dt><dd>UTF-8 BOM；列为 headword, phoneticUs, phoneticUk, pos, meaningZh</dd></div>
            <div><dt>范围</dt><dd>整本词库（不受搜索与分页影响）</dd></div>
          </dl>
          <div className="wb-export__actions">
            <button type="button" className="btn btn--secondary" disabled={exporting !== null} aria-busy={exporting === 'json' || undefined} onClick={() => void handleExport('json')}>
              <Glyph name="download" size={16} /> {exporting === 'json' ? '导出中…' : '导出 JSON'}
            </button>
            <button type="button" className="btn btn--secondary" disabled={exporting !== null} aria-busy={exporting === 'csv' || undefined} onClick={() => void handleExport('csv')}>
              <Glyph name="download" size={16} /> {exporting === 'csv' ? '导出中…' : '导出 CSV'}
            </button>
          </div>
        </section>
      </div>

      <section className="panel wb-panel" aria-labelledby="wb-words-title">
        <header className="panel__head wb-words__head">
          <div>
            <div className="eyebrow">// WORDS</div>
            <h2 id="wb-words-title" className="panel__title">词表</h2>
            <p className="wb-panel-desc">共 {detail.total} 词{q ? `，筛选出 ${detail.filteredTotal} 词` : ''}。新词补全完成前标记为「待补全」；补全失败或卡住的词可点击「重试补全」重新入队。</p>
          </div>
          <button type="button" className="btn btn--secondary btn--sm" disabled={enriching || listLoading} aria-busy={enriching || undefined} onClick={() => void handleEnrich()}>
            <Glyph name="sparkles" size={16} /> {enriching ? '提交中…' : detail.pendingEnrichment > 0 ? `重试补全（${detail.pendingEnrichment}）` : '重试补全'}
          </button>
        </header>
        {enrichError && <p className="form__error wb-inline-error" role="alert">{enrichError}</p>}

        <div className="wb-listbar">
          <label className="wb-search">
            <Glyph name="search" size={17} />
            <span className="sr-only">搜索单词或释义</span>
            <input className="input" type="search" value={qInput} onChange={(e) => setQInput(e.target.value)} placeholder="搜索单词或释义" />
          </label>
          <div className="wb-limit">
            <span className="eyebrow">// 每页</span>
            <SelectMenu
              compact
              value={String(limit)}
              options={LIMIT_OPTIONS.map((n) => ({ value: String(n), label: String(n) }))}
              onChange={(value) => { setLimit(Number(value)); setOffset(0); }}
              ariaLabel="每页显示数量"
            />
          </div>
          <button type="button" className="icon-btn wb-refresh" onClick={reload} disabled={listLoading} aria-label="刷新词表" title="刷新词表"><Glyph name="refresh" size={18} /></button>
        </div>
        {q && (
          <div className="wb-search-note">
            <span>正在筛选「{q}」：{detail.filteredTotal} 个结果</span>
            <button type="button" className="text-link" onClick={() => { setQInput(''); setQ(''); setOffset(0); }}>清除搜索</button>
          </div>
        )}

        {detail.words.length > 0 ? (
          <>
            <div className="wb-batchbar">
              <label className="checkbox wb-checkall">
                <input ref={selectAllRef} type="checkbox" checked={allSelected} onChange={(e) => toggleAll(e.target.checked)} />
                <span>全选本页</span>
              </label>
              {batchCount > 0 ? (
                <>
                  <span className="wb-batchbar__count">已选 <strong>{batchCount}</strong> 个</span>
                  <button type="button" className="btn btn--secondary btn--sm wb-danger" onClick={() => { setConfirmError(null); setConfirm({ kind: 'batch' }); }}><Glyph name="trash" size={15} /> 删除所选</button>
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => setSelected(new Set())}>取消选择</button>
                </>
              ) : (
                <span className="wb-batchbar__hint">勾选单词后可批量删除</span>
              )}
              {listLoading && <span className="wb-listbar__loading" role="status">刷新中…</span>}
            </div>
            <ul className="wb-words">
              {detail.words.map((word) => (
                <li key={word.id} className={`wb-word${selected.has(word.id) ? ' is-selected' : ''}`}>
                  <label className="wb-word__check">
                    <span className="sr-only">选择 {word.headword}</span>
                    <input type="checkbox" checked={selected.has(word.id)} onChange={(e) => toggleSelect(word.id, e.target.checked)} />
                  </label>
                  <div className="wb-word__main">
                    <div className="wb-word__head">
                      <strong className="wb-word__hw">{word.headword}</strong>
                      {(word.phoneticUs || word.phoneticUk) && (
                        <span className="wb-word__phon">
                          {word.phoneticUs && word.phoneticUk
                            ? `US ${word.phoneticUs} · UK ${word.phoneticUk}`
                            : word.phoneticUs || word.phoneticUk}
                        </span>
                      )}
                      {word.pos && <span className="wb-word__pos">{word.pos}</span>}
                      <span className={ENRICH_CLASS[word.enrichmentStatus] ?? 'wb-chip'}>{ENRICH_LABEL[word.enrichmentStatus] ?? word.enrichmentStatus}</span>
                    </div>
                    <p className={`wb-word__zh${word.meaningZh ? '' : ' is-empty'}`}>
                      {word.meaningZh || (word.enrichmentStatus === 'pending' ? '释义补全中…' : word.enrichmentStatus === 'failed' ? '补全失败，暂无释义' : '暂无释义')}
                    </p>
                  </div>
                  <div className="wb-word__actions">
                    <button type="button" className="icon-btn" onClick={() => openEditWord(word)} aria-label={`编辑 ${word.headword}`} title="编辑"><Glyph name="edit" size={17} /></button>
                    <button type="button" className="icon-btn wb-icon-danger" onClick={() => { setConfirmError(null); setConfirm({ kind: 'word', word }); }} aria-label={`删除 ${word.headword}`} title="删除"><Glyph name="trash" size={17} /></button>
                  </div>
                </li>
              ))}
            </ul>
            <div className="wb-pager">
              <span className="wb-pager__info">第 {rangeStart}–{rangeEnd} 条 / 共 {detail.filteredTotal} 条</span>
              <div className="wb-pager__actions">
                <button type="button" className="btn btn--secondary btn--sm" disabled={offset <= 0 || listLoading} onClick={() => setOffset(Math.max(0, offset - limit))}><Glyph name="chevron-left" size={15} /> 上一页</button>
                <button type="button" className="btn btn--secondary btn--sm" disabled={offset + limit >= detail.filteredTotal || listLoading} onClick={() => setOffset(offset + limit)}>下一页 <Glyph name="chevron-right" size={15} /></button>
              </div>
            </div>
          </>
        ) : (
          <div className="wb-empty">
            {q ? (
              <>
                <Glyph name="search" size={22} />
                <strong>没有找到匹配「{q}」的单词</strong>
                <p>换个关键词，或清除搜索查看全部单词。</p>
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => { setQInput(''); setQ(''); setOffset(0); }}>清除搜索</button>
              </>
            ) : (
              <>
                <Glyph name="book" size={22} />
                <strong>这个词库还没有单词</strong>
                <p>{aiImageEnabled ? '在上方粘贴单词列表，或使用图片识图、导入 JSON / CSV 词表。' : '在上方粘贴单词列表，或导入 JSON / CSV 词表。'}</p>
              </>
            )}
          </div>
        )}
      </section>

      {aiImageEnabled && imageOpen && (
        <Suspense fallback={<div className="page-loading" role="status">正在加载图片识图…</div>}>
          <LazyImageExtractDialog
            open={imageOpen}
            onClose={() => setImageOpen(false)}
            onAddWords={handleAddFromImage}
            existingWords={existingWords}
          />
        </Suspense>
      )}

      <Modal
        open={editBankOpen}
        title="编辑词库信息"
        eyebrow="// EDIT WORDBANK"
        size="sm"
        onClose={() => { if (!savingBank) setEditBankOpen(false); }}
        footer={(
          <>
            <button type="button" className="btn btn--ghost" disabled={savingBank} onClick={() => setEditBankOpen(false)}>取消</button>
            <button type="submit" form="wb-edit-bank-form" className="btn btn--primary" disabled={savingBank} aria-busy={savingBank || undefined}>{savingBank ? '保存中…' : '保存'}</button>
          </>
        )}
      >
        <form id="wb-edit-bank-form" className="form" onSubmit={(e) => { e.preventDefault(); void handleSaveBank(); }}>
          <label className="field">
            <span className="field__label">词库名称 <em>TITLE</em></span>
            <input className="input" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} maxLength={80} autoComplete="off" required />
            <span className="field__hint">{editTitle.trim().length} / 80 个字符</span>
          </label>
          <label className="field">
            <span className="field__label">简介 <em>DESCRIPTION</em></span>
            <textarea className="input wb-textarea wb-textarea--short" value={editDesc} onChange={(e) => setEditDesc(e.target.value)} maxLength={500} placeholder="这个词库准备装什么词？" />
            <span className="field__hint">{editDesc.length} / 500 个字符</span>
          </label>
          {editBankError && <p className="form__error" role="alert">{editBankError}</p>}
        </form>
      </Modal>

      <Modal
        open={deleteBankOpen}
        title="删除自建词库"
        eyebrow="// DELETE WORDBANK"
        size="sm"
        onClose={() => { if (!deletingBank) setDeleteBankOpen(false); }}
        footer={(
          <>
            <button type="button" className="btn btn--ghost" disabled={deletingBank} onClick={() => setDeleteBankOpen(false)}>取消</button>
            <button type="button" className="btn btn--primary wb-btn-danger" disabled={deletingBank} aria-busy={deletingBank || undefined} onClick={() => void handleDeleteBank()}>{deletingBank ? '删除中…' : '确认删除'}</button>
          </>
        )}
      >
        <div className="form">
          <p>确定删除自建词库「<strong>{bank.title}</strong>」吗？</p>
          <p className="field__hint">词库中的 {detail.total} 个单词以及相关的学习、复习进度会一并删除，且无法恢复。如果它是当前词库，系统会自动切换到其他可用词库。</p>
          {deleteBankError && <p className="form__error" role="alert">{deleteBankError}</p>}
        </div>
      </Modal>

      <Modal
        open={editing !== null}
        title="编辑单词"
        eyebrow="// EDIT WORD"
        size="md"
        onClose={() => { if (!savingWord) setEditing(null); }}
        footer={(
          <>
            <button type="button" className="btn btn--ghost" disabled={savingWord} onClick={() => setEditing(null)}>取消</button>
            <button type="submit" form="wb-edit-word-form" className="btn btn--primary" disabled={savingWord} aria-busy={savingWord || undefined}>{savingWord ? '保存中…' : '保存'}</button>
          </>
        )}
      >
        <form id="wb-edit-word-form" className="form" onSubmit={(e) => { e.preventDefault(); void handleSaveWord(); }}>
          <label className="field">
            <span className="field__label">单词 <em>HEADWORD</em></span>
            <input className="input" value={editHeadword} onChange={(e) => setEditHeadword(e.target.value)} maxLength={64} required autoComplete="off" spellCheck={false} />
            <span className="field__hint">只接受单个英文单词（可含连字符或撇号）；修改拼写会重新校验本库唯一性。</span>
          </label>
          <div className="wb-form-grid">
            <label className="field"><span className="field__label">美式音标 <em>US</em></span><input className="input" value={editPhoneticUs} onChange={(e) => setEditPhoneticUs(e.target.value)} placeholder="/ˈæpl/" autoComplete="off" /></label>
            <label className="field"><span className="field__label">英式音标 <em>UK</em></span><input className="input" value={editPhoneticUk} onChange={(e) => setEditPhoneticUk(e.target.value)} placeholder="/ˈæpl/" autoComplete="off" /></label>
            <label className="field"><span className="field__label">词性 <em>POS</em></span><input className="input" value={editPos} onChange={(e) => setEditPos(e.target.value)} placeholder="n. / v. / adj." autoComplete="off" /></label>
          </div>
          <label className="field">
            <span className="field__label">中文释义 <em>MEANING</em></span>
            <textarea className="input wb-textarea wb-textarea--short" value={editMeaning} onChange={(e) => setEditMeaning(e.target.value)} placeholder="填写释义后，补全状态会标记为「已补全」" />
          </label>
          {editWordError && <p className="form__error" role="alert">{editWordError}</p>}
        </form>
      </Modal>

      <Modal
        open={confirm !== null}
        title={confirm?.kind === 'batch' ? '删除所选单词' : '删除单词'}
        eyebrow="// DELETE WORDS"
        size="sm"
        onClose={() => { if (!confirmBusy) setConfirm(null); }}
        footer={(
          <>
            <button type="button" className="btn btn--ghost" disabled={confirmBusy} onClick={() => setConfirm(null)}>取消</button>
            <button type="button" className="btn btn--primary wb-btn-danger" disabled={confirmBusy} aria-busy={confirmBusy || undefined} onClick={() => void handleConfirmDelete()}>
              {confirmBusy ? '删除中…' : confirm?.kind === 'batch' ? `删除 ${batchCount} 个` : '确认删除'}
            </button>
          </>
        )}
      >
        {confirm?.kind === 'batch' ? (
          <div className="form">
            <p>确定删除所选的 <strong>{batchCount}</strong> 个单词吗？</p>
            <p className="field__hint">删除后这些单词的学习与复习记录也会一并移除，且无法恢复。</p>
            {confirmError && <p className="form__error" role="alert">{confirmError}</p>}
          </div>
        ) : confirm ? (
          <div className="form">
            <p>确定删除单词「<strong>{confirm.word.headword}</strong>」吗？</p>
            <p className="field__hint">删除后该词的学习与复习记录也会一并移除，且无法恢复。</p>
            {confirmError && <p className="form__error" role="alert">{confirmError}</p>}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
