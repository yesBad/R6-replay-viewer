/**
 * First-person HUD of the followed player: health (bottom left, with DBNO / eliminated states), stance /
 * lean / ADS indicators, ammo + weapon (bottom right), the "Viewing drone/camera" banner, a red DBNO
 * vignette, and the crosshair (spreads with speed; hidden while aiming down sights, where the weapon sight
 * draws its own reticle (unit 55), and when scoped).
 */
import { clsx } from 'clsx';
import { memo, type ReactNode } from 'react';
import { HealthBar } from './CasterCards';
import { Glyph, HudIcon, StanceGlyph } from './glyphs';
import { type CrosshairModel, DEVICE_LABEL, type DeviceView, type FpvModel } from './model';
import { PANEL_BG, teamVar } from './team';

const STANCE_LABEL = ['Stand', 'Crouch', 'Prone'] as const;

function Indicator({ on, label, children }: { on: boolean; label: string; children: ReactNode }) {
  return (
    <div
      className={clsx(
        'flex h-[26px] items-center gap-1 px-1.5 font-display text-[11px] font-semibold uppercase tracking-[0.14em]',
        on ? 'text-white' : 'text-white/35',
      )}
      style={{ background: PANEL_BG }}
      data-on={on ? 'true' : undefined}
    >
      {children}
      <span>{label}</span>
    </div>
  );
}

function HealthBlock({ m, reduced }: { m: FpvModel; reduced: boolean }) {
  const dead = m.state === 'dead';
  return (
    <div className="flex flex-col gap-1" data-testid="hud-health" data-state={m.state}>
      <div className="flex items-end gap-2">
        <div className="flex h-[50px] items-center gap-2 px-3" style={{ background: PANEL_BG }}>
          <span className="h-[30px] w-1" style={{ background: teamVar(m.team) }} />
          {dead ? (
            <span className="font-display text-[26px] font-bold uppercase tracking-wider text-accent">
              Eliminated
            </span>
          ) : (
            <>
              <span
                className={clsx(
                  'font-num text-[40px] font-bold leading-none tabular',
                  m.state === 'dbno' ? 'text-accent' : 'text-white',
                )}
                data-testid="hud-hp"
              >
                {m.hpText}
              </span>
              {m.state === 'dbno' && (
                <span
                  className={clsx(
                    'flex items-center gap-1 bg-accent px-1.5 py-0.5 font-display text-[13px] font-bold uppercase tracking-[0.16em] text-white',
                    !reduced && 'animate-pulse',
                  )}
                >
                  <HudIcon name="dbno" size={14} />
                  Down
                </span>
              )}
            </>
          )}
        </div>
        {dead && m.killedBy && (
          <div
            className="flex h-[30px] items-center gap-2 px-3 font-display text-[15px] font-semibold uppercase tracking-wide"
            style={{ background: PANEL_BG }}
            data-testid="hud-killedby"
          >
            <span className="text-muted">by</span>
            <span style={{ color: teamVar(m.killedBy.team) }}>{m.killedBy.name}</span>
            {m.killedBy.headshot && <HudIcon name="headshot" size={16} className="text-white" />}
          </div>
        )}
      </div>
      <HealthBar frac={m.hp} state={m.state} className="w-[264px]" height={8} reduced={reduced} />
      {!dead && (
        <div className="flex gap-[2px]" data-testid="hud-indicators">
          <Indicator on={m.stance !== 0} label={STANCE_LABEL[m.stance]}>
            <StanceGlyph stance={m.stance} size={18} />
          </Indicator>
          <div
            className="flex h-[26px] items-center gap-0.5 px-1.5 font-display text-[11px] font-semibold uppercase tracking-[0.14em]"
            style={{ background: PANEL_BG }}
            data-testid="hud-lean"
            data-lean={m.lean}
          >
            <Glyph name="leanLeft" size={14} className={m.lean === 1 ? 'text-white' : 'text-white/25'} />
            <span className={m.lean ? 'text-white' : 'text-white/35'}>Lean</span>
            <Glyph name="leanRight" size={14} className={m.lean === 2 ? 'text-white' : 'text-white/25'} />
          </div>
          <Indicator on={m.ads} label="ADS">
            <Glyph name="ads" size={16} className={m.ads ? 'text-accent' : undefined} />
          </Indicator>
        </div>
      )}
    </div>
  );
}

