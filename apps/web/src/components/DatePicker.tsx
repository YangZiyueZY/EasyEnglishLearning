import {
  useCallback, useEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Glyph } from './Glyph';

export interface DatePickerProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  min?: string;
  max?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
}

interface DateParts { y: number; m: number; d: number; }
interface ViewMonth { y: number; m: number; }

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const MONTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function pad2(value: number): string { return String(value).padStart(2, '0'); }
function isoOf(y: number, m: number, d: number): string { return y + '-' + pad2(m) + '-' + pad2(d); }
function parseIso(value: string): DateParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null;
  return { y, m, d };
}
function daysInMonth(y: number, m: number): number {
  if (m === 2) {
    return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  }
  return MONTHS[m - 1] ?? 30;
}
function todayIso(): string {
  const now = new Date();
  return isoOf(now.getFullYear(), now.getMonth() + 1, now.getDate());
}
function addDaysIso(iso: string, delta: number): string | null {
  const parts = parseIso(iso);
  if (!parts) return null;
  const date = new Date(parts.y, parts.m - 1, parts.d + delta);
  return isoOf(date.getFullYear(), date.getMonth() + 1, date.getDate());
}
function addMonths(view: ViewMonth, delta: number): ViewMonth {
  const index = view.y * 12 + (view.m - 1) + delta;
  return { y: Math.floor(index / 12), m: (index % 12 + 12) % 12 + 1 };
}
function monthRange(view: ViewMonth): { first: string; last: string } {
  return { first: isoOf(view.y, view.m, 1), last: isoOf(view.y, view.m, daysInMonth(view.y, view.m)) };
}
function weekdayIndex(iso: string): number {
  const parts = parseIso(iso);
  if (!parts) return 0;
  return (new Date(parts.y, parts.m - 1, parts.d).getDay() + 6) % 7;
}
function clampDay(view: ViewMonth, preferred: string | undefined, min?: string, max?: string): string {
  const parts = preferred ? parseIso(preferred) : null;
  let day = parts ? Math.min(parts.d, daysInMonth(view.y, view.m)) : 1;
  day = Math.max(1, Math.min(daysInMonth(view.y, view.m), day));
  let iso = isoOf(view.y, view.m, day);
  if (min && iso < min) iso = min.slice(0, 7) === iso.slice(0, 7) ? min : isoOf(view.y, view.m, 1);
  if (max && iso > max) iso = max.slice(0, 7) === iso.slice(0, 7) ? max : iso;
  return iso;
}

interface PanelPosition {
  left: number; top?: number; bottom?: number; width: number;
}

/**
 * Endfield-flavoured date field: cut-corner trigger + portalled month grid.
 * Dates are YYYY-MM-DD; no native date input/picker is used.
 */
