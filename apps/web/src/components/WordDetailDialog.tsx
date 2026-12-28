import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api/client';
import type { DictionaryResult, QuickLookupResult, Word } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { stopWordAudio } from '../lib/audio';
import { Modal } from './Modal';
import { Glyph } from './Glyph';
import { WordAudioButton } from './WordAudioButton';
import { ExampleSentence } from './ExampleSentence';
import { WordQuickInfo, type LookupMarkState, type QuickLookupStatus } from './WordQuickInfo';
import { useToast } from './Toast';

const SOURCE_LABEL: Record<string, string> = { iciba: '爱词霸', baidu: '百度', youdao: '有道', local: '本地词库' };
const QUICK_CACHE_MAX = 50;
const MAX_ENTRY_DEPTH = 10;

function cacheGetLru(cache: Map<string, QuickLookupResult>, key: string): QuickLookupResult | undefined {
  const value = cache.get(key);
  if (value) {
    cache.delete(key);
    cache.set(key, value);
  }
  return value;
}

function cacheSetLru(cache: Map<string, QuickLookupResult>, key: string, value: QuickLookupResult): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > QUICK_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

interface RootEntry { key: 'root'; kind: 'root'; word: string }
interface QuickEntry { key: string; kind: 'quick'; word: string; result: QuickLookupResult }
type DetailEntry = RootEntry | QuickEntry;

interface SelectedWord {
  word: string;
  cacheKey: string;
  anchor: HTMLButtonElement;
  exampleIndex: number;
  tokenIndex: number;
  detailKey: string;
  selectionKey: number;
}

export interface WordDetailDialogProps {
  word: Word | null;
  open: boolean;
  onClose: () => void;
  /** Optional: lets a learning page update its local word mark state after a star toggle. */
  onMarkChange?: (wordId: number, marked: boolean) => void;
}

export function WordDetailDialog({ word, open, onClose, onMarkChange }: WordDetailDialogProps) {
  if (!open || !word) return null;
  return <WordDetailContent key={`${word.id}:${word.headword}`} word={word} onClose={onClose} onMarkChange={onMarkChange} />;
}

