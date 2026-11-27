/**
 * App shell (FROZEN props; unit 20 owns): top navigation bar + content. The player screen renders
 * full-bleed without the shell (`bare`).
 */
import { clsx } from 'clsx';
import type { ReactNode } from 'react';
import { navigate, useScreen } from '../screens';

export interface AppShellProps {
  children: ReactNode;
  bare?: boolean;
}

const NAV = [
  { id: 'library', label: 'Replays' },
  { id: 'soundlab', label: 'Sound Lab' },
  { id: 'settings', label: 'Settings' },
] as const;

export function AppShell({ children, bare }: AppShellProps) {
  const { screen } = useScreen();
  if (bare) return <div className="relative h-full w-full">{children}</div>;
  return (
    <div className="flex h-full w-full flex-col">
      <nav
        className="flex h-14 shrink-0 items-center gap-6 border-b border-border bg-bg px-6"
        data-testid="app-nav"
      >
        <span className="font-display text-xl font-bold uppercase tracking-widest">R6 Replay Viewer</span>
        {NAV.map((n) => (
          <button
            key={n.id}
            type="button"
            onClick={() => navigate(n.id)}
            className={clsx(
              'h-full border-b-4 font-display uppercase tracking-wider',
              screen === n.id ? 'border-accent text-white' : 'border-transparent text-muted hover:text-white',
            )}
          >
            {n.label}
          </button>
        ))}
      </nav>
      <main className="relative min-h-0 flex-1 overflow-auto">{children}</main>
    </div>
  );
}
