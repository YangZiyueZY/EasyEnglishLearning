export function ProgressDial({ known, inLearning, remaining, total }: { known: number; inLearning: number; remaining: number; total: number }) {
  const size = 260;
  const c = 120;
  const r = 88;
  const circ = 2 * Math.PI * r;
  const safeTotal = Math.max(total, 1);
  const learned = known + inLearning;
  const segs = [
    { key: 'known', value: known, color: 'var(--ink)', label: '已认识' },
    { key: 'learning', value: inLearning, color: 'var(--signal)', label: '正在学习' },
    { key: 'remaining', value: remaining, color: 'var(--chip)', label: '剩余未学' },
  ];
  let offset = 0;
  const arcs = segs.map((s) => {
    const len = Math.max(0, Math.min(s.value, total) / safeTotal) * circ;
    const dash = `${len} ${Math.max(0, circ - len)}`;
    const arc = { ...s, dash, offset: -offset };
    offset += len;
    return arc;
  });
  return (
    <div className="dial" role="img" aria-label={`学习进度：已背 ${learned} / 共 ${total} 词；已认识 ${known}，正在学习 ${inLearning}，剩余未学 ${remaining}`}>
      <svg viewBox={`0 0 ${size} ${size}`} className="dial__svg" aria-hidden="true">
        <circle cx={c} cy={c} r={112} className="dial__ticks" />
        <circle cx={c} cy={c} r={r} className="dial__track" />
        <g transform={`rotate(-90 ${c} ${c})`}>
          {arcs.map((a) => a.value > 0 && (
            <circle key={a.key} cx={c} cy={c} r={r} fill="none" stroke={a.color} strokeWidth="22" strokeDasharray={a.dash} strokeDashoffset={a.offset} className={`dial__arc dial__arc--${a.key}`} />
          ))}
        </g>
        <line x1={c} y1="8" x2={c} y2="28" className="dial__pointer" />
      </svg>
      <div className="dial__center">
        <span className="eyebrow">// 已背 WORDS</span>
        <strong className="dial__value">{learned}</strong>
        <span className="dial__total">共 {total} 词</span>
        <span className="dial__legend">
          <i style={{ background: 'var(--ink)' }} /> 已认识 {known}
          <i style={{ background: 'var(--signal)' }} /> 正在学习 {inLearning}
        </span>
      </div>
    </div>
  );
}
