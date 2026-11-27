/**
 * Form controls in the in-game Options style: underline tabs, `< VALUE >` cycle selectors, segmented
 * groups, hard-edged switches and sliders, colour swatches and a path picker (native dialogs via
 * `app:showOpenDialog`).
 */
import type { OpenDialogOptions } from '@r6/shared';
import { clsx } from 'clsx';
import { type CSSProperties, type KeyboardEvent, type ReactNode, useId, useRef } from 'react';
import { invoke } from '../bridge';
import { readableInk } from '../theme';
import { playUiSound } from './sound';

const BAR =
  "after:pointer-events-none after:absolute after:bg-accent after:content-[''] after:transition-opacity after:duration-150 after:ease-ui";

// ─────────────── Tabs ───────────────

export interface TabItem<T extends string = string> {
  id: T;
  label: ReactNode;
  badge?: ReactNode;
  disabled?: boolean;
}

export interface TabsProps<T extends string = string> {
  items: readonly TabItem<T>[];
  value: T;
  onChange(id: T): void;
  orientation?: 'horizontal' | 'vertical';
  size?: 'md' | 'lg';
  className?: string;
  'aria-label'?: string;
  /** data-testid prefix; each tab gets `<prefix>-<id>`. */
  testIdPrefix?: string;
}

export function Tabs<T extends string = string>({
  items,
  value,
  onChange,
  orientation = 'horizontal',
  size = 'md',
  className,
  testIdPrefix = 'tab',
  ...aria
}: TabsProps<T>) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const enabled = items.filter((i) => !i.disabled);
  const move = (e: KeyboardEvent, dir: number) => {
    e.preventDefault();
    const idx = enabled.findIndex((i) => i.id === value);
    const next = enabled[(idx + dir + enabled.length) % enabled.length];
    if (!next) return;
    onChange(next.id);
    playUiSound('hover');
    refs.current[items.indexOf(next)]?.focus();
  };
  const vertical = orientation === 'vertical';
  return (
    <div
      role="tablist"
      aria-orientation={orientation}
      aria-label={aria['aria-label']}
      className={clsx(vertical ? 'flex flex-col' : 'flex items-stretch gap-6', className)}
      onKeyDown={(e) => {
        if (e.key === (vertical ? 'ArrowDown' : 'ArrowRight')) move(e, 1);
        else if (e.key === (vertical ? 'ArrowUp' : 'ArrowLeft')) move(e, -1);
      }}
    >
      {items.map((it, i) => {
        const active = it.id === value;
        return (
          <button
            key={it.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            disabled={it.disabled}
            data-testid={`${testIdPrefix}-${it.id}`}
            onClick={() => {
              if (!active) playUiSound('click');
              onChange(it.id);
            }}
            onMouseEnter={() => !active && playUiSound('hover')}
            className={clsx(
              'relative flex items-center gap-2 font-display font-semibold uppercase tracking-[0.05em] transition-colors duration-150 ease-ui disabled:opacity-30',
              BAR,
              vertical
                ? 'h-11 w-full px-5 text-left text-base after:inset-y-0 after:left-0 after:w-1'
                : clsx(
                    'h-full after:inset-x-0 after:bottom-0 after:h-1',
                    size === 'lg' ? 'text-xl' : 'text-lg',
                  ),
              active
                ? clsx('text-white after:opacity-100', vertical && 'bg-white/[0.07]')
                : 'text-muted after:opacity-0 hover:text-white hover:after:opacity-40',
            )}
          >
            {it.label}
            {it.badge}
          </button>
        );
      })}
    </div>
  );
}

// ─────────────── Slider ───────────────

export interface SliderProps {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange(v: number): void;
  /** Fired when the user finishes a drag / key press (pointerup, keyup, blur). */
  onCommit?(v: number): void;
  format?(v: number): ReactNode;
  showValue?: boolean;
  disabled?: boolean;
  className?: string;
  id?: string;
  'aria-label'?: string;
  testId?: string;
}

