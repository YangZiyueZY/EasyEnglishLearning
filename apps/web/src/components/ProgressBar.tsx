export function ProgressBar({ value, label, segments = 24, tone = 'ink' }: {
  value: number; label: string; segments?: number; tone?: 'ink' | 'signal';
}) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  const filled = Math.round(clamped * segments);
  return (
    <div className={`progress progress--${tone}`} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(clamped * 100)}>
      {Array.from({ length: segments }, (_, i) => <i key={i} className={i < filled ? 'is-on' : ''} />)}
    </div>
  );
}
