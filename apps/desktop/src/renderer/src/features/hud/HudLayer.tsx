/**
 * `<HudLayer/>` (FROZEN props; unit 23 owns internals): the Siege X spectator / replay HUD over the 3D
 * viewport.
 *   top centre    TopBar: portraits (dead / DBNO), scores, ATK/DEF, round clock → defuser countdown
 *   top right     KillFeed
 *   top left      Minimap slot (unit 27)
 *   bottom        CasterCards row (followed card expanded) above the control bar
 *   first person  health / DBNO, stance-lean-ADS, ammo + weapon, "Viewing drone/camera", crosshair
 * H toggles everything (usePlayback.hudVisible); settings.hud.elements toggles each element.
 *
 * Performance: the scene snapshot is rebuilt at UI rate (usePlayback.time, ~10 Hz), shared with the control
 * bar and the scoreboard (`uiSceneAt`, unit 115). Each element gets a
 * plain-data model that `useStable` keeps referentially identical while unchanged, and every element is
 * `memo`, so a tick only re-renders what changed (usually just the clock once per second).
 */
import { clsx } from 'clsx';
import { useEffect, useMemo } from 'react';
import { useNamesVersion, useSettings } from '../../data';
import { markReady } from '../../test/r6test';
import { usePlayback } from '../playback/store';
import { uiSceneAt } from '../player/uiScene';
import { Minimap } from '../tactical/Minimap';
import { CasterCards } from './CasterCards';
import { Crosshair, FirstPersonHud, ViewingBanner } from './FirstPersonHud';
import { KillFeed } from './KillFeed';
import { casterCardsModel, crosshairModel, fpvModel, isPawnView, killFeedModel, topBarModel } from './model';
import { TopBar } from './TopBar';
import { useStable } from './useStable';

export interface HudLayerProps {
  className?: string;
}

/** Height reserved for the control bar (unit 22) when it is shown. */
const CONTROL_BAR_PX = 104;
const EDGE_PX = 16;
const CARD_ROW_PX = 62;

export function HudLayer({ className }: HudLayerProps) {
  const round = usePlayback((s) => s.round);
  const time = usePlayback((s) => s.time);
  const followed = usePlayback((s) => s.followed);
  const visible = usePlayback((s) => s.hudVisible);
  const mode = usePlayback((s) => s.cameraMode);
  const controls = usePlayback((s) => s.controlsVisible);
  const { settings } = useSettings();
  const el = settings.hud.elements;
  const reduced = settings.ui.reducedMotion;

  // the snapshot carries player names: resample when they are shown / hidden (settings.ui.hidePlayerNames)
  const names = useNamesVersion();
  // unit 115: the control bar's snapshot of this tick (one `getSceneAt` per published time for the whole UI)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `names` is the trigger
  const snap = useMemo(() => (round ? uiSceneAt(round, time) : null), [round, time, names]);
  const ready = !!snap;
  const live = ready && visible;
  const top = useStable(live && el.topBar && round && snap ? topBarModel(round, snap, followed) : null);
  const feed = useStable(live && el.killFeed && round ? killFeedModel(round, time, followed) : null);
  const cards = useStable(
    live && el.casterCards && round && snap ? casterCardsModel(round, snap, followed) : null,
  );
  const pawn = isPawnView(mode);
  const fpv = useStable(live && el.fpvHud && pawn && round && snap ? fpvModel(round, snap, followed) : null);
  const cross = useStable(live && el.crosshair && snap ? crosshairModel(snap, followed, mode) : null);

  useEffect(() => {
    markReady('hud', ready);
  }, [ready]);
  useEffect(() => () => markReady('hud', false), []);

  if (!snap || !visible)
    return (
      <div className="hidden" data-testid="hud" data-ready={snap ? 'true' : undefined} data-visible="false" />
    );

  const base = (controls && el.controlBar ? CONTROL_BAR_PX : 0) + EDGE_PX;
  const fpvBottom = base + (cards?.length ? CARD_ROW_PX + 10 : 0);
  return (
    <div
      className={clsx('pointer-events-none absolute inset-0 select-none', className)}
      data-testid="hud"
      data-ready="true"
      data-visible="true"
      data-mode={mode}
    >
      {el.minimap && mode !== 'overhead' && (
        <div className="absolute left-4 top-4" data-testid="hud-minimap-slot">
          <Minimap />
        </div>
      )}
      {top && <TopBar m={top} reduced={reduced} />}
      {feed && <KillFeed rows={feed} reduced={reduced} />}
      {fpv?.viewing && <ViewingBanner kind={fpv.viewing} />}
      {cross && <Crosshair c={cross} />}
      {fpv && <FirstPersonHud m={fpv} bottom={fpvBottom} vignette={mode === 'fpv'} reduced={reduced} />}
      {cards && <CasterCards cards={cards} bottom={base} reduced={reduced} />}
    </div>
  );
}
