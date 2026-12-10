/**
 * UI kit (FROZEN component names + props; unit 20 owns the look). Siege X language (ux-style.md §2):
 * hard edges, condensed uppercase type, hairline borders, 4 px bottom accent bar on active / hover,
 * `.15s ease-in` transitions. New components (Tabs, Slider, Toggle, Select, Segmented, Modal, Toast,
 * Tooltip, PathPicker, ColorSwatch, …) are re-exported from ./controls and ./overlay.
 */
import type { IconKey, OperatorRef, TeamIndex } from '@r6/shared';
import { clsx } from 'clsx';
import { type ButtonHTMLAttributes, type CSSProperties, type ReactNode, useMemo } from 'react';
import { useAssetManifest } from '../data';
import { Glyph } from './glyphs';
import { playUiSound, type UiSound } from './sound';

export * from './controls';
export * from './overlay';
export { playUiSound, type UiSound } from './sound';

// ─────────────── Button ───────────────

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost';
  size?: 'sm' | 'md' | 'lg';
  active?: boolean;
  /** Menu sound on click (game `ui.click` / `ui.back`); false = silent. Default 'click'. */
  sound?: UiSound | false;
  /** Optional leading icon. */
  icon?: IconKey;
}

/** Hover/active accent bar (4 px, bottom) shared by buttons, tabs and nav items. */
export const ACCENT_BAR =
  "after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-1 after:bg-accent after:content-[''] after:transition-opacity after:duration-150 after:ease-ui";

export function Button({
  variant = 'secondary',
  size = 'md',
  active,
  sound = 'click',
  icon,
  className,
  children,
  onClick,
  ...rest
}: ButtonProps) {
  return (
    <button
      type="button"
      data-variant={variant}
      data-active={active ? 'true' : undefined}
      className={clsx(
        'relative inline-flex shrink-0 select-none items-center justify-center gap-2 whitespace-nowrap font-body font-semibold uppercase tracking-[0.06em]',
        'transition-[background-color,color,border-color] duration-150 ease-ui',
        'disabled:pointer-events-none disabled:opacity-40',
        ACCENT_BAR,
        size === 'sm' && 'h-8 px-3 text-xs',
        size === 'md' && 'h-10 px-5 text-sm',
        size === 'lg' && 'h-12 px-7 text-base',
        variant === 'primary' && [
          'bg-white text-bg after:opacity-100 hover:bg-accent hover:text-white',
          active && 'bg-accent text-white',
        ],
        variant === 'secondary' && [
          'border border-border bg-raised/70 text-white hover:border-accent hover:bg-raised',
          active ? 'border-accent bg-info/60 after:opacity-100' : 'after:opacity-0 hover:after:opacity-100',
        ],
        variant === 'ghost' && [
          'bg-transparent hover:bg-white/5 hover:text-white',
          active ? 'text-white after:opacity-100' : 'text-muted after:opacity-0 hover:after:opacity-60',
        ],
        className,
      )}
      onClick={(e) => {
        if (sound) playUiSound(sound);
        onClick?.(e);
      }}
      {...rest}
    >
      {icon && <Glyph name={icon} size={size === 'lg' ? 20 : size === 'sm' ? 14 : 16} />}
      {children}
    </button>
  );
}

// ─────────────── Panel ───────────────

export interface PanelProps {
  title?: ReactNode;
  className?: string;
  children?: ReactNode;
  actions?: ReactNode;
  /** Optional small mono label above the title (e.g. "01", a date chip). */
  eyebrow?: ReactNode;
  /** Remove the body padding (tables, lists). */
  flush?: boolean;
}

