import { useEffect, useId, useRef } from 'react';
import type {
  ButtonHTMLAttributes,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './icons';
import type { IconName } from './icons';
import '../styles/ui.css';

function cx(base: string, ...extra: Array<string | false | null | undefined>): string {
  return [base, ...extra.filter(Boolean)].join(' ');
}

function hasCJK(value: ReactNode): boolean {
  return typeof value === 'string' && /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff]/.test(value);
}

/** 眉标：英文自动转大写并拉宽；传入中文时不加字距；已带 // 前缀的不重复添加。 */
function eyebrowClass(value: ReactNode): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return cx(
    'ui-eyebrow',
    hasCJK(value) && 'ui-eyebrow--cjk',
    text.startsWith('//') && 'ui-eyebrow--plain',
  );
}

/* ---------- Button ---------- */

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  block?: boolean;
  loading?: boolean;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  block = false,
  loading = false,
  type = 'button',
  className,
  disabled,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      className={cx('ui-btn', 'ui-btn--' + variant, 'ui-btn--' + size, block && 'ui-btn--block', className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
    >
      {children}
    </button>
  );
}

/* ---------- IconButton（图标按钮，必须有 label；用于重听、关闭等） ---------- */

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  icon: IconName;
  label: string;
  variant?: 'ghost' | 'secondary' | 'primary' | 'danger';
}

export function IconButton({
  icon,
  label,
  variant = 'ghost',
  className,
  type = 'button',
  ...rest
}: IconButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      className={cx('ui-iconbtn', 'ui-iconbtn--' + variant, className)}
      aria-label={label}
    >
      <Icon name={icon} size={20} />
    </button>
  );
}

/* ---------- Panel（看板） ---------- */

export interface PanelProps {
  title?: ReactNode;
  eyebrow?: ReactNode;
  aside?: ReactNode;
  children?: ReactNode;
  className?: string;
}

export function Panel({ title, eyebrow, aside, children, className }: PanelProps) {
  const hasHead = title != null || eyebrow != null || aside != null;
  return (
    <section className={cx('ui-panel', className)}>
      {hasHead && (
        <header className='ui-panel__head'>
          <div className='ui-panel__titles'>
            {eyebrow != null && (
              <p className='ui-panel__eyebrow'>
                <span className={eyebrowClass(eyebrow)}>{eyebrow}</span>
              </p>
            )}
            {title != null && <h2 className='ui-panel__title'>{title}</h2>}
          </div>
          {aside != null && <div className='ui-panel__aside'>{aside}</div>}
        </header>
      )}
      <div className='ui-panel__body'>{children}</div>
    </section>
  );
}

/* ---------- PageHeader（页面抬头） ---------- */

export interface PageHeaderProps {
  eyebrow?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

export function PageHeader({ eyebrow, title, description, meta, actions, className }: PageHeaderProps) {
  return (
    <header className={cx('ui-pagehead', className)}>
      <div className='ui-pagehead__main'>
        {eyebrow != null && (
          <p className='ui-pagehead__eyebrow'>
            <span className={eyebrowClass(eyebrow)}>{eyebrow}</span>
          </p>
        )}
        <h1 className='ui-pagehead__title'>{title}</h1>
        {description != null && <p className='ui-pagehead__desc'>{description}</p>}
        {meta != null && <div className='ui-pagehead__meta'>{meta}</div>}
      </div>
      {actions != null && <div className='ui-pagehead__actions'>{actions}</div>}
    </header>
  );
}

/* ---------- Stat（大数字） ---------- */

export interface StatProps {
  label: ReactNode;
  value: ReactNode;
  note?: ReactNode;
  highlight?: boolean;
  className?: string;
}

export function Stat({ label, value, note, highlight = false, className }: StatProps) {
  return (
    <div className={cx('ui-stat', highlight && 'ui-stat--highlight', className)}>
      <span className='ui-stat__value'>{value}</span>
      <span className='ui-stat__label'>{label}</span>
      {note != null && <span className='ui-stat__note'>{note}</span>}
    </div>
  );
}

/* ---------- EmptyState（空状态） ---------- */

export interface EmptyStateProps {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  icon?: IconName;
  className?: string;
}

export function EmptyState({ title, description, action, icon, className }: EmptyStateProps) {
  return (
    <div className={cx('ui-empty', className)}>
      <div className='ui-empty__inner'>
        {icon && (
          <span className='ui-empty__icon' aria-hidden='true'>
            <Icon name={icon} size={28} />
          </span>
        )}
        <p className='ui-empty__title'>{title}</p>
        {description != null && <p className='ui-empty__desc'>{description}</p>}
        {action != null && <div className='ui-empty__action'>{action}</div>}
      </div>
    </div>
  );
}

/* ---------- Callout（提示：出错/注意一律用黄旗，不用红） ---------- */

export type CalloutTone = 'info' | 'warn' | 'success';

export interface CalloutProps {
  tone?: CalloutTone;
  title?: ReactNode;
  children?: ReactNode;
  className?: string;
}

const CALLOUT_FLAG: Record<CalloutTone, IconName> = {
  info: 'info',
  warn: 'alert',
  success: 'check',
};

export function Callout({ tone = 'info', title, children, className }: CalloutProps) {
  return (
    <div className={cx('ui-callout', 'ui-callout--' + tone, className)}>
      <span className='ui-callout__flag' aria-hidden='true'>
        <Icon name={CALLOUT_FLAG[tone]} size={16} />
      </span>
      <div className='ui-callout__body'>
        {title != null && <p className='ui-callout__title'>{title}</p>}
        <div className='ui-callout__content'>{children}</div>
      </div>
    </div>
  );
}

/* ---------- ProgressBar（24 格分段进度条；value 取 0–1） ---------- */

export interface ProgressBarProps {
  /** 0–1 的比例。 */
  value: number;
  label?: ReactNode;
  /** 需要处理的进度（如今天要复习的量）用黄格。 */
  highlight?: boolean;
  ariaLabel?: string;
  className?: string;
}

const PROGRESS_CELLS = 24;

export function ProgressBar({ value, label, highlight = false, ariaLabel, className }: ProgressBarProps) {
  const ratio = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
  const percent = Math.round(ratio * 100);
  const lit = Math.round(ratio * PROGRESS_CELLS);
  return (
    <div className={cx('ui-progress', highlight && 'ui-progress--highlight', className)}>
      {label != null && (
        <div className='ui-progress__head'>
          <span className='ui-progress__label'>{label}</span>
          <span className='ui-progress__value'>{percent}%</span>
        </div>
      )}
      <div
        className='ui-progress__track'
        role='progressbar'
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-label={ariaLabel ?? (typeof label === 'string' ? label : '进度')}
      >
        {Array.from({ length: PROGRESS_CELLS }, (_, index) => (
          <i key={index} className={index < lit ? 'is-on' : undefined} />
        ))}
      </div>
    </div>
  );
}

/* ---------- Segmented（分段选择；当前段墨底反白，不用黄） ---------- */

export interface SegmentedOption<T extends string | number = string> {
  value: T;
  label: ReactNode;
}

export interface SegmentedProps<T extends string | number = string> {
  options: ReadonlyArray<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  className?: string;
}

export function Segmented<T extends string | number = string>({
  options,
  value,
  onChange,
  ariaLabel,
  className,
}: SegmentedProps<T>) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeIndex = options.findIndex((option) => option.value === value);
  const tabStop = activeIndex >= 0 ? activeIndex : 0;

