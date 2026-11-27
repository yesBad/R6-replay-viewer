/**
 * Settings layout primitives in the in-game Options style: hover-highlighted rows (left accent bar)
 * whose description shows in the right-hand info panel, group captions, and a slider row that commits
 * to settings debounced (and on release) so dragging never floods IPC / disk writes.
 */
import { clsx } from 'clsx';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { Slider } from '../../ui';

export interface Hint {
  label: string;
  description?: string;
  extra?: ReactNode;
}

export const useHint = create<{ hint?: Hint }>(() => ({}));

export function SettingGroup({
  title,
  children,
  aside,
}: {
  title: string;
  children: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <section className="mb-8" data-ui="setting-group">
      <div className="mb-1 flex items-center gap-3 px-4">
        <h3 className="font-mono text-xs font-medium uppercase tracking-[0.18em] text-slate">{title}</h3>
        <span className="h-px flex-1 bg-border" />
        {aside}
      </div>
      <div>{children}</div>
    </section>
  );
}

export interface SettingRowProps {
  label: string;
  description?: string;
  children?: ReactNode;
  /** Stacks the control under the label (lists, wide pickers). */
  wide?: boolean;
  testId?: string;
  extra?: ReactNode;
}

export function SettingRow({ label, description, children, wide, testId, extra }: SettingRowProps) {
  const enter = () => useHint.setState({ hint: { label, description, extra } });
  return (
    <div
      data-testid={testId}
      data-ui="setting-row"
      onMouseEnter={enter}
      onFocusCapture={enter}
      className={clsx(
        'group relative border-b border-white/[0.06] px-4 transition-colors duration-150 ease-ui hover:bg-white/[0.045] focus-within:bg-white/[0.045]',
        wide ? 'flex flex-col gap-3 py-4' : 'flex min-h-14 items-center gap-6 py-2',
      )}
    >
      <span
        aria-hidden
        className="absolute inset-y-0 left-0 w-1 bg-accent opacity-0 transition-opacity duration-150 ease-ui group-hover:opacity-100 group-focus-within:opacity-100"
      />
      <div className={clsx('min-w-0', !wide && 'w-72 shrink-0')}>
        <div className="font-display text-lg font-semibold uppercase leading-tight tracking-[0.04em] text-white">
          {label}
        </div>
      </div>
      <div className={clsx('flex min-w-0 items-center gap-3', wide ? 'w-full' : 'flex-1 justify-end')}>
        {children}
      </div>
    </div>
  );
}

/** Right-hand info panel: hovered row's title + description (or the section intro). */
export function HintPanel({ title, intro }: { title: string; intro: string }) {
  const hint = useHint((s) => s.hint);
  return (
    <aside className="relative border border-border bg-surface p-6" data-testid="settings-hint">
      <div className="absolute inset-x-0 top-0 h-1 bg-accent" aria-hidden />
      <div className="font-mono text-[11px] uppercase tracking-[0.18em] text-slate">{title}</div>
      <h3 className="mt-2 font-display text-3xl font-bold uppercase leading-none tracking-[0.03em]">
        {hint?.label ?? title}
      </h3>
      <p className="mt-4 text-sm leading-relaxed text-muted">{hint ? (hint.description ?? '') : intro}</p>
      {hint?.extra && <div className="mt-4">{hint.extra}</div>}
    </aside>
  );
}

export interface SliderSettingProps {
  value: number;
  min: number;
  max: number;
  step: number;
  commit(v: number): unknown;
  format?(v: number): ReactNode;
  testId?: string;
  'aria-label'?: string;
  debounceMs?: number;
}

/** Slider bound to a setting: local draft while dragging, debounced commit, flush on release. */
export function SliderSetting({ value, commit, debounceMs = 150, ...rest }: SliderSettingProps) {
  const [draft, setDraft] = useState<number | undefined>();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const pending = useRef<number | undefined>(undefined);
  const mounted = useRef(true);

  const flush = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = undefined;
    const v = pending.current;
    pending.current = undefined;
    if (v === undefined) return;
    // Drop the draft once the store answered (even if main clamped or rejected the value).
    Promise.resolve()
      .then(() => commitRef.current(v))
      .catch((e) => console.warn('[settings]', e))
      .finally(() => {
        if (mounted.current && pending.current === undefined) setDraft(undefined);
      });
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: flush only reads refs
  useEffect(() => {
    mounted.current = true;
    return () => {
      flush();
      mounted.current = false;
    };
  }, []);

  return (
    <Slider
      {...rest}
      className="max-w-[420px]"
      value={draft ?? value}
      onChange={(v) => {
        setDraft(v);
        pending.current = v;
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(flush, debounceMs);
      }}
      onCommit={() => flush()}
    />
  );
}
