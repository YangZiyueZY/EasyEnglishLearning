import type { ReactNode } from 'react';
import type { SessionReport } from '../api/types';
import { Glyph } from './Glyph';

export function ReportView({ report, eyebrow, title, description, onConfirm, confirmLabel = '确定', extraActions, backLabel = '返回学习首页' }: {
  report: SessionReport; eyebrow: string; title: string; description?: ReactNode;
  onConfirm: () => void; confirmLabel?: string; extraActions?: ReactNode; backLabel?: string;
}) {
  const pct = report.accuracy === null ? null : Math.round(report.accuracy * 1000) / 10;
  return (
    <section className="report" aria-labelledby="report-title">
      <header className="report__head">
        <div className="eyebrow">{eyebrow}</div>
        <h1 id="report-title" className="report__title">{title}</h1>
        {description && <p className="report__desc">{description}</p>}
      </header>

      <div className={`report__stats ${pct !== null ? 'report__stats--accuracy' : ''}`}>
        {pct !== null && (
          <div className="report-stat report-stat--hero">
            <span className="report-stat__label">正确率 / ACCURACY</span>
            <strong className="report-stat__value">{pct}%</strong>
            <span className="report-stat__note">{report.known} 个会 / {report.total} 个今日到期词</span>
          </div>
        )}
        <div className="report-stat">
          <span className="report-stat__label">{report.kind === 'anti' ? '答对' : '会'}</span>
          <strong className="report-stat__value">{report.known}</strong>
          <span className="report-stat__note">个单词</span>
        </div>
        <div className="report-stat">
          <span className="report-stat__label">忘记</span>
          <strong className="report-stat__value">{report.forgotten}</strong>
          <span className="report-stat__note">个单词</span>
        </div>
        <div className="report-stat">
          <span className="report-stat__label">{report.kind === 'anti' ? '今日词数' : '本轮词数'}</span>
          <strong className="report-stat__value">{report.total}</strong>
          <span className="report-stat__note">个单词</span>
        </div>
      </div>

      <section className="report__forgot" aria-labelledby="forgot-title">
        <header className="report__section-head">
          <div>
            <div className="eyebrow">// FORGOTTEN</div>
            <h2 id="forgot-title">忘记的词</h2>
          </div>
          <span className="report__count">{report.forgottenWords.length} 个</span>
        </header>
        {report.forgottenWords.length === 0 ? (
          <div className="report__empty">
            <Glyph name="check" size={26} />
            <div><strong>这一轮没有忘记的单词。</strong><p>保持这个状态，下一轮再见。</p></div>
          </div>
        ) : (
          <ul className="forgot-list">
            {report.forgottenWords.map((w) => (
              <li key={w.id} className="forgot-list__item">
                <span className="forgot-list__word">{w.headword}</span>
                <span className="forgot-list__zh">{w.meaningZh}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <footer className="report__actions">
        {extraActions}
        <button type="button" className="btn btn--primary btn--lg" onClick={onConfirm}>
          {confirmLabel} <Glyph name="arrow-right" size={18} />
        </button>
      </footer>
      <span className="sr-only">{backLabel}</span>
    </section>
  );
}