function WordDetailContent({ word, onClose, onMarkChange }: {
  word: Word;
  onClose: () => void;
  onMarkChange?: (wordId: number, marked: boolean) => void;
}) {
  const { settings } = useAuth();
  const toast = useToast();

  const rootEntry: RootEntry = { key: 'root', kind: 'root', word: word.headword };
  const [entries, setEntries] = useState<DetailEntry[]>(() => [rootEntry]);
  const current: DetailEntry = entries[entries.length - 1] ?? rootEntry;

  const contentRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const pendingFocusRef = useRef<'open' | 'back' | null>(null);

  /* ---------- main word lookup (existing behaviour) ---------- */
  const [rootResult, setRootResult] = useState<DictionaryResult | null>(null);
  const [rootLoading, setRootLoading] = useState(true);
  const [rootError, setRootError] = useState<string | null>(null);
  const [rootTick, setRootTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setRootLoading(true); setRootError(null); setRootResult(null);
    api.lookup(word.headword, settings?.explainSource ?? 'auto', settings?.accent ?? 'us')
      .then((data) => { if (!cancelled) setRootResult(data); })
      .catch((e) => {
        if (cancelled) return;
        setRootError(e instanceof ApiError ? e.message : '释义加载失败，请稍后重试');
      })
      .finally(() => { if (!cancelled) setRootLoading(false); });
    return () => { cancelled = true; };
  }, [word.headword, settings?.explainSource, settings?.accent, rootTick]);

  /* ---------- mark state ---------- */
  const [rootMark, setRootMark] = useState<LookupMarkState | null>(() => (
    word.marked !== undefined ? { wordId: word.id, marked: word.marked } : null
  ));
  const [markBusy, setMarkBusy] = useState(false);
  const markBusyRef = useRef(false);

  useEffect(() => {
    setRootMark(word.marked !== undefined ? { wordId: word.id, marked: word.marked } : null);
  }, [word.id, word.marked]);

  /* ---------- example-word quick lookup ---------- */
  const [selected, setSelected] = useState<SelectedWord | null>(null);
  const [quickStatus, setQuickStatus] = useState<QuickLookupStatus>('loading');
  const [quickResult, setQuickResult] = useState<QuickLookupResult | null>(null);
  const [quickError, setQuickError] = useState<string | null>(null);
  const [quickRetry, setQuickRetry] = useState(0);
  const cacheRef = useRef(new Map<string, QuickLookupResult>());
  const selectionSeq = useRef(0);
  const anchorRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!selected) {
      setQuickResult(null); setQuickError(null); setQuickStatus('loading');
      return;
    }
    const cached = cacheGetLru(cacheRef.current, selected.cacheKey);
    if (cached) {
      setQuickResult(cached); setQuickError(null); setQuickStatus('ready');
      if (cached.mark && cached.mark.wordId === word.id) setRootMark({ wordId: cached.mark.wordId, marked: cached.mark.marked });
      return;
    }
    let cancelled = false;
    setQuickResult(null); setQuickError(null); setQuickStatus('loading');
    api.quickLookup(selected.word)
      .then((res) => {
        if (cancelled) return;
        cacheSetLru(cacheRef.current, selected.cacheKey, res);
        setQuickResult(res); setQuickStatus('ready');
        if (res.mark && res.mark.wordId === word.id) setRootMark({ wordId: res.mark.wordId, marked: res.mark.marked });
      })
      .catch((e) => {
        if (cancelled) return;
        if (e instanceof ApiError && (e.status === 404 || e.code === 'WORD_NOT_FOUND')) {
          setQuickStatus('notfound'); setQuickError(null);
        } else {
          setQuickStatus('error'); setQuickError(e instanceof ApiError ? e.message : '查询失败，请稍后重试');
        }
      });
    return () => { cancelled = true; };
  }, [selected, quickRetry, word.id]);

  /* ---------- navigation / focus / scroll ---------- */
  const currentKey = current.key;
  useEffect(() => () => { cacheRef.current.clear(); stopWordAudio(); }, []);

  const prevKeyRef = useRef(currentKey);
  useEffect(() => {
    if (prevKeyRef.current !== currentKey) {
      prevKeyRef.current = currentKey;
      stopWordAudio();
    }
  }, [currentKey]);

  useEffect(() => {
    const scroller = contentRef.current?.closest<HTMLElement>('.modal__body');
    if (scroller) scroller.scrollTop = 0;
  }, [currentKey]);

  useEffect(() => {
    const mode = pendingFocusRef.current;
    if (!mode) return;
    pendingFocusRef.current = null;
    if (entries.length > 1 && backRef.current) backRef.current.focus();
    else if (mode === 'back') contentRef.current?.focus();
  }, [entries]);

  function resetQuick() {
    setSelected(null); setQuickResult(null); setQuickError(null); setQuickStatus('loading');
  }

  function handleClose() {
    stopWordAudio();
    onClose();
  }

  function closeQuick(returnFocus: boolean) {
    if (returnFocus) anchorRef.current?.focus();
    anchorRef.current = null;
    resetQuick();
  }

  function selectWord(token: string, tokenIndex: number, anchor: HTMLButtonElement, exampleIndex: number, detailKey: string) {
    const cacheKey = token.trim().toLowerCase();
    const cached = cacheGetLru(cacheRef.current, cacheKey);
    anchorRef.current = anchor;
    selectionSeq.current += 1;
    setQuickResult(cached ?? null);
    setQuickError(null);
    setQuickStatus(cached ? 'ready' : 'loading');
    setSelected({ word: token, cacheKey, anchor, exampleIndex, tokenIndex, detailKey, selectionKey: selectionSeq.current });
  }

  function openDetail(result: QuickLookupResult) {
    const clickedWord = selected?.word || result.queriedWord || result.matchedWord || '';
    pendingFocusRef.current = 'open';
    anchorRef.current = null;
    stopWordAudio();
    resetQuick();
    const newEntry: QuickEntry = {
      key: `quick:${selectionSeq.current}:${result.queriedWord || result.matchedWord || clickedWord}`,
      kind: 'quick',
      word: clickedWord,
      result,
    };
    setEntries((prev) => {
      if (prev.length < MAX_ENTRY_DEPTH) return [...prev, newEntry];
      // 超过深度上限时保留根词并淘汰最早一层速查历史。
      return [prev[0]!, ...prev.slice(-(MAX_ENTRY_DEPTH - 2)), newEntry];
    });
  }

  function goBack() {
    if (entries.length <= 1) return;
    pendingFocusRef.current = 'back';
    anchorRef.current = null;
    stopWordAudio();
    resetQuick();
    setEntries((prev) => prev.slice(0, -1));
  }

  function applyMark(wordId: number, marked: boolean) {
    const patch = (result: QuickLookupResult | null): QuickLookupResult | null => (
      result && result.mark && result.mark.wordId === wordId
        ? { ...result, mark: { ...result.mark, marked } }
        : result
    );
    setQuickResult((prev) => patch(prev));
    for (const [key, value] of cacheRef.current) {
      const next = patch(value);
      if (next && next !== value) cacheRef.current.set(key, next);
    }
    setEntries((prev) => prev.map((entry) => (
      entry.kind === 'quick' ? { ...entry, result: patch(entry.result) ?? entry.result } : entry
    )));
    setRootMark((prev) => (prev && prev.wordId === wordId ? { ...prev, marked } : prev));
  }

  async function toggleMark(mark: LookupMarkState) {
    if (markBusyRef.current) return;
    markBusyRef.current = true;
    setMarkBusy(true);
    const next = !mark.marked;
    // Optimistic: flip the star immediately, then reconcile with the server response.
    applyMark(mark.wordId, next);
    onMarkChange?.(mark.wordId, next);
    try {
      const res = await api.markWord(mark.wordId, next);
      applyMark(res.wordId, res.marked);
      onMarkChange?.(res.wordId, res.marked);
      toast(res.marked ? '已标为重点' : '已取消重点', 'ok');
    } catch (e) {
      // Roll back the optimistic state; the server still has the previous mark.
      applyMark(mark.wordId, mark.marked);
      onMarkChange?.(mark.wordId, mark.marked);
      toast(e instanceof ApiError ? e.message : '重点标记保存失败，请稍后重试', 'warn');
    } finally {
      markBusyRef.current = false;
      setMarkBusy(false);
    }
  }

  /* ---------- view data for the current detail target ---------- */
  const displayedResult = current.kind === 'root' ? rootResult : current.result;
  const displayedLoading = current.kind === 'root' ? rootLoading : false;
  const displayedError = current.kind === 'root' ? rootError : null;
  const currentMark: LookupMarkState | null = current.kind === 'root' ? rootMark : (current.result.mark ?? null);
  const audioWord = current.kind === 'root' ? word.headword : (current.result.matchedWord || current.word);
  const phoneticUs = current.kind === 'root' ? (word.phoneticUs ?? rootResult?.phoneticUs ?? null) : current.result.phoneticUs;
  const phoneticUk = current.kind === 'root' ? (word.phoneticUk ?? rootResult?.phoneticUk ?? null) : current.result.phoneticUk;
  const phonetic = current.kind === 'root' ? (rootResult?.phonetic ?? null) : current.result.phonetic;
  const lemmaNote = current.kind === 'quick' && current.result.lemmaFallback && current.result.matchedWord ? current.result.matchedWord : null;
  const prevWord = entries.length > 1 ? entries[entries.length - 2].word : null;

  return (
    <>
      <Modal
        open
        title={current.word}
        eyebrow={current.kind === 'root' ? '// DICTIONARY · 详细解释' : '// DICTIONARY · 例句查词'}
        onClose={handleClose}
        onEscape={() => {
          if (selected) { closeQuick(true); return true; }
          return false;
        }}
        size="md"
        footer={<button type="button" className="btn btn--primary" onClick={handleClose}>知道了</button>}
      >
        <div
          className="dict"
          ref={contentRef}
          role="region"
          aria-label={`${current.word} 词典释义`}
          tabIndex={-1}
        >
          {entries.length > 1 && (
            <div className="dict__nav">
              <button
                ref={backRef}
                type="button"
                className="btn btn--sm btn--ghost dict__back"
                onClick={goBack}
                title={prevWord ? `返回 ${prevWord}` : undefined}
              >
                <Glyph name="arrow-left" size={16} /> {entries.length === 2 ? '返回原词' : '返回上一词'}
              </button>
              {prevWord && <span className="dict__nav-prev">上一词 / {prevWord}</span>}
            </div>
          )}

          <div className="dict__head">
            {(phoneticUs || phoneticUk || phonetic) && (
              <div className="dict__phonetics">
                {phoneticUs && (
                  <span className="dict__phonetic-item">
                    <span className="dict__phonetic-label">美</span> /{phoneticUs}/
                    <WordAudioButton word={audioWord} accent="us" size={16} ariaLabel={`播放 ${audioWord} 的美音`} />
                  </span>
                )}
                {phoneticUk && (
                  <span className="dict__phonetic-item">
                    <span className="dict__phonetic-label">英</span> /{phoneticUk}/
                    <WordAudioButton word={audioWord} accent="uk" size={16} ariaLabel={`播放 ${audioWord} 的英音`} />
                  </span>
                )}
                {!phoneticUs && !phoneticUk && phonetic && (
                  <span className="dict__phonetic-item">
                    <span className="dict__phonetic-label">音标</span> /{phonetic}/
                    <WordAudioButton word={audioWord} accent={settings?.accent ?? 'us'} size={16} ariaLabel={`播放 ${audioWord} 的读音`} />
                  </span>
                )}
              </div>
            )}
            {currentMark && (
              <button
                type="button"
                className={`lookup-mark dict__mark${currentMark.marked ? ' is-on' : ''}`}
                aria-pressed={currentMark.marked}
                aria-label={currentMark.marked ? `取消 ${current.word} 的重点标记` : `把 ${current.word} 标为重点`}
                disabled={markBusy}
                onClick={() => void toggleMark(currentMark)}
              >
                <Glyph name="star" size={16} />
                <span>{currentMark.marked ? '取消重点' : '标为重点'}</span>
              </button>
            )}
          </div>

          {lemmaNote && <div className="dict__lemma">按原形 {lemmaNote} 查询</div>}

          {displayedLoading && (
            <div className="dict__loading" role="status">
              <span className="skeleton-line" /><span className="skeleton-line skeleton-line--short" />
              正在查询释义…
            </div>
          )}
          {displayedError && !displayedLoading && (
            <div className="callout callout--warn" role="alert">
              <div>{displayedError}</div>
              <button type="button" className="btn btn--sm btn--secondary" onClick={() => setRootTick((n) => n + 1)}>
                <Glyph name="refresh" size={15} /> 重试
              </button>
            </div>
          )}
          {displayedResult && !displayedLoading && (
            <LookupResultBody
              result={displayedResult}
              detailKey={current.key}
              word={current.kind === 'root' ? word : undefined}
              selected={selected}
              onWordClick={(w, tokenIndex, anchor, exampleIndex) => selectWord(w, tokenIndex, anchor, exampleIndex, current.key)}
            />
          )}
        </div>
      </Modal>

      {selected && (
        <WordQuickInfo
          anchor={selected.anchor}
          word={selected.word}
          status={quickStatus}
          result={quickResult}
          error={quickError}
          selectionKey={selected.selectionKey}
          markBusy={markBusy}
          onRetry={() => setQuickRetry((n) => n + 1)}
          onClose={() => closeQuick(true)}
          onOpenDetail={openDetail}
          onToggleMark={(mark) => { void toggleMark(mark); }}
        />
      )}
    </>
  );
}