export function Panel({ title, className, children, actions, eyebrow, flush }: PanelProps) {
  return (
    <section
      className={clsx('relative border border-border bg-surface backdrop-blur-[2px]', className)}
      data-ui="panel"
    >
      {(title || actions) && (
        <header className="flex min-h-12 items-center justify-between gap-4 border-b border-border px-4 py-2">
          <div className="flex min-w-0 items-center gap-3">
            <span className="h-4 w-1 shrink-0 bg-accent" aria-hidden />
            <div className="min-w-0">
              {eyebrow && (
                <div className="font-mono text-[11px] uppercase tracking-wider text-slate">{eyebrow}</div>
              )}
              <h2 className="truncate font-display text-xl font-semibold uppercase leading-tight tracking-[0.04em]">
                {title}
              </h2>
            </div>
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={clsx(!flush && 'p-4')}>{children}</div>
    </section>
  );
}

// ─────────────── Team / operator ───────────────

export function TeamChip({
  team,
  children,
  className,
}: {
  team: TeamIndex;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <span
      data-team={team}
      className={clsx(
        'inline-flex h-6 items-center px-2 font-display text-sm font-bold uppercase leading-none tracking-[0.06em]',
        team === 0 ? 'bg-team-a text-team-a-ink' : 'bg-team-b text-team-b-ink',
        className,
      )}
    >
      {children}
    </span>
  );
}

export interface OperatorIconProps {
  operator: OperatorRef;
  size?: number;
  team?: TeamIndex;
  dead?: boolean;
  className?: string;
}

function initials(op: OperatorRef): string {
  const s = (op.name ?? op.key ?? '?').replace(/[_-]+/g, ' ').trim();
  const words = s.split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : s.slice(0, 2)).toUpperCase();
}

/** Operator icon from the extracted UI assets; falls back to initials on a team-tinted tile. */
export function OperatorIcon({ operator, size = 40, team, dead, className }: OperatorIconProps) {
  const { data: manifest } = useAssetManifest();
  const uid = operator.roleImageUid;
  const tiers = uid ? manifest?.operators[uid]?.tiers : undefined;
  const img = tiers?.find((t) => t.w >= size) ?? tiers?.[tiers.length - 1];
  const bar = Math.max(2, Math.round(size / 16));
  return (
    <span
      className={clsx(
        'relative inline-flex shrink-0 items-center justify-center overflow-hidden font-display font-bold leading-none',
        team === 0 ? 'bg-team-a/30' : team === 1 ? 'bg-team-b/30' : 'bg-raised',
        dead && 'opacity-40 grayscale',
        className,
      )}
      style={{ width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.38)) }}
      title={operator.name}
      data-operator={operator.key}
      data-dead={dead ? 'true' : undefined}
    >
      {img ? (
        <img
          src={img.url}
          alt={operator.name ?? ''}
          width={size}
          height={size}
          draggable={false}
          className="h-full w-full object-contain"
        />
      ) : (
        <span className="text-white/90">{initials(operator)}</span>
      )}
      {team !== undefined && (
        <span
          aria-hidden
          className={clsx('absolute inset-x-0 bottom-0', team === 0 ? 'bg-team-a' : 'bg-team-b')}
          style={{ height: bar }}
        />
      )}
      {dead && (
        <span
          aria-hidden
          className="absolute left-1/2 top-1/2 h-[140%] w-[2px] -translate-x-1/2 -translate-y-1/2 rotate-45 bg-white/70"
        />
      )}
    </span>
  );
}

// ─────────────── Icon ───────────────

/**
 * Extracted icons whose art is monochrome (white / grey on transparent), so `Icon` draws them as a
 * `currentColor`-filled CSS mask and callers can tint them like the vector glyphs. Every extracted
 * icon today is greyscale (`roundLoss.*` even shares `roundWin.*`'s art and differs only by tint);
 * `camera` and `drone` carry grey inner detail, which the luminance mask keeps. A full-colour icon
 * added later maps to `false` and renders as a plain `<img>`.
 */
export const TINTED_ICONS: Readonly<Record<IconKey, boolean>> = {
  headshot: true,
  kill: true,
  dbno: true,
  death: true,
  defuser: true,
  defuserPlanted: true,
  attack: true,
  defense: true,
  'roundWin.elimination': true,
  'roundWin.time': true,
  'roundWin.objective': true,
  'roundLoss.elimination': true,
  'roundLoss.time': true,
  'roundLoss.objective': true,
  drone: true,
  camera: true,
  gadget: true,
  reinforce: true,
  score: true,
  assist: true,
  ping: true,
  teamkill: true,
  suicide: true,
};

/** Inline style that paints `currentColor` through the icon image (luminance × alpha mask). */
function maskStyle(url: string, size: number): CSSProperties {
  // CSS string escaping (quotes, backslashes, line breaks) for the url("…") token.
  const image = `url("${url.replace(/["\\]/g, '\\$&').replace(/[\n\r\f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}")`;
  return {
    width: size,
    height: size,
    backgroundColor: 'currentColor',
    WebkitMaskImage: image,
    maskImage: image,
    maskMode: 'luminance',
    WebkitMaskSize: 'contain',
    maskSize: 'contain',
    WebkitMaskRepeat: 'no-repeat',
    maskRepeat: 'no-repeat',
    WebkitMaskPosition: 'center',
    maskPosition: 'center',
  };
}

