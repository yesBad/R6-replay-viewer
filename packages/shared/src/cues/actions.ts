/**
 * Unit 148: weapon switch and revive cues (docs/units/148-sound-gaps.md).
 *
 * - `weaponSwitch` events (unit 02's held-slot changes) → `weapon.switch` at the draw (`t`), following the
 *   player at chest height. The round's first item (`initial`), re-creations of the item already in hand, and
 *   switches of a dead player are skipped; one player's switches closer than `switchMinGap` play once.
 * - `revive` events (the health channel's DBNO flag clearing) → `player.revive` at the revived player, on the
 *   ground, attributed to the reviver when known.
 */
import { type CueContext, catRecipe, emit, ownBoost, playerPos } from './context';

/** Chest height (m) of a standing player's hands, where the switch foley plays. */
const SWITCH_HEIGHT = 1.2;
/** A downed player lies on the floor: the revive plays this high (m). */
const REVIVE_HEIGHT = 0.4;

export function buildWeaponSwitchCues(ctx: CueContext): void {
  if (!ctx.map.categories['weapon.switch']?.length) return;
  const gap = ctx.tune.switchMinGap;
  const last: number[] = [];
  let n = 0;
  for (const e of ctx.round.events) {
    if (e.kind !== 'weaponSwitch') continue;
    const x = e as typeof e & { initial?: boolean };
    const p = e.player;
    if (x.initial || (e.from !== undefined && e.from === e.to)) continue;
    if (!(e.t < (ctx.deathAt[p] ?? Number.POSITIVE_INFINITY))) continue;
    if (e.t - (last[p] ?? Number.NEGATIVE_INFINITY) < gap) continue;
    const recipe = catRecipe(ctx, 'weapon.switch', n);
    if (!recipe) return;
    n++;
    last[p] = e.t;
    emit(
      ctx,
      {
        t: e.t,
        kind: 'weaponSwitch',
        recipe,
        playerIndex: p,
        followPlayer: p,
        pos: playerPos(ctx, p, e.t, SWITCH_HEIGHT),
      },
      ownBoost(ctx, p),
    );
  }
}

export function buildReviveCues(ctx: CueContext): void {
  let n = 0;
  for (const e of ctx.round.events) {
    if (e.kind !== 'revive') continue;
    const recipe = catRecipe(ctx, 'player.revive', n);
    if (!recipe) return;
    n++;
    const boost = Math.max(ownBoost(ctx, e.player), ownBoost(ctx, e.by));
    emit(
      ctx,
      {
        t: e.t,
        kind: 'revive',
        recipe,
        playerIndex: e.by ?? e.player,
        followPlayer: e.player,
        pos: playerPos(ctx, e.player, e.t, REVIVE_HEIGHT),
      },
      boost,
    );
  }
}
