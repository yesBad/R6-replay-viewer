/**
 * The control bar's scene snapshot, memoised by (round, 10 Hz store time, player-names version) and
 * shared by its parts (round clock, phase, player selector, device-view hint): one `getSceneAt` per
 * published tick for the whole bar instead of one per render (unit 100). Components subscribe to the
 * primitive values they show (`usePlayback(s => …uiSceneAt(s.round, s.time)…)`), so a part re-renders only
 * when its text or state changes, e.g. the round clock once per displayed second.
 */
import type { RoundData, SceneSnapshot } from '@r6/shared';
import { useNamesState } from '../../data/playerNames';
import { getSceneAt } from '../playback/scene';

/** Keyed weakly by the round, so a closed round is not kept alive by its last snapshot. */
const last = new WeakMap<RoundData, { t: number; names: number; snap: SceneSnapshot }>();

export function uiSceneAt(round: RoundData, t: number): SceneSnapshot {
  const names = useNamesState.getState().version;
  const hit = last.get(round);
  if (hit && hit.t === t && hit.names === names) return hit.snap;
  const snap = getSceneAt(round, t);
  last.set(round, { t, names, snap });
  return snap;
}

/** Per-player state the selector shows (operator, alive, down, name): re-render only when it changes. */
export function playersSignature(snap: SceneSnapshot): string {
  let s = '';
  for (const p of snap.players)
    s += `${p.index}:${p.operator.key ?? p.operator.name ?? ''}:${p.alive ? 1 : 0}${p.dbno ? 1 : 0}:${p.name}|`;
  return s;
}
