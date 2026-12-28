import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import type { QuickLookupResult } from '../api/types';
import { Glyph } from './Glyph';
import { WordAudioButton } from './WordAudioButton';

export type QuickLookupStatus = 'loading' | 'ready' | 'error' | 'notfound';

/** Mark metadata for either a quick-lookup word or the main dictionary word. */
export interface LookupMarkState { wordId: number; marked: boolean }

export interface WordQuickInfoProps {
  /** The clicked example word button. The panel is portaled to <body> and positioned against it. */
  anchor: HTMLElement | null;
  /** The word as clicked (case preserved). */
  word: string;
  status: QuickLookupStatus;
  result: QuickLookupResult | null;
  error: string | null;
  /** Changes on every new word selection so keyboard focus moves into the panel again. */
  selectionKey: number;
  markBusy?: boolean;
  onRetry: () => void;
  onClose: () => void;
  onOpenDetail: (result: QuickLookupResult) => void;
  onToggleMark: (mark: LookupMarkState) => void;
}

const NARROW_QUERY = '(max-width: 600px)';

function initialNarrow(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(NARROW_QUERY).matches;
}

/** ≤600px: the popover becomes a bottom sheet inside the dialog (positioned by CSS). */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(initialNarrow);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(NARROW_QUERY);
    const onChange = () => setNarrow(mq.matches);
    onChange();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, []);
  return narrow;
}

function QuickPhonetics({ result, word }: { result: QuickLookupResult; word: string }) {
  const audioWord = result.matchedWord || word;
  const us = result.phoneticUs;
  const uk = result.phoneticUk;
  if (!us && !uk && !result.phonetic) return null;
  return (
    <div className="lookup-quick__phonetics">
      {us && (
        <span className="lookup-quick__phonetic">
          <em>美</em> /{us}/
          <WordAudioButton word={audioWord} accent="us" size={16} ariaLabel={`播放 ${audioWord} 的美音`} />
        </span>
      )}
      {uk && (
        <span className="lookup-quick__phonetic">
          <em>英</em> /{uk}/
          <WordAudioButton word={audioWord} accent="uk" size={16} ariaLabel={`播放 ${audioWord} 的英音`} />
        </span>
      )}
      {!us && !uk && result.phonetic && (
        <span className="lookup-quick__phonetic">
          <em>音标</em> /{result.phonetic}/
          <WordAudioButton word={audioWord} size={16} ariaLabel={`播放 ${audioWord} 的读音`} />
        </span>
      )}
    </div>
  );
}

function QuickDefinitions({ result }: { result: QuickLookupResult }) {
  const defs = result.definitions.slice(0, 2);
  if (defs.length === 0) return <div className="lookup-quick__empty">暂无简明释义，可查看详细释义。</div>;
  return (
    <div className="lookup-quick__defs">
      {defs.map((d, i) => (
        <div className="lookup-quick__def" key={i}>
          {d.pos && <span className="lookup-quick__pos">{d.pos}</span>}
          <span className="lookup-quick__zh" title={d.zh}>{d.zh}</span>
        </div>
      ))}
    </div>
  );
}

