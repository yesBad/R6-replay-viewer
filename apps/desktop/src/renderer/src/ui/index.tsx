/**
 * UI kit (FROZEN component names + props; unit 20 owns the look). Hard edges, condensed uppercase type,
 * 4 px bottom accent bar on primary actions.
 */
import type { IconKey, OperatorRef, TeamIndex } from '@r6/shared';
import { clsx } from 'clsx';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { useAssetManifest } from '../data';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost';
  size?: 'sm' | 'md' | 'lg';
  active?: boolean;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  active,
  className,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      type="button"
      className={clsx(
        'relative font-display uppercase tracking-wider transition-colors duration-100 disabled:opacity-40',
        size === 'sm' && 'h-7 px-3 text-sm',
        size === 'md' && 'h-9 px-4 text-base',
        size === 'lg' && 'h-12 px-6 text-xl',
        variant === 'primary' && 'bg-white text-bg hover:bg-muted border-b-4 border-accent',
        variant === 'secondary' && 'bg-raised text-white hover:bg-info border border-border',
        variant === 'ghost' && 'bg-transparent text-muted hover:text-white',
        active && 'text-white bg-info',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

export interface PanelProps {
  title?: ReactNode;
  className?: string;
  children?: ReactNode;
  actions?: ReactNode;
}

export function Panel({ title, className, children, actions }: PanelProps) {
  return (
    <section className={clsx('border border-border bg-raised/80', className)}>
      {(title || actions) && (
        <header className="flex items-center justify-between border-b border-border px-4 py-2">
          <h2 className="font-display text-lg uppercase tracking-wider">{title}</h2>
          {actions}
        </header>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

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
      className={clsx(
        'inline-block px-2 font-display uppercase',
        team === 0 ? 'bg-team-a' : 'bg-team-b',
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

/** Operator icon from the extracted UI assets; falls back to initials. */
export function OperatorIcon({ operator, size = 40, team, dead, className }: OperatorIconProps) {
  const { data: manifest } = useAssetManifest();
  const uid = operator.roleImageUid;
  const tiers = uid ? manifest?.operators[uid]?.tiers : undefined;
  const img = tiers?.find((t) => t.w >= size) ?? tiers?.[tiers.length - 1];
  const label = (operator.name ?? operator.key ?? '?').slice(0, 2).toUpperCase();
  return (
    <span
      className={clsx(
        'inline-flex items-center justify-center overflow-hidden font-display text-sm',
        team === 0 && 'bg-team-a/30',
        team === 1 && 'bg-team-b/30',
        dead && 'opacity-40 grayscale',
        className,
      )}
      style={{ width: size, height: size }}
      title={operator.name}
      data-operator={operator.key}
    >
      {img ? (
        <img src={img.url} alt={operator.name ?? ''} width={size} height={size} draggable={false} />
      ) : (
        label
      )}
    </span>
  );
}

export function Icon({ name, size = 18, className }: { name: IconKey; size?: number; className?: string }) {
  const { data: manifest } = useAssetManifest();
  const img = manifest?.icons[name];
  if (img)
    return (
      <img src={img.url} alt={name} width={size} height={size} className={className} draggable={false} />
    );
  return (
    <span
      className={clsx('inline-block text-center font-display text-xs uppercase', className)}
      style={{ width: size, height: size }}
    >
      {name === 'headshot' ? '◎' : name === 'kill' ? '✕' : name.slice(0, 1)}
    </span>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <span
      className={clsx(
        'inline-block h-4 w-4 animate-spin border-2 border-muted border-t-transparent',
        className,
      )}
    />
  );
}

export function ProgressBar({ value, className }: { value: number | undefined; className?: string }) {
  return (
    <div className={clsx('h-1 w-full bg-border', className)}>
      <div
        className="h-full bg-accent transition-[width]"
        style={{ width: `${Math.round((value ?? 0) * 100)}%` }}
      />
    </div>
  );
}

export function formatClock(sec: number | undefined): string {
  if (sec === undefined || !Number.isFinite(sec)) return '--:--';
  const s = Math.max(0, Math.ceil(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