  const selectAt = (index: number) => {
    const option = options[index];
    if (!option) return;
    onChange(option.value);
    refs.current[index]?.focus();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (options.length === 0) return;
    const focusedIndex = refs.current.findIndex(
      (el) => el !== null && el === document.activeElement,
    );
    const current = focusedIndex >= 0 ? focusedIndex : tabStop;
    let next: number;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        next = (current + 1) % options.length;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        next = (current - 1 + options.length) % options.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = options.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    selectAt(next);
  };

  return (
    <div
      role='radiogroup'
      aria-label={ariaLabel}
      className={cx('ui-seg', className)}
      onKeyDown={handleKeyDown}
    >
      {options.map((option, index) => {
        const checked = index === activeIndex;
        return (
          <button
            key={String(option.value)}
            ref={(el) => {
              refs.current[index] = el;
            }}
            type='button'
            role='radio'
            aria-checked={checked}
            tabIndex={index === tabStop ? 0 : -1}
            className='ui-seg__item'
            onClick={() => {
              if (!checked) onChange(option.value);
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/* ---------- Dialog（原生语义对话框：Esc、锁滚动、点遮罩关闭、自动聚焦关闭按钮） ---------- */

export type DialogWidth = 'sm' | 'md' | 'lg';

export interface DialogProps {
  open: boolean;
  title: ReactNode;
  onClose: () => void;
  children?: ReactNode;
  footer?: ReactNode;
  width?: DialogWidth;
  className?: string;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export function Dialog({ open, title, onClose, children, footer, width = 'md', className }: DialogProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  // 打开时：锁定 body 滚动、聚焦关闭按钮；关闭时还原滚动并把焦点还给触发元素。
  useEffect(() => {
    if (!open) return;
    const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      if (previousActive && typeof previousActive.focus === 'function') previousActive.focus();
    };
  }, [open]);

  // Esc 关闭；Tab 在对话框内循环。
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const rootEl = panelRef.current;
      if (!rootEl) return;
      const items = Array.from(rootEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (items.length === 0) {
        event.preventDefault();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      const inside = active instanceof Node && rootEl.contains(active);
      if (event.shiftKey) {
        if (!inside || active === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!inside || active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className='ui-dialog-layer'
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role='dialog'
        aria-modal='true'
        aria-labelledby={titleId}
        className={cx('ui-dialog', 'ui-dialog--' + width, className)}
      >
        <header className='ui-dialog__head'>
          <h2 id={titleId} className='ui-dialog__title'>{title}</h2>
          <button
            ref={closeRef}
            type='button'
            className='ui-iconbtn ui-iconbtn--ghost ui-dialog__close'
            aria-label='关闭'
            onClick={onClose}
          >
            <Icon name='close' size={20} />
          </button>
        </header>
        <div className='ui-dialog__body'>{children}</div>
        {footer != null && <footer className='ui-dialog__footer'>{footer}</footer>}
      </div>
    </div>,
    document.body,
  );
}