export function WordQuickInfo({
  anchor, word, status, result, error, selectionKey, markBusy = false,
  onRetry, onClose, onOpenDetail, onToggleMark,
}: WordQuickInfoProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLElement | null>(anchor);
  anchorRef.current = anchor;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const narrow = useNarrow();
  const [pos, setPos] = useState<{ top: number; left: number; placement: 'above' | 'below' } | null>(null);

  // Move keyboard focus into the panel; the parent returns it to the word button when closed.
  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, [selectionKey, word]);

  // Click outside the panel and outside any example word closes the popover. Clicking another
  // example word is left to that word's onClick handler so the popover updates in place.
  useEffect(() => {
    const onPointerDown = (e: Event) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      const anchorEl = anchorRef.current;
      if (anchorEl && (anchorEl === target || anchorEl.contains(target))) return;
      const el = target instanceof Element ? target : target.parentElement;
      if (el?.closest('[data-lookup-word]')) return;
      onCloseRef.current();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('mousedown', onPointerDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('mousedown', onPointerDown, true);
    };
  }, []);

  // Position against the anchor and keep it there while scrolling/resizing. Close when the
  // anchor leaves the viewport or its modal scroller.
  useLayoutEffect(() => {
    const anchorEl = anchorRef.current;
    if (!anchorEl) return;
    const reposition = () => {
      const panel = panelRef.current;
      if (!panel) return;
      if (!anchorEl.isConnected) { onCloseRef.current(); return; }
      const rect = anchorEl.getBoundingClientRect();
      const viewW = window.innerWidth;
      const viewH = window.innerHeight;
      if (rect.bottom < 0 || rect.top > viewH) { onCloseRef.current(); return; }
      const scroller = anchorEl.closest<HTMLElement>('.modal__body');
      if (scroller) {
        const sr = scroller.getBoundingClientRect();
        if (rect.bottom < sr.top || rect.top > sr.bottom) { onCloseRef.current(); return; }
      }
      if (narrow) { setPos(null); return; }
      const panelRect = panel.getBoundingClientRect();
      const margin = 8;
      const gap = 8;
      const width = panelRect.width || Math.min(360, viewW - margin * 2);
      const height = panelRect.height || 240;
      let left = rect.left + rect.width / 2 - width / 2;
      left = Math.max(margin, Math.min(left, Math.max(margin, viewW - width - margin)));
      const belowTop = rect.bottom + gap;
      const aboveTop = rect.top - gap - height;
      const fitsBelow = belowTop + height <= viewH - margin;
      const fitsAbove = aboveTop >= margin;
      const placement: 'above' | 'below' = fitsBelow || !fitsAbove ? 'below' : 'above';
      let top = placement === 'below' ? belowTop : aboveTop;
      top = Math.max(margin, Math.min(top, Math.max(margin, viewH - height - margin)));
      setPos((prev) => (prev && prev.top === top && prev.left === left && prev.placement === placement ? prev : { top, left, placement }));
    };
    reposition();
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && panelRef.current) {
      observer = new ResizeObserver(reposition);
      observer.observe(panelRef.current);
    }
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
      observer?.disconnect();
    };
  }, [anchor, narrow, status, result, error, word, selectionKey]);

  if (!anchor) return null;

  const style: CSSProperties | undefined = narrow
    ? undefined
    : pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' };

  return createPortal(
    <div
      ref={panelRef}
      className={`lookup-quick${narrow ? ' lookup-quick--sheet' : ''}`}
      role="dialog"
      aria-modal="false"
      aria-label={`${word} 速查`}
      tabIndex={-1}
      data-placement={pos?.placement ?? 'below'}
      style={style}
    >
      <header className="lookup-quick__head">
        <div className="lookup-quick__title">
          <span className="eyebrow">// QUICK LOOKUP</span>
          <strong className="lookup-quick__word">{word}</strong>
        </div>
        <button type="button" className="icon-btn lookup-quick__close" onClick={() => onClose()} aria-label="关闭速查">
          <Glyph name="close" size={18} />
        </button>
      </header>

      {status === 'loading' && (
        <div className="lookup-quick__status" role="status" aria-live="polite">
          <span className="skeleton-line" />
          <span className="skeleton-line skeleton-line--short" />
          <span>正在查询「{word}」…</span>
        </div>
      )}

      {status === 'error' && (
        <div className="lookup-quick__error" role="alert">
          <p>{error || '查询失败，请稍后重试'}</p>
          <button type="button" className="btn btn--sm btn--secondary" onClick={onRetry}>
            <Glyph name="refresh" size={15} /> 重试
          </button>
        </div>
      )}

      {status === 'notfound' && (
        <div className="lookup-quick__status lookup-quick__status--empty" role="status">
          <p>未找到「{word}」的释义。</p>
          <button type="button" className="btn btn--sm btn--secondary" onClick={onRetry}>
            <Glyph name="refresh" size={15} /> 重试
          </button>
        </div>
      )}

      {status === 'ready' && result && (
        <>
          {result.lemmaFallback && result.matchedWord && (
            <div className="lookup-quick__lemma">按原形 {result.matchedWord} 查询</div>
          )}
          <QuickPhonetics result={result} word={word} />
          <QuickDefinitions result={result} />
          <div className="lookup-quick__actions">
            {result.mark && (
              <button
                type="button"
                className={`lookup-mark lookup-quick__mark${result.mark.marked ? ' is-on' : ''}`}
                aria-pressed={result.mark.marked}
                aria-label={result.mark.marked ? `取消 ${word} 的重点标记` : `把 ${word} 标为重点`}
                disabled={markBusy}
                onClick={() => onToggleMark(result.mark!)}
              >
                <Glyph name="star" size={17} />
                <span>{result.mark.marked ? '取消重点' : '标为重点'}</span>
              </button>
            )}
            <button type="button" className="btn btn--sm btn--primary lookup-quick__detail" onClick={() => onOpenDetail(result)}>
              <Glyph name="book" size={16} /> 详细释义
            </button>
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}
