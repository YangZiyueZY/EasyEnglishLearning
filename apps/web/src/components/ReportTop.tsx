import { Glyph } from './Glyph';

export function ReportTop({ label, bankTitle, onExit, exitLabel = '返回' }: {
  label: string; bankTitle: string; onExit: () => void; exitLabel?: string;
}) {
  return (
    <div className="report-top">
      <button type="button" className="btn btn--ghost btn--sm" onClick={onExit}>
        <Glyph name="arrow-left" size={16} /> {exitLabel}
      </button>
      <span className="eyebrow report-top__label">{label}</span>
      <span className="report-top__bank" title={bankTitle}>{bankTitle}</span>
    </div>
  );
}
