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
 *
 * Unit 150: the layer itself no longer subscribes to `time`. Each element has a small host that derives its
 * model from the playback store (`useStoreModel`): a 10 Hz publish or a seek renders only the hosts whose model
 * changed, and the layer, the minimap slot and the unchanged elements not at all.
 */
import type { CameraMode, RoundData } from '@r6/shared';
import { clsx } from 'clsx';
import { memo, useEffect } from 'react';
import { useNamesVersion, useSettings } from '../../data';
import { roundBuildKey } from '../../data/assetBuild';
import { markReady, registerTestHook } from '../../test/r6test';
import { type PlaybackState, usePlayback } from '../playback/store';
import { uiSceneAt } from '../player/uiScene';
import { Minimap } from '../tactical/Minimap';
import { CasterCards } from './CasterCards';
import { Crosshair, FirstPersonHud, ViewingBanner } from './FirstPersonHud';
import { KillFeed } from './KillFeed';
import { casterCardsModel, crosshairModel, fpvModel, isPawnView, killFeedModel, topBarModel } from './model';
import { TopBar } from './TopBar';
import { useStoreModel } from './useStable';
import { ICON_RETRY_MS, requestWeaponIcons } from './weaponIcons';

export interface HudLayerProps {
  className?: string;
}

/** Height reserved for the control bar (unit 22) when it is shown. */
const CONTROL_BAR_PX = 104;
const EDGE_PX = 16;
const CARD_ROW_PX = 62;

/** Render counts per element host (unit 150 measurements: `__r6test.call('hudRenders')`). */
export const hudRenders: Record<string, number> = {};
function counted(id: string): void {
  hudRenders[id] = (hudRenders[id] ?? 0) + 1;
}

/** The model of one element from the playback store; `names` (shown / hidden) and settings go in `deps`. */
function useHudModel<T>(derive: (s: PlaybackState, round: RoundData) => T | null, deps: readonly unknown[]) {
  const names = useNamesVersion();
  return useStoreModel(usePlayback, (s) => (s.round ? derive(s, s.round) : null), [names, ...deps]);
}

const snapOf = (s: PlaybackState, round: RoundData) => uiSceneAt(round, s.time);

const TopBarHost = memo(function TopBarHost({ reduced }: { reduced: boolean }) {
  counted('topBar');
  const m = useHudModel((s, r) => topBarModel(r, snapOf(s, r), s.followed), []);
  return m ? <TopBar m={m} reduced={reduced} /> : null;
});

const KillFeedHost = memo(function KillFeedHost({ reduced }: { reduced: boolean }) {
  counted('killFeed');
  const rows = useHudModel((s, r) => killFeedModel(r, s.time, s.followed), []);
  const build = usePlayback((s) => roundBuildKey(s.round));
  return rows ? <KillFeed rows={rows} reduced={reduced} build={build} /> : null;
});

const CasterCardsHost = memo(function CasterCardsHost({
  bottom,
  reduced,
}: {
  bottom: number;
  reduced: boolean;
}) {
  counted('casterCards');
  const cards = useHudModel((s, r) => casterCardsModel(r, snapOf(s, r), s.followed), []);
  return cards?.length ? <CasterCards cards={cards} bottom={bottom} reduced={reduced} /> : null;
});

/** The "Viewing drone / camera" banner and the first-person HUD (one model). */
const FpvHost = memo(function FpvHost({
  bottom,
  mode,
  reduced,
}: {
  bottom: number;
  mode: CameraMode;
  reduced: boolean;
}) {
  counted('fpv');
  const m = useHudModel((s, r) => fpvModel(r, snapOf(s, r), s.followed) ?? null, []);
  if (!m) return null;
  return (
    <>
      {m.viewing && <ViewingBanner kind={m.viewing} />}
      <FirstPersonHud m={m} bottom={bottom} vignette={mode === 'fpv'} reduced={reduced} />
    </>
  );
});

const CrosshairHost = memo(function CrosshairHost({ mode }: { mode: CameraMode }) {
  counted('crosshair');
  const c = useHudModel((s, r) => crosshairModel(snapOf(s, r), s.followed, mode), [mode]);
  return c ? <Crosshair c={c} /> : null;
});

/** The minimap (unit 27) in its slot: memo, so the layer's renders never reach it. */
const MinimapSlot = memo(function MinimapSlot() {
  counted('minimapSlot');
  return (
    <div className="absolute left-4 top-4" data-testid="hud-minimap-slot">
      <Minimap />
    </div>
  );
});

export function HudLayer({ className }: HudLayerProps) {
  counted('layer');
  const round = usePlayback((s) => s.round);
  const visible = usePlayback((s) => s.hudVisible);
  const mode = usePlayback((s) => s.cameraMode);
  const controls = usePlayback((s) => s.controlsVisible);
  const { settings } = useSettings();
  const el = settings.hud.elements;
  const reduced = settings.ui.reducedMotion;
  const ready = !!round;

  useEffect(() => {
    markReady('hud', ready);
  }, [ready]);
  useEffect(() => () => markReady('hud', false), []);
  // unit 150: render counts of the layer and its hosts (`__r6test.call('hudRenders', { reset? })`)
  useEffect(
    () =>
      registerTestHook('hudRenders', ((o?: { reset?: boolean }) => {
        const out = { ...hudRenders };
        if (o?.reset) for (const k of Object.keys(hudRenders)) delete hudRenders[k];
        return out;
      }) as unknown as () => unknown),
    [],
  );
  // unit 150: the kill feed's weapon icons, once per round, and the missing ones again later (the first run may
  // still be building the forge index)
  useEffect(() => {
    if (!round) return;
    void requestWeaponIcons(round);
    const id = setInterval(() => void requestWeaponIcons(round), ICON_RETRY_MS);
    return () => clearInterval(id);
  }, [round]);
  // the caster card row is drawn (the snapshot has players): the first-person HUD sits above it
  const names = useNamesVersion();
  const cardsRow = useStoreModel(
    usePlayback,
    (s) => !!s.round && el.casterCards && uiSceneAt(s.round, s.time).players.length > 0,
    [names, el.casterCards],
  );

  if (!round || !visible)
    return (
      <div
        className="hidden"
        data-testid="hud"
        data-ready={round ? 'true' : undefined}
        data-visible="false"
      />
    );

  const pawn = isPawnView(mode);
  const base = (controls && el.controlBar ? CONTROL_BAR_PX : 0) + EDGE_PX;
  const fpvBottom = base + (cardsRow ? CARD_ROW_PX + 10 : 0);
  return (
    <div
      className={clsx('pointer-events-none absolute inset-0 select-none', className)}
      data-testid="hud"
      data-ready="true"
      data-visible="true"
      data-mode={mode}
    >
      {el.minimap && mode !== 'overhead' && <MinimapSlot />}
      {el.topBar && <TopBarHost reduced={reduced} />}
      {el.killFeed && <KillFeedHost reduced={reduced} />}
      {el.crosshair && <CrosshairHost mode={mode} />}
      {el.fpvHud && pawn && <FpvHost bottom={fpvBottom} mode={mode} reduced={reduced} />}
      {el.casterCards && <CasterCardsHost bottom={base} reduced={reduced} />}
    </div>
  );
}
