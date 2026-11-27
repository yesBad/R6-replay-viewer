/**
 * Overhead DOM overlay (plain DOM, mounted next to the engine canvas while the overhead is active):
 * floor indicator / selector (top floor first, AUTO chip, `[` `]` `\` hints), and a recentre button
 * once the view was panned away from the followed player.
 */
import type { FloorInfo, FloorKey } from '@r6/shared';
import { floorShortLabel } from './floors';

export interface OverlayState {
  /** Floors bottom → top. */
  floors: FloorInfo[];
  floor: FloorKey | undefined;
  selection: FloorKey | 'auto';
  follow: boolean;
}

export interface OverlayActions {
  onFloor(selection: FloorKey | 'auto'): void;
  onRecentre(): void;
}

const BTN =
  'pointer-events-auto relative flex h-8 w-16 items-center justify-center border font-display text-base uppercase tracking-wider transition-colors duration-150';
const BTN_ON = 'border-white bg-white text-bg';
const BTN_OFF = 'border-border bg-overlay text-muted hover:text-white';

export class OverheadOverlay {
  readonly root: HTMLDivElement;
  private list: HTMLDivElement;
  private auto: HTMLButtonElement;
  private recentre: HTMLButtonElement;
  private key = '';

  constructor(private actions: OverlayActions) {
    const d = document;
    this.root = d.createElement('div');
    this.root.dataset.testid = 'tactical-overlay';
    this.root.className =
      'pointer-events-none absolute left-4 top-1/2 z-10 flex -translate-y-1/2 select-none flex-col items-start gap-1';
    this.root.style.display = 'none';
    const title = d.createElement('div');
    title.className = 'mb-0.5 font-mono text-[11px] uppercase tracking-widest text-muted';
    title.textContent = 'Floor';
    this.list = d.createElement('div');
    this.list.className = 'flex flex-col gap-1';
    this.auto = d.createElement('button');
    this.auto.type = 'button';
    this.auto.dataset.testid = 'tactical-floor-auto';
    this.auto.textContent = 'Auto';
    this.auto.addEventListener('click', () => this.actions.onFloor('auto'));
    const hint = d.createElement('div');
    hint.className = 'mt-0.5 font-mono text-[10px] uppercase tracking-wider text-slate';
    hint.textContent = '[ ] floor · \\ auto';
    this.recentre = d.createElement('button');
    this.recentre.type = 'button';
    this.recentre.dataset.testid = 'tactical-recentre';
    this.recentre.className = `${BTN} mt-2 w-auto border-b-4 border-accent px-3 ${BTN_OFF}`;
    this.recentre.textContent = 'Recentre';
    this.recentre.addEventListener('click', () => this.actions.onRecentre());
    this.root.append(title, this.list, this.auto, hint, this.recentre);
  }

  mount(parent: HTMLElement | null | undefined): void {
    if (parent && this.root.parentElement !== parent) parent.appendChild(this.root);
  }

  unmount(): void {
    this.root.remove();
  }

  setVisible(v: boolean): void {
    this.root.style.display = v ? '' : 'none';
    if (v) this.root.dataset.ready = 'true';
    else delete this.root.dataset.ready;
  }

  update(s: OverlayState): void {
    const key = `${s.floors.map((f) => f.key).join(',')}|${s.floor}|${s.selection}|${s.follow}`;
    if (key === this.key) return;
    this.key = key;
    this.root.dataset.floor = s.floor ?? '';
    this.root.dataset.selection = s.selection;
    const d = document;
    const rows: HTMLElement[] = [];
    for (const f of [...s.floors].reverse()) {
      const b = d.createElement('button');
      b.type = 'button';
      const on = f.key === s.floor;
      b.className = `${BTN} ${on ? BTN_ON : BTN_OFF}`;
      b.dataset.testid = `tactical-floor-${f.key}`;
      b.dataset.active = on ? 'true' : 'false';
      b.title = f.label;
      b.textContent = floorShortLabel(f.key);
      if (on) {
        const bar = d.createElement('span');
        bar.className = 'absolute inset-y-0 -left-1.5 w-1 bg-accent';
        b.appendChild(bar);
      }
      b.addEventListener('click', () => this.actions.onFloor(f.key));
      rows.push(b);
    }
    this.list.replaceChildren(...rows);
    const auto = s.selection === 'auto';
    this.auto.className = `${BTN} mt-1 h-6 text-sm ${auto ? 'border-yellow bg-yellow text-bg' : BTN_OFF}`;
    this.auto.dataset.active = auto ? 'true' : 'false';
    this.recentre.style.display = s.follow ? 'none' : '';
  }
}
