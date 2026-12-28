import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Glyph } from './Glyph';

export function Modal({
  open, title, eyebrow, onClose, children, footer, size = 'md', onEscape,
}: {
  open: boolean; title: string; eyebrow?: string; onClose: () => void;
  children: ReactNode; footer?: ReactNode; size?: 'sm' | 'md' | 'lg';
  /** Called before the modal handles Escape. Return true when inner UI consumed it (e.g. a popover). */
  onEscape?: () => boolean;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // Escape closes the innermost layer first: an open popover can consume it and keep the modal.
      if (onEscapeRef.current?.()) { e.preventDefault(); e.stopPropagation(); return; }
      e.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  if (!open) return null;
  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onCloseRef.current(); }}>
      <section className={`modal modal--${size}`} role="dialog" aria-modal="true" aria-label={title}>
        <header className="modal__head">
          <div>
            {eyebrow && <div className="eyebrow">{eyebrow}</div>}
            <h2 className="modal__title">{title}</h2>
          </div>
          <button ref={closeRef} type="button" className="icon-btn" onClick={() => onCloseRef.current()} aria-label="关闭">
            <Glyph name="close" size={20} />
          </button>
        </header>
        <div className="modal__body">{children}</div>
        {footer && <footer className="modal__foot">{footer}</footer>}
      </section>
    </div>,
    document.body,
  );
}
