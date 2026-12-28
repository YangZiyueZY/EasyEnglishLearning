import type { ReactNode } from 'react';
import type { SessionReport } from '../api/types';
import { Glyph } from './Glyph';

export function ReportView({ report, eyebrow, title, description, onConfirm, confirmLabel = '确定', extraActions, backLabel = '返回学习首页' }: {
  report: SessionReport; eyebrow: string; title: string; description?: ReactNode;
  onConfirm: () => void; confirmLabel?: string; extraActions?: ReactNode; backLabel?: string;
}) {
  const pct = report.accuracy === null ? null : Math.round(report.accuracy * 1000) / 10;
  // 首测全对时后端仍返回 finalReview 的零值摘要；没有真正进入最后复习就不展示该区块。
  const finalReview = report.finalReview && (report.finalReview.initialWrongCount > 0 || report.finalReview.rounds.length > 0)
    ? report.finalReview : null;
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

      {finalReview && (
        <section className="report__final" aria-labelledby="final-review-title">
          <header className="report__section-head">
            <div>
              <div className="eyebrow">// FINAL REVIEW</div>
              <h2 id="final-review-title">最后复习</h2>
            </div>
            <span className="report__count">共 {finalReview.rounds.length} 轮</span>
          </header>
          <div className="report__final-summary">
            <div className="report__final-item"><span>首测错词</span><strong>{finalReview.initialWrongCount}</strong></div>
            <div className="report__final-item"><span>复习轮次</span><strong>{finalReview.rounds.length}</strong></div>
            <div className="report__final-item"><span>最后仍忘记</span><strong>{finalReview.finalWrongCount}</strong></div>
          </div>
          {finalReview.rounds.length > 0 && (
            <table className="final-review-table">
              <thead>
                <tr><th scope="col">轮次</th><th scope="col">复习词数</th><th scope="col">会</th><th scope="col">忘了</th></tr>
              </thead>
              <tbody>
                {finalReview.rounds.map((round) => (
                  <tr key={round.round}>
                    <th scope="row">第 {round.round} 轮</th>
                    <td>{round.total}</td>
                    <td>{round.known}</td>
                    <td>{round.forgotten}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="report__final-note">
            首测忘记的 {finalReview.initialWrongCount} 个词按随机顺序逐轮复习，每轮只保留仍然忘记的词；上面的会 / 忘记统计与忘记词清单保留首测结果。
          </p>
        </section>
      )}

      <section className="report__forgot" aria-labelledby="forgot-title">
        <header className="report__section-head">
          <div>
            <div className="eyebrow">// FORGOTTEN</div>
            <h2 id="forgot-title">{finalReview ? '首测忘记的词' : '忘记的词'}</h2>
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
