import {
  useCallback, useEffect, useId, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Glyph } from './Glyph';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectMenuProps {
  id?: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  disabled?: boolean;
  compact?: boolean;
  /** "dark" = command-bar / topbar dark surface regardless of page theme. */
  tone?: 'default' | 'dark';
  placeholder?: string;
  className?: string;
}

interface MenuPosition {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

/**
 * Endfield-flavoured select: cut-corner trigger + portalled listbox panel.
 * Uses aria-activedescendant combobox semantics; focus stays on the trigger.
 */
export function SelectMenu({
  id, value, options, onChange, ariaLabel, ariaLabelledBy,
  disabled = false, compact = false, tone = 'default', placeholder = '请选择', className = '',
}: SelectMenuProps) {
  const generatedId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const triggerId = id ?? generatedId + '-trigger';
  const listboxId = triggerId + '-listbox';
  const optionId = (index: number): string => triggerId + '-opt-' + index;

  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [position, setPosition] = useState<MenuPosition | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const typeBufferRef = useRef({ text: '', at: 0 });

  const selectedIndex = useMemo(
    () => options.findIndex((option) => option.value === value),
    [options, value],
  );
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const firstEnabled = options.findIndex((option) => !option.disabled);

  const focusTrigger = useCallback(() => {
    window.requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);

  const close = useCallback((returnFocus = false) => {
    setOpen(false);
    setActiveIndex(-1);
    setPosition(null);
    if (returnFocus) focusTrigger();
  }, [focusTrigger]);

  const openMenu = useCallback(() => {
    if (disabled || options.length === 0) return;
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const minWidth = tone === 'dark' ? 260 : 220;
    const width = Math.min(Math.max(rect.width, minWidth), 420, viewportW - 16);
    const left = Math.min(Math.max(8, rect.left), Math.max(8, viewportW - width - 8));
    const gap = 4;
    const below = viewportH - rect.bottom - gap - 8;
    const above = rect.top - gap - 8;
    const openUp = below < 170 && above > below;
    const maxHeight = Math.min(320, Math.max(120, openUp ? above : below));
    setPosition(openUp
      ? { left, bottom: viewportH - rect.top + gap, width, maxHeight }
      : { left, top: rect.bottom + gap, width, maxHeight });
    setActiveIndex(selectedIndex >= 0 && !options[selectedIndex]?.disabled ? selectedIndex : firstEnabled);
    setOpen(true);
  }, [disabled, firstEnabled, options, selectedIndex, tone]);

  const moveActive = useCallback((delta: number) => {
    if (options.length === 0) return;
    setActiveIndex((current) => {
      let next = current;
      for (let step = 0; step < options.length; step += 1) {
        next = (next + delta + options.length) % options.length;
        if (!options[next]?.disabled) return next;
        if (next === current) break;
      }
      return current;
    });
  }, [options]);

  const commit = useCallback((index: number) => {
    const option = options[index];
    if (!option || option.disabled) return;
    onChange(option.value);
    close(true);
  }, [close, onChange, options]);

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
      if (target && typeof target.closest === 'function' && target.closest('.select-menu__panel')) return;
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
    if (!open || activeIndex < 0) return;
    const active = panelRef.current?.querySelector<HTMLElement>('[data-index="' + activeIndex + '"]');
    if (active && typeof active.scrollIntoView === 'function') active.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>): void {
    if (disabled) return;
    const key = event.key;
    if (!open) {
      if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter' || key === ' ') {
        event.preventDefault();
        openMenu();
      }
      return;
    }
    if (key === 'ArrowDown') { event.preventDefault(); moveActive(1); return; }
    if (key === 'ArrowUp') { event.preventDefault(); moveActive(-1); return; }
    if (key === 'Home') { event.preventDefault(); setActiveIndex(firstEnabled); return; }
    if (key === 'End') {
      event.preventDefault();
      for (let i = options.length - 1; i >= 0; i -= 1) {
        if (!options[i]?.disabled) { setActiveIndex(i); break; }
      }
      return;
    }
    if (key === 'Enter' || key === ' ') { event.preventDefault(); commit(activeIndex); return; }
    if (key === 'Escape') { event.preventDefault(); close(true); return; }
    if (key === 'Tab') { close(false); return; }
    if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const now = Date.now();
      const buffer = now - typeBufferRef.current.at < 700 ? typeBufferRef.current.text + key.toLowerCase() : key.toLowerCase();
      typeBufferRef.current = { text: buffer, at: now };
      const match = options.findIndex((option, index) =>
        index !== activeIndex && !option.disabled && option.label.toLowerCase().startsWith(buffer));
      if (match >= 0) { event.preventDefault(); setActiveIndex(match); }
    }
  }

  const panelClass = 'select-menu__panel'
    + (tone === 'dark' ? ' select-menu__panel--dark' : '')
    + ' is-open';
  const panelStyle: CSSProperties | undefined = position
    ? {
        position: 'fixed',
        left: position.left,
        top: position.top,
        bottom: position.bottom,
        width: position.width,
        maxHeight: position.maxHeight,
      }
    : undefined;

  return (
    <div className={'select-menu' + (compact ? ' select-menu--compact' : '') + (tone === 'dark' ? ' select-menu--dark' : '') + (open ? ' is-open' : '') + (className ? ' ' + className : '')}>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        className="select-menu__trigger"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        onClick={() => (open ? close(true) : openMenu())}
        onKeyDown={handleKeyDown}
      >
        <span className={'select-menu__value' + (selected ? '' : ' is-placeholder')}>{selected?.label ?? placeholder}</span>
        <span className="select-menu__chevron" aria-hidden="true" />
      </button>
      {open && position && createPortal(
        <div ref={panelRef} className={panelClass} style={panelStyle}>
          <div className="select-menu__head" aria-hidden="true">
            <span className="eyebrow">// OPTIONS</span>
            <span>{options.length} 项</span>
          </div>
          <ul
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            aria-labelledby={ariaLabelledBy}
            className="select-menu__list"
          >
            {options.map((option, index) => {
              const active = index === activeIndex;
              const isSelected = index === selectedIndex;
              return (
                <li
                  key={option.value + ':' + index}
                  id={optionId(index)}
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={option.disabled || undefined}
                  data-index={index}
                  className={'select-menu__option'
                    + (active ? ' is-active' : '')
                    + (isSelected ? ' is-selected' : '')
                    + (option.disabled ? ' is-disabled' : '')}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => { if (!option.disabled) setActiveIndex(index); }}
                  onClick={() => commit(index)}
                >
                  <span className="select-menu__idx">{String(index + 1).padStart(2, '0')}</span>
                  <span className="select-menu__label">{option.label}</span>
                  {isSelected && <span className="select-menu__tick" aria-hidden="true"><Glyph name="check" size={13} /></span>}
                </li>
              );
            })}
          </ul>
        </div>,
        document.body,
      )}
    </div>
  );
}