export function DatePicker({
  id, value, onChange, min, max, ariaLabel, ariaLabelledBy,
  disabled = false, placeholder = '选择日期', className = '',
}: DatePickerProps) {
  const generatedId = useRef('date-' + Math.random().toString(36).slice(2, 8));
  const triggerId = id ?? generatedId.current;
  const dialogId = triggerId + '-dialog';
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<ViewMonth>(() => {
    const base = parseIso(value) ?? parseIso(todayIso()) ?? { y: 2026, m: 1, d: 1 };
    return { y: base.y, m: base.m };
  });
  const [focusedDate, setFocusedDate] = useState<string>(() => value || todayIso());
  const [pendingFocus, setPendingFocus] = useState<string | null>(null);
  const [position, setPosition] = useState<PanelPosition | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const today = todayIso();

  const canSelect = useCallback((iso: string): boolean => {
    if (min && iso < min) return false;
    if (max && iso > max) return false;
    return true;
  }, [min, max]);

  const focusTrigger = useCallback(() => {
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);

  const close = useCallback((returnFocus = false) => {
    setOpen(false);
    setPosition(null);
    setPendingFocus(null);
    if (returnFocus) focusTrigger();
  }, [focusTrigger]);

  const openPicker = useCallback(() => {
    if (disabled) return;
    const trigger = triggerRef.current;
    if (!trigger) return;
    const base = parseIso(value) ?? parseIso(today) ?? { y: 2026, m: 1, d: 1 };
    let initial = value || today;
    if (max && initial > max) initial = max;
    if (min && initial < min) initial = min;
    const rect = trigger.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const width = Math.min(312, viewportW - 16);
    const left = Math.min(Math.max(8, rect.left), Math.max(8, viewportW - width - 8));
    const gap = 4;
    const below = viewportH - rect.bottom - gap - 8;
    const above = rect.top - gap - 8;
    const openUp = below < 330 && above > below;
    setPosition(openUp
      ? { left, bottom: viewportH - rect.top + gap, width }
      : { left, top: rect.bottom + gap, width });
    setView({ y: base.y, m: base.m });
    setFocusedDate(initial);
    setPendingFocus(initial);
    setOpen(true);
  }, [disabled, max, min, today, value]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      close(false);
    };
    const onScroll = (event: Event): void => {
      const target = event.target as Element | null;
      if (target && typeof target.closest === 'function' && target.closest('.date-picker__panel')) return;
      close(false);
    };
    const onResize = (): void => close(false);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [close, open]);

  useEffect(() => {
    if (!open || !pendingFocus) return;
    const el = panelRef.current?.querySelector<HTMLElement>('[data-date="' + pendingFocus + '"]');
    if (el) el.focus();
    setPendingFocus(null);
  }, [open, pendingFocus, view]);

  const canShiftMonth = useCallback((delta: number): boolean => {
    const next = addMonths(view, delta);
    const range = monthRange(next);
    if (max && range.first > max) return false;
    if (min && range.last < min) return false;
    return true;
  }, [max, min, view]);

  function shiftMonth(delta: number): void {
    if (!canShiftMonth(delta)) return;
    const next = addMonths(view, delta);
    setView(next);
    setFocusedDate(clampDay(next, focusedDate, min, max));
  }

  function choose(iso: string): void {
    if (!canSelect(iso)) return;
    onChange(iso);
    close(true);
  }

  function handleDayKeyDown(event: KeyboardEvent<HTMLButtonElement>, iso: string): void {
    const key = event.key;
    if (key === 'Escape') { event.preventDefault(); close(true); return; }
    let target: string | null = null;
    if (key === 'ArrowLeft') target = addDaysIso(iso, -1);
    else if (key === 'ArrowRight') target = addDaysIso(iso, 1);
    else if (key === 'ArrowUp') target = addDaysIso(iso, -7);
    else if (key === 'ArrowDown') target = addDaysIso(iso, 7);
    else if (key === 'Home') target = addDaysIso(iso, -weekdayIndex(iso));
    else if (key === 'End') target = addDaysIso(iso, 6 - weekdayIndex(iso));
    else if (key === 'PageUp' || key === 'PageDown') {
      const next = addMonths(view, key === 'PageUp' ? -1 : 1);
      const range = monthRange(next);
      if (max && range.first > max) return;
      if (min && range.last < min) return;
      const parts = parseIso(iso);
      if (!parts) return;
      const day = Math.min(parts.d, daysInMonth(next.y, next.m));
      target = clampDay(next, isoOf(next.y, next.m, day), min, max);
      event.preventDefault();
      setView(next);
      setFocusedDate(target);
      setPendingFocus(target);
      return;
    } else return;
    event.preventDefault();
    if (!target || !canSelect(target)) return;
    const parts = parseIso(target);
    if (!parts) return;
    if (parts.y !== view.y || parts.m !== view.m) setView({ y: parts.y, m: parts.m });
    setFocusedDate(target);
    setPendingFocus(target);
  }

  const cells = useMemo(() => {
    const firstWeekday = weekdayIndex(isoOf(view.y, view.m, 1));
    const total = daysInMonth(view.y, view.m);
    return Array.from({ length: 42 }, (_unused, index) => {
      const day = index - firstWeekday + 1;
      return day >= 1 && day <= total ? isoOf(view.y, view.m, day) : null;
    });
  }, [view]);

  const panelStyle: CSSProperties | undefined = position
    ? {
        position: 'fixed', left: position.left, top: position.top, bottom: position.bottom,
        width: position.width,
      }
    : undefined;

  return (
    <div className={'select-menu date-picker' + (open ? ' is-open' : '') + (className ? ' ' + className : '')}>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        className="select-menu__trigger date-picker__trigger"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        onClick={() => (open ? close(true) : openPicker())}
        onKeyDown={(event) => {
          if (!open && (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            openPicker();
          } else if (open && event.key === 'Escape') {
            event.preventDefault();
            close(true);
          }
        }}
      >
        <span className={'select-menu__value date-picker__value' + (value ? '' : ' is-placeholder')}>
          <Glyph name="calendar" size={16} />
          <span>{value || placeholder}</span>
        </span>
        <span className="select-menu__chevron" aria-hidden="true" />
      </button>
      {open && position && createPortal(
        <div
          ref={panelRef}
          id={dialogId}
          className="date-picker__panel"
          role="dialog"
          aria-label="选择日期"
          style={panelStyle}
        >
          <header className="date-picker__head">
            <div>
              <div className="eyebrow">// SELECT DATE</div>
              <strong className="date-picker__month">{view.y} / {pad2(view.m)}</strong>
            </div>
            <div className="date-picker__nav">
              <button
                type="button"
                className="icon-btn date-picker__navbtn"
                aria-label="上个月"
                title="上个月"
                disabled={!canShiftMonth(-1)}
                onClick={() => shiftMonth(-1)}
              >
                <Glyph name="chevron-left" size={16} />
              </button>
              <button
                type="button"
                className="icon-btn date-picker__navbtn"
                aria-label="下个月"
                title="下个月"
                disabled={!canShiftMonth(1)}
                onClick={() => shiftMonth(1)}
              >
                <Glyph name="chevron-right" size={16} />
              </button>
            </div>
          </header>
          <div className="date-picker__grid" role="group" aria-label={view.y + '年' + view.m + '月'}>
            {WEEKDAYS.map((label) => (
              <span key={label} className="date-picker__weekday" aria-hidden="true">{label}</span>
            ))}
            {cells.map((iso, index) => {
              if (!iso) return <span key={'blank-' + index} className="date-picker__blank" aria-hidden="true" />;
              const selectable = canSelect(iso);
              const selected = iso === value;
              const isToday = iso === today;
              return (
                <button
                  key={iso}
                  type="button"
                  data-date={iso}
                  className={'date-picker__day'
                    + (selected ? ' is-selected' : '')
                    + (isToday ? ' is-today' : '')
                    + (selectable ? '' : ' is-disabled')}
                  aria-label={iso + (isToday ? '（今天）' : '')}
                  aria-pressed={selected}
                  disabled={!selectable}
                  tabIndex={focusedDate === iso ? 0 : -1}
                  onClick={() => choose(iso)}
                  onFocus={() => setFocusedDate(iso)}
                  onKeyDown={(event) => handleDayKeyDown(event, iso)}
                >
                  {Number(iso.slice(8, 10))}
                  {isToday && <span className="date-picker__todaymark" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
          <footer className="date-picker__foot">
            <span className="date-picker__hint">{max ? '可选至 ' + max : '选择日期'}</span>
            <button
              type="button"
              className="btn btn--secondary btn--sm date-picker__todaybtn"
              disabled={!canSelect(today)}
              onClick={() => choose(today)}
            >
              今天
            </button>
          </footer>
        </div>,
        document.body,
      )}
    </div>
  );
}