export function Icon({
  name,
  size = 18,
  className,
  title,
  tint,
}: {
  name: IconKey;
  size?: number;
  className?: string;
  title?: string;
  /** Draw the extracted art in `currentColor` (default: per `TINTED_ICONS`). */
  tint?: boolean;
}) {
  const { data: manifest } = useAssetManifest();
  const img = manifest?.icons[name];
  const url = img?.url;
  const mask = useMemo(() => (url ? maskStyle(url, size) : undefined), [url, size]);
  if (mask && (tint ?? TINTED_ICONS[name]))
    return (
      <span
        role="img"
        aria-label={title ?? name}
        className={clsx('inline-block shrink-0', className)}
        style={mask}
        data-icon={name}
        data-tint="true"
      />
    );
  if (img)
    return (
      <img
        src={img.url}
        alt={title ?? name}
        width={size}
        height={size}
        className={clsx('inline-block shrink-0', className)}
        draggable={false}
        data-icon={name}
      />
    );
  return (
    <span className={clsx('inline-flex shrink-0', className)} style={{ width: size, height: size }}>
      <Glyph name={name} size={size} title={title} />
    </span>
  );
}

// ─────────────── Spinner / progress ───────────────

export function Spinner({ className, size = 16 }: { className?: string; size?: number }) {
  return (
    <span
      role="status"
      aria-label="Loading"
      className={clsx(
        'sx-spin inline-block shrink-0 animate-spin rounded-full border-2 border-white/20 border-t-accent',
        className,
      )}
      style={{ width: size, height: size }}
    />
  );
}

export function ProgressBar({
  value,
  className,
  indeterminate,
  tone = 'accent',
}: {
  value: number | undefined;
  className?: string;
  /** Animated stripe for unknown progress. */
  indeterminate?: boolean;
  tone?: 'accent' | 'white' | 'ok' | 'team-a' | 'team-b';
}) {
  const pct = Math.max(0, Math.min(1, value ?? 0)) * 100;
  const fill = clsx(
    tone === 'accent' && 'bg-accent',
    tone === 'white' && 'bg-white',
    tone === 'ok' && 'bg-ok',
    tone === 'team-a' && 'bg-team-a',
    tone === 'team-b' && 'bg-team-b',
  );
  return (
    <div
      className={clsx('relative h-1 w-full overflow-hidden bg-white/10', className)}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={indeterminate ? undefined : Math.round(pct)}
    >
      {indeterminate ? (
        <div
          className={clsx('absolute inset-y-0 left-0 w-full origin-left animate-sx-indeterminate', fill)}
        />
      ) : (
        <div
          className={clsx('h-full transition-[width] duration-200 ease-out', fill)}
          style={{ width: `${pct}%` }}
        />
      )}
    </div>
  );
}

export function formatClock(sec: number | undefined): string {
  if (sec === undefined || !Number.isFinite(sec)) return '--:--';
  const s = Math.max(0, Math.ceil(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// ─────────────── small primitives ───────────────

/** Display heading (uppercase, condensed; accent by default like the site's section titles). */
export function Heading({
  children,
  level = 1,
  tone = 'white',
  className,
}: {
  children: ReactNode;
  level?: 1 | 2 | 3;
  tone?: 'white' | 'accent';
  className?: string;
}) {
  const Tag = level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3';
  return (
    <Tag
      className={clsx(
        'sx-heading font-bold',
        level === 1 && 'text-5xl',
        level === 2 && 'text-4xl',
        level === 3 && 'text-2xl',
        tone === 'accent' ? 'text-accent' : 'text-white',
        className,
      )}
    >
      {children}
    </Tag>
  );
}

/** Mono label chip (site date chips: #B0BAC6 on #0A3550, padding 2/6). */
export function DateChip({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={clsx(
        'inline-flex items-center bg-info px-1.5 py-0.5 font-mono text-xs uppercase leading-4 text-muted',
        className,
      )}
    >
      {children}
    </span>
  );
}

/** Keyboard hint (in-game footer prompts). */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={clsx(
        'inline-flex h-5 min-w-5 items-center justify-center border border-line bg-white/5 px-1 font-mono text-[11px] font-medium uppercase leading-none text-white',
        className,
      )}
    >
      {children}
    </kbd>
  );
}

export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'info';

/** Small uppercase status label. */
export function Badge({
  children,
  tone = 'neutral',
  className,
}: {
  children: ReactNode;
  tone?: BadgeTone;
  className?: string;
}) {
  return (
    <span
      data-tone={tone}
      className={clsx(
        'inline-flex h-5 items-center gap-1 px-1.5 font-mono text-[11px] font-medium uppercase leading-none tracking-wider',
        tone === 'neutral' && 'bg-white/10 text-muted',
        tone === 'accent' && 'bg-accent text-white',
        tone === 'ok' && 'bg-ok/20 text-ok',
        tone === 'warn' && 'bg-yellow/20 text-yellow',
        tone === 'info' && 'bg-info text-muted',
        className,
      )}
    >
      {children}
    </span>
  );
}

/** Format a byte count as "12.3 MB". */
export function formatBytes(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n) || n < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? v : v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}
