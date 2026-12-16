import type { ReactNode } from 'react';
import { Glyph } from './Glyph';

export function SessionTop({ eyebrow, title, meta, bankTitle, onExit, exitLabel = '保存并退出', right }: {
  eyebrow: string; title: string; meta?: ReactNode; bankTitle: string; onExit: () => void; exitLabel?: string; right?: ReactNode;
}) {
  return (
    <header className="session-top">
      <button type="button" className="btn btn--ghost btn--sm session-top__exit" onClick={onExit}>
        <Glyph name="arrow-left" size={16} /> {exitLabel}
      </button>
      <div className="session-top__title">
        <div className="eyebrow">{eyebrow}</div>
        <h1>{title}</h1>
      </div>
      <div className="session-top__right">
        {meta && <div className="session-top__meta">{meta}</div>}
        {right}
      </div>
      <div className="session-top__bank" title={bankTitle}>
        <span className="eyebrow">// 词库</span>
        <span>{bankTitle}</span>
      </div>
    </header>
  );
}
