/**
 * Overlays: Modal (dimmed backdrop, Esc closes), Toast (bottom-right stack; `toast()` + `<ToastHost/>`)
 * and a CSS-only Tooltip. Motion via `motion/react`; AppShell's MotionConfig honours reducedMotion.
 */
import { clsx } from 'clsx';
import { type ReactNode, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { AnimatePresence, motion } from './motion';
import { playUiSound } from './sound';

const EASE = [0.4, 0, 1, 1] as const;

// ─────────────── Modal ───────────────

export interface ModalProps {
  open: boolean;
  title?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  onClose(): void;
  className?: string;
  testId?: string;
}

export function Modal({ open, title, children, actions, onClose, className, testId = 'modal' }: ModalProps) {
  const panel = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        playUiSound('back');
        closeRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    queueMicrotask(() => panel.current?.querySelector<HTMLElement>('button, [tabindex="0"]')?.focus());
    return () => {
      window.removeEventListener('keydown', onKey, true);
      prev?.focus?.();
    };
  }, [open]);
  if (typeof document === 'undefined') return null;
  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          key="modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.15, ease: EASE }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) onClose();
          }}
        >
          <motion.div
            ref={panel}
            role="dialog"
            aria-modal="true"
            data-testid={testId}
            className={clsx(
              'relative w-[520px] max-w-[92vw] border border-border bg-bg shadow-2xl',
              className,
            )}
            initial={{ y: 12, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 8, opacity: 0 }}
            transition={{ duration: 0.18, ease: EASE }}
          >
            <div className="absolute inset-x-0 top-0 h-1 bg-accent" aria-hidden />
            {title && (
              <h2 className="px-6 pb-2 pt-6 font-display text-2xl font-bold uppercase tracking-[0.04em]">
                {title}
              </h2>
            )}
            <div className="px-6 py-3 text-sm leading-relaxed text-muted">{children}</div>
            {actions && (
              <div className="mt-2 flex justify-end gap-2 border-t border-border bg-raised/40 px-6 py-4">
                {actions}
              </div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

// ─────────────── Toast ───────────────

export type ToastTone = 'info' | 'ok' | 'warn' | 'error';

export interface ToastItem {
  id: number;
  title?: string;
  message: ReactNode;
  tone: ToastTone;
}

interface ToastStore {
  toasts: ToastItem[];
}

export const useToastStore = create<ToastStore>(() => ({ toasts: [] }));
let toastSeq = 0;

export function dismissToast(id: number): void {
  useToastStore.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

/** Show a toast (auto-dismissed after `durationMs`, default 3.5 s; 0 = sticky). Returns its id. */
export function toast(
  message: ReactNode,
  opts: { title?: string; tone?: ToastTone; durationMs?: number } = {},
): number {
  const id = ++toastSeq;
  const item: ToastItem = { id, message, title: opts.title, tone: opts.tone ?? 'info' };
  useToastStore.setState((s) => ({ toasts: [...s.toasts, item].slice(-5) }));
  const ms = opts.durationMs ?? 3500;
  if (ms > 0) setTimeout(() => dismissToast(id), ms);
  return id;
}

const TONE_BAR: Record<ToastTone, string> = {
  info: 'bg-white',
  ok: 'bg-ok',
  warn: 'bg-yellow',
  error: 'bg-accent',
};

export function ToastHost() {
  const toasts = useToastStore((s) => s.toasts);
  return (
    <div
      className="pointer-events-none fixed bottom-6 right-6 z-[60] flex w-[360px] flex-col gap-2"
      data-testid="toasts"
    >
      <AnimatePresence initial={false}>
        {toasts.map((t) => (
          <motion.div
            key={t.id}
            layout
            initial={{ opacity: 0, x: 24 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 24 }}
            transition={{ duration: 0.18, ease: EASE }}
            className="pointer-events-auto relative flex border border-border bg-bg/95 shadow-xl"
            data-testid="toast"
            data-tone={t.tone}
            role="status"
          >
            <span className={clsx('w-1 shrink-0', TONE_BAR[t.tone])} aria-hidden />
            <div className="min-w-0 flex-1 px-4 py-3">
              {t.title && (
                <div className="font-display text-base font-bold uppercase tracking-[0.05em]">{t.title}</div>
              )}
              <div className="text-sm text-muted">{t.message}</div>
            </div>
            <button
              type="button"
              aria-label="Dismiss"
              className="w-9 shrink-0 text-slate hover:text-white"
              onClick={() => dismissToast(t.id)}
            >
              ×
            </button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

// ─────────────── Tooltip ───────────────

export function Tooltip({
  content,
  children,
  side = 'top',
  className,
}: {
  content: ReactNode;
  children: ReactNode;
  side?: 'top' | 'bottom' | 'left' | 'right';
  className?: string;
}) {
  return (
    <span className={clsx('group/tt relative inline-flex', className)}>
      {children}
      <span
        role="tooltip"
        className={clsx(
          'pointer-events-none absolute z-50 whitespace-nowrap border border-border bg-bg px-2 py-1 font-body text-xs font-medium normal-case tracking-normal text-white opacity-0 shadow-lg transition-opacity duration-150 ease-ui group-hover/tt:opacity-100 group-focus-within/tt:opacity-100',
          side === 'top' && 'bottom-full left-1/2 mb-2 -translate-x-1/2',
          side === 'bottom' && 'left-1/2 top-full mt-2 -translate-x-1/2',
          side === 'left' && 'right-full top-1/2 mr-2 -translate-y-1/2',
          side === 'right' && 'left-full top-1/2 ml-2 -translate-y-1/2',
        )}
      >
        {content}
      </span>
    </span>
  );
}