function AmmoBlock({ w }: { w: NonNullable<FpvModel['weapon']> }) {
  return (
    <div className="flex flex-col items-end gap-1" data-testid="hud-weapon">
      <div className="flex h-[50px] items-baseline gap-2 px-3 pt-1" style={{ background: PANEL_BG }}>
        <span
          className={clsx(
            'font-num text-[44px] font-bold leading-none tabular',
            w.low ? 'text-accent' : 'text-white',
          )}
          data-testid="hud-ammo"
          data-low={w.low ? 'true' : undefined}
        >
          {w.magazine ?? '–'}
          <span className="pl-1 text-[22px] font-semibold text-muted"> / {w.reserve ?? '–'}</span>
        </span>
      </div>
      {w.name && (
        <div
          className="px-3 py-1 font-display text-[15px] font-semibold uppercase tracking-[0.14em] text-white/90"
          style={{ background: PANEL_BG }}
          data-testid="hud-weapon-name"
        >
          {w.name}
        </div>
      )}
    </div>
  );
}

export const ViewingBanner = memo(function ViewingBanner({ kind }: { kind: DeviceView }) {
  return (
    <div
      className="pointer-events-none absolute left-1/2 top-[136px] flex -translate-x-1/2 items-center gap-2 border-b-2 border-yellow px-4 py-1.5 font-display text-[18px] font-bold uppercase tracking-[0.2em] text-yellow"
      style={{ background: PANEL_BG }}
      data-testid="hud-viewing"
      data-kind={kind}
    >
      <HudIcon name={kind === 'drone' ? 'drone' : 'camera'} size={20} />
      {DEVICE_LABEL[kind]}
    </div>
  );
});

export const FirstPersonHud = memo(function FirstPersonHud({
  m,
  bottom,
  vignette,
  reduced,
}: {
  m: FpvModel;
  bottom: number;
  vignette: boolean;
  reduced: boolean;
}) {
  return (
    <>
      {vignette && m.state === 'dbno' && (
        <div
          className={clsx('pointer-events-none absolute inset-0', !reduced && 'animate-pulse')}
          style={{ boxShadow: 'inset 0 0 180px 60px rgba(255, 61, 44, 0.45)' }}
          data-testid="hud-dbno-vignette"
        />
      )}
      <div
        className="pointer-events-none absolute inset-x-6 flex items-end justify-between"
        style={{ bottom }}
        data-testid="hud-player"
        data-player={m.index}
      >
        <HealthBlock m={m} reduced={reduced} />
        {m.weapon && m.state !== 'dead' ? <AmmoBlock w={m.weapon} /> : <div />}
      </div>
    </>
  );
});

export const Crosshair = memo(function Crosshair({ c }: { c: CrosshairModel }) {
  if (!c.visible) return null;
  const g = c.gap;
  const len = 7;
  const lines = [
    [0, -g - len, 0, -g],
    [0, g, 0, g + len],
    [-g - len, 0, -g, 0],
    [g, 0, g + len, 0],
  ];
  const r = g + len + 2;
  return (
    <svg
      className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
      width={r * 2}
      height={r * 2}
      viewBox={`${-r} ${-r} ${r * 2} ${r * 2}`}
      data-testid="hud-crosshair"
      data-ads={c.ads ? 'true' : undefined}
      aria-hidden="true"
    >
      {c.ads ? (
        <>
          <circle r={2.6} fill="rgba(0,0,0,0.6)" />
          <circle r={1.6} fill="#ff3d2c" />
        </>
      ) : (
        <>
          {lines.map(([x1, y1, x2, y2]) => (
            <line
              key={`${x1},${y1}`}
              x1={x1}
              y1={y1}
              x2={x2}
              y2={y2}
              stroke="rgba(0,0,0,0.55)"
              strokeWidth={3.5}
            />
          ))}
          {lines.map(([x1, y1, x2, y2]) => (
            <line key={`w${x1},${y1}`} x1={x1} y1={y1} x2={x2} y2={y2} stroke="#fff" strokeWidth={1.6} />
          ))}
          <circle r={1.2} fill="#fff" />
        </>
      )}
    </svg>
  );
});