function LookupResultBody({
  result, detailKey, word, selected, onWordClick,
}: {
  result: DictionaryResult;
  detailKey: string;
  word?: Word;
  selected: SelectedWord | null;
  onWordClick: (word: string, tokenIndex: number, anchor: HTMLButtonElement, exampleIndex: number) => void;
}) {
  return (
    <>
      <div className="dict__source">
        <span className={`badge ${result.fallback ? 'badge--warn' : 'badge--quiet'}`}>
          释义来源：{SOURCE_LABEL[result.source] ?? result.source}
          {result.fallback ? '（回退）' : ''}
        </span>
        {result.fallback && (
          <span className="dict__source-note">
            所选「{SOURCE_LABEL[result.requestedSource] ?? (result.requestedSource === 'auto' ? '自动' : result.requestedSource)}」未返回结果，已自动回退。
          </span>
        )}
      </div>

      {result.definitions.length > 0 ? (
        <ol className="dict__defs">
          {result.definitions.map((d, i) => (
            <li key={i}>
              {d.pos && <span className="dict__pos">{d.pos}</span>}
              <div>
                <div className="dict__zh">{d.zh}</div>
                {d.en && <div className="dict__en">{d.en}</div>}
              </div>
            </li>
          ))}
        </ol>
      ) : word ? (
        <div className="empty-inline">
          <div className="dict__zh">{word.pos ? `${word.pos}. ` : ''}{word.meaningZh}</div>
          <p>在线释义暂不可用，以上为本地词库内容。</p>
        </div>
      ) : (
        <div className="empty-inline">
          <p>暂未查到这个词的释义。</p>
        </div>
      )}

      {result.examples.length > 0 && (
        <section className="dict__examples" aria-label="例句">
          <div className="eyebrow">// EXAMPLES · 例句</div>
          <ul>
            {result.examples.slice(0, 6).map((ex, i) => (
              <li key={i}>
                <div className="dict__example-en">
                  <ExampleSentence
                    text={ex.en}
                    selectedIndex={selected && selected.detailKey === detailKey && selected.exampleIndex === i ? selected.tokenIndex : null}
                    onWordClick={(w, tokenIndex, anchor) => onWordClick(w, tokenIndex, anchor, i)}
                  />
                </div>
                {ex.zh && <div className="dict__example-zh">{ex.zh}</div>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