export function Slider({
  value,
  min = 0,
  max = 1,
  step = 0.01,
  onChange,
  onCommit,
  format,
  showValue = true,
  disabled,
  className,
  id,
  testId,
  ...aria
}: SliderProps) {
  const pct = max > min ? ((Math.min(max, Math.max(min, value)) - min) / (max - min)) * 100 : 0;
  const commit = (e: { currentTarget: HTMLInputElement }) => onCommit?.(Number(e.currentTarget.value));
  return (
    <div className={clsx('flex w-full items-center gap-4', className)}>
      <input
        id={id}
        type="range"
        className="sx-range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        aria-label={aria['aria-label']}
        data-testid={testId}
        style={{ '--fill': `${pct}%` } as CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      {showValue && (
        <output className="w-16 shrink-0 text-right font-num text-lg font-semibold leading-none text-white">
          {format ? format(value) : value}
        </output>
      )}
    </div>
  );
}

// ─────────────── Toggle ───────────────

export interface ToggleProps {
  checked: boolean;
  onChange(checked: boolean): void;
  disabled?: boolean;
  /** Show "ON" / "OFF" next to the switch (in-game options). Default true. */
  showState?: boolean;
  className?: string;
  'aria-label'?: string;
  testId?: string;
}

export function Toggle({
  checked,
  onChange,
  disabled,
  showState = true,
  className,
  testId,
  ...aria
}: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={aria['aria-label']}
      disabled={disabled}
      data-testid={testId}
      onClick={() => {
        playUiSound('click');
        onChange(!checked);
      }}
      className={clsx('group inline-flex items-center gap-3 disabled:opacity-40', className)}
    >
      {showState && (
        <span
          className={clsx(
            'w-8 text-right font-display text-base font-semibold uppercase tracking-wider',
            checked ? 'text-white' : 'text-slate',
          )}
        >
          {checked ? 'On' : 'Off'}
        </span>
      )}
      <span
        className={clsx(
          'relative h-[22px] w-11 border transition-colors duration-150 ease-ui',
          checked ? 'border-accent bg-accent' : 'border-line bg-white/5 group-hover:border-muted',
        )}
      >
        <span
          className={clsx(
            'absolute top-[2px] h-4 w-4 transition-[left,background-color] duration-150 ease-ui',
            checked ? 'left-[24px] bg-white' : 'left-[2px] bg-muted',
          )}
        />
      </span>
    </button>
  );
}

// ─────────────── Select (cycle) / Segmented ───────────────

export interface SelectOption<T> {
  value: T;
  label: ReactNode;
}

export interface SelectProps<T> {
  value: T;
  options: readonly SelectOption<T>[];
  onChange(v: T): void;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
  testId?: string;
}

function Chevron({ dir }: { dir: 'left' | 'right' }) {
  return (
    <svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden>
      <path d={dir === 'left' ? 'M8 0 10 2 5 7l5 5-2 2-7-7Z' : 'M2 0 0 2l5 5-5 5 2 2 7-7Z'} />
    </svg>
  );
}

/** In-game options selector: `‹ VALUE ›`, arrows / ←→ cycle through the options. */
export function Select<T>({
  value,
  options,
  onChange,
  disabled,
  className,
  testId,
  ...aria
}: SelectProps<T>) {
  const idx = Math.max(
    0,
    options.findIndex((o) => Object.is(o.value, value)),
  );
  const step = (d: number) => {
    if (!options.length) return;
    playUiSound('click');
    onChange(options[(idx + d + options.length) % options.length].value);
  };
  const arrow =
    'flex h-full w-9 items-center justify-center text-muted transition-colors duration-150 ease-ui hover:bg-white/10 hover:text-white disabled:opacity-30';
  return (
    <div
      role="spinbutton"
      tabIndex={disabled ? -1 : 0}
      aria-label={aria['aria-label']}
      aria-valuetext={typeof options[idx]?.label === 'string' ? (options[idx].label as string) : undefined}
      aria-disabled={disabled}
      data-testid={testId}
      data-value={String(options[idx]?.value ?? '')}
      onKeyDown={(e) => {
        if (disabled) return;
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          step(1);
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          step(-1);
        }
      }}
      className={clsx(
        'inline-flex h-9 w-64 items-stretch border border-border bg-white/[0.03] focus-visible:border-accent',
        disabled && 'opacity-40',
        className,
      )}
    >
      <button
        type="button"
        tabIndex={-1}
        className={arrow}
        disabled={disabled}
        onClick={() => step(-1)}
        aria-label="Previous"
      >
        <Chevron dir="left" />
      </button>
      <span className="flex min-w-0 flex-1 items-center justify-center truncate px-2 font-display text-base font-semibold uppercase tracking-wider">
        {options[idx]?.label}
      </span>
      <button
        type="button"
        tabIndex={-1}
        className={arrow}
        disabled={disabled}
        onClick={() => step(1)}
        aria-label="Next"
      >
        <Chevron dir="right" />
      </button>
    </div>
  );
}

/** Button group (few options, all visible). */
export function Segmented<T>({
  value,
  options,
  onChange,
  disabled,
  className,
  testId,
  ...aria
}: SelectProps<T>) {
  return (
    <fieldset
      aria-label={aria['aria-label']}
      data-testid={testId}
      className={clsx(
        'm-0 inline-flex min-w-0 border border-border p-0',
        disabled && 'opacity-40',
        className,
      )}
    >
      {options.map((o) => {
        const active = Object.is(o.value, value);
        return (
          <button
            key={String(o.value)}
            type="button"
            aria-pressed={active}
            disabled={disabled}
            data-testid={testId ? `${testId}-${String(o.value)}` : undefined}
            onClick={() => {
              if (!active) playUiSound('click');
              onChange(o.value);
            }}
            className={clsx(
              'relative h-9 min-w-14 px-3 font-display text-base font-semibold uppercase tracking-wider transition-colors duration-150 ease-ui',
              "after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-1 after:bg-accent after:content-['']",
              active
                ? 'bg-white text-bg after:opacity-100'
                : 'text-muted after:opacity-0 hover:bg-white/10 hover:text-white',
            )}
          >
            {o.label}
          </button>
        );
      })}
    </fieldset>
  );
}

// ─────────────── ColorSwatch ───────────────

export interface ColorSwatchProps {
  color: string;
  selected?: boolean;
  onClick?(): void;
  label?: string;
  size?: number;
  className?: string;
  testId?: string;
}

export function ColorSwatch({
  color,
  selected,
  onClick,
  label,
  size = 32,
  className,
  testId,
}: ColorSwatchProps) {
  return (
    <button
      type="button"
      title={label ?? color}
      aria-label={label ?? color}
      aria-pressed={selected}
      data-testid={testId}
      data-color={color}
      onClick={() => {
        playUiSound('click');
        onClick?.();
      }}
      className={clsx(
        'relative shrink-0 transition-transform duration-150 ease-ui hover:scale-[1.08]',
        selected ? 'outline-2 outline-offset-2 outline-white' : 'outline-1 outline-offset-0 outline-black/40',
        className,
      )}
      style={{ width: size, height: size, background: color, outlineStyle: 'solid' }}
    >
      {selected && (
        <svg
          viewBox="0 0 16 16"
          width={size * 0.5}
          height={size * 0.5}
          className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
          fill={readableInk(color)}
          aria-hidden
        >
          <path d="M6.2 11.6 2.4 7.8l1.4-1.4 2.4 2.4 6-6 1.4 1.4Z" />
        </svg>
      )}
    </button>
  );
}

// ─────────────── PathPicker ───────────────

export interface PathPickerProps {
  value: string | undefined;
  onChange(path: string | undefined): void;
  /** Pick a directory (default) or a file. */
  directory?: boolean;
  filters?: OpenDialogOptions['filters'];
  title?: string;
  placeholder?: ReactNode;
  /** Show a clear (×) action when a value is set. */
  allowClear?: boolean;
  /** Show an "Open" action (reveals the folder via app:openPath). */
  openable?: boolean;
  disabled?: boolean;
  className?: string;
  testId?: string;
}

export function PathPicker({
  value,
  onChange,
  directory = true,
  filters,
  title,
  placeholder = 'Not set',
  allowClear,
  openable,
  disabled,
  className,
  testId,
}: PathPickerProps) {
  const id = useId();
  const browse = async () => {
    playUiSound('click');
    try {
      const r = await invoke('app:showOpenDialog', { title, directory, filters, defaultPath: value });
      if (r?.[0]) onChange(r[0]);
    } catch (e) {
      console.warn('[path-picker]', e);
    }
  };
  return (
    <div className={clsx('flex w-full min-w-0 items-stretch', className)} data-testid={testId}>
      <div
        id={id}
        title={value}
        className={clsx(
          'flex h-9 min-w-0 flex-1 items-center border border-r-0 border-border bg-black/30 px-3 font-mono text-xs',
          value ? 'text-white' : 'text-slate',
        )}
      >
        {/* rtl keeps the end of long paths visible; <bdi> keeps the path itself LTR */}
        <span className="min-w-0 truncate [direction:rtl]">
          <bdi>{value ?? placeholder}</bdi>
        </span>
      </div>
      {allowClear && value && (
        <button
          type="button"
          aria-label="Clear"
          disabled={disabled}
          onClick={() => {
            playUiSound('back');
            onChange(undefined);
          }}
          className="h-9 w-9 border border-r-0 border-border text-muted hover:bg-white/10 hover:text-white"
        >
          ×
        </button>
      )}
      {openable && value && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => void invoke('app:openPath', value).catch(() => undefined)}
          className="h-9 border border-r-0 border-border px-3 font-body text-xs font-semibold uppercase tracking-wider text-muted hover:bg-white/10 hover:text-white"
        >
          Open
        </button>
      )}
      <button
        type="button"
        disabled={disabled}
        onClick={() => void browse()}
        aria-describedby={id}
        data-testid={testId ? `${testId}-browse` : undefined}
        className="relative h-9 border border-border bg-raised/70 px-4 font-body text-xs font-semibold uppercase tracking-[0.06em] text-white transition-colors duration-150 ease-ui hover:border-accent disabled:opacity-40"
      >
        Browse
      </button>
    </div>
  );
}
